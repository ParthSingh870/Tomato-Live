import { randomUUID } from 'node:crypto';
import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { UserRole } from '../../shared/types/auth.js';

const roleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);
const uuidSchema = z.uuid();

export interface JwtSignInput {
  sub: string;
  role: UserRole;
  expiresInSeconds?: number;
}

export interface VerifiedJwtClaims {
  sub: string;
  role: UserRole;
  jti: string;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
}

export interface JwtServiceConfig {
  secret?: string;
  issuer?: string;
  audience?: string;
  expiresInSeconds?: number;
}

export interface JwtService {
  signToken: (input: JwtSignInput) => Promise<string>;
  verifyToken: (token: string) => Promise<VerifiedJwtClaims>;
}

export function createJwtService(config: JwtServiceConfig = {}): JwtService {
  const secretStr = config.secret ?? env.JWT_SECRET;
  const issuer = config.issuer ?? env.JWT_ISSUER;
  const audience = config.audience ?? env.JWT_AUDIENCE;
  const defaultExpiresInSeconds = config.expiresInSeconds ?? env.JWT_EXPIRES_IN_SECONDS;
  const secretKey = new TextEncoder().encode(secretStr);

  return {
    async signToken(input: JwtSignInput): Promise<string> {
      const ttlSeconds = input.expiresInSeconds ?? defaultExpiresInSeconds;
      const nowSeconds = Math.floor(Date.now() / 1000);
      const jti = randomUUID();

      return new SignJWT({ role: input.role })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(input.sub)
        .setIssuer(issuer)
        .setAudience(audience)
        .setJti(jti)
        .setIssuedAt(nowSeconds)
        .setExpirationTime(nowSeconds + ttlSeconds)
        .sign(secretKey);
    },

    async verifyToken(token: string): Promise<VerifiedJwtClaims> {
      try {
        const { payload } = await jwtVerify(token, secretKey, {
          algorithms: ['HS256'],
          issuer,
          audience,
        });

        const subParsed = uuidSchema.safeParse(payload.sub);
        const roleParsed = roleSchema.safeParse(payload['role']);
        const jti = payload.jti;
        const iat = payload.iat;
        const exp = payload.exp;

        if (
          !subParsed.success ||
          !roleParsed.success ||
          typeof jti !== 'string' ||
          jti.length === 0 ||
          typeof iat !== 'number' ||
          typeof exp !== 'number'
        ) {
          throw new AppError({
            statusCode: 401,
            code: 'INVALID_TOKEN',
            message: 'Invalid authentication token',
          });
        }

        return {
          sub: subParsed.data,
          role: roleParsed.data,
          jti,
          iat,
          exp,
          iss: issuer,
          aud: audience,
        };
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        if (err instanceof joseErrors.JWTExpired) {
          throw new AppError({
            statusCode: 401,
            code: 'TOKEN_EXPIRED',
            message: 'Authentication token has expired',
          });
        }
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_TOKEN',
          message: 'Invalid authentication token',
        });
      }
    },
  };
}

export const jwtService = createJwtService();
