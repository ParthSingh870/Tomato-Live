import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createJwtService } from '../../src/modules/auth/jwt.service.js';
import { hashPassword, verifyPassword } from '../../src/modules/auth/password.service.js';

const SECRET = 'unit_test_jwt_secret_at_least_32_characters_long_abc123';

describe('JWT and password services', () => {
  it('signs and verifies a valid HS256 token with required claims', async () => {
    const jwt = createJwtService({
      secret: SECRET,
      issuer: 'tomato-live',
      audience: 'tomato-live-api',
      expiresInSeconds: 43_200,
    });
    const userId = randomUUID();
    const token = await jwt.signToken({ sub: userId, role: 'CUSTOMER' });
    const claims = await jwt.verifyToken(token);

    expect(claims.sub).toBe(userId);
    expect(claims.role).toBe('CUSTOMER');
    expect(claims.iss).toBe('tomato-live');
    expect(claims.aud).toBe('tomato-live-api');
    expect(claims.jti).toBeTruthy();
    expect(claims.exp - claims.iat).toBe(43_200);
  });

  it('rejects invalid signatures, expired tokens, wrong alg, wrong issuer/audience, and invalid claims', async () => {
    const jwt = createJwtService({
      secret: SECRET,
      issuer: 'tomato-live',
      audience: 'tomato-live-api',
    });
    const userId = randomUUID();

    // Wrong secret signature
    const otherJwt = createJwtService({ secret: 'different_secret_also_32_characters_long_xyz' });
    const badSigToken = await otherJwt.signToken({ sub: userId, role: 'RIDER' });
    await expect(jwt.verifyToken(badSigToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });

    // Expired token
    const expiredToken = await new SignJWT({ role: 'CUSTOMER' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(SECRET));

    await expect(jwt.verifyToken(expiredToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'TOKEN_EXPIRED',
    });

    // Unexpected algorithm (HS512)
    const hs512Token = await new SignJWT({ role: 'CUSTOMER' })
      .setProtectedHeader({ alg: 'HS512', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));

    await expect(jwt.verifyToken(hs512Token)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });

    // Explicit unsigned token (alg: "none")
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
      'base64url',
    );
    const unsignedPayload = Buffer.from(
      JSON.stringify({
        sub: userId,
        role: 'ADMIN',
        iss: 'tomato-live',
        aud: 'tomato-live-api',
        jti: randomUUID(),
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString('base64url');
    const unsignedToken = `${unsignedHeader}.${unsignedPayload}.`;
    await expect(jwt.verifyToken(unsignedToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });

    // Wrong issuer
    const wrongIssJwt = createJwtService({
      secret: SECRET,
      issuer: 'other-issuer',
      audience: 'tomato-live-api',
    });
    const wrongIssToken = await wrongIssJwt.signToken({ sub: userId, role: 'CUSTOMER' });
    await expect(jwt.verifyToken(wrongIssToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    // Wrong audience
    const wrongAudJwt = createJwtService({
      secret: SECRET,
      issuer: 'tomato-live',
      audience: 'other-aud',
    });
    const wrongAudToken = await wrongAudJwt.signToken({ sub: userId, role: 'CUSTOMER' });
    await expect(jwt.verifyToken(wrongAudToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    // Invalid role claim
    const badRoleToken = await new SignJWT({ role: 'SUPERADMIN' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));
    await expect(jwt.verifyToken(badRoleToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    // Invalid subject (non-UUID)
    const badSubToken = await new SignJWT({ role: 'CUSTOMER' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('not-a-uuid')
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));
    await expect(jwt.verifyToken(badSubToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('hashes and verifies passwords with scrypt and timing-safe comparison', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('CorrectHorseBatteryStaple!', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash)).toBe(false);
    expect(await verifyPassword('anything', 'invalid-hash-format')).toBe(false);
  });
});
