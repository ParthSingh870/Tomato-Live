import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { LoginBody, LoginResponse } from './auth.schemas.js';
import { jwtService, type JwtService } from './jwt.service.js';
import { verifyPassword } from './password.service.js';

export interface AuthServiceDeps {
  jwt?: JwtService;
}

export async function loginWithCredentials(
  input: LoginBody,
  deps: AuthServiceDeps = {},
): Promise<LoginResponse> {
  const prisma = getPrismaClient();
  const jwt = deps.jwt ?? jwtService;
  const normalizedEmail = input.email.trim().toLowerCase();

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: {
      id: true,
      role: true,
      displayName: true,
      passwordHash: true,
    },
  });

  if (!user || !user.passwordHash) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password',
    });
  }

  const valid = await verifyPassword(input.password, user.passwordHash);
  if (!valid) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password',
    });
  }

  const token = await jwt.signToken({
    sub: user.id,
    role: user.role,
  });

  return {
    token,
    user: {
      id: user.id,
      role: user.role,
      display_name: user.displayName,
    },
  };
}
