import type { NextFunction, Request, Response } from 'express';
import { getPrismaClient } from '../infrastructure/database/prisma.js';
import { jwtService as defaultJwtService, type JwtService } from '../modules/auth/jwt.service.js';
import { AppError } from '../shared/errors/app-error.js';
import type { UserRole } from '../shared/types/auth.js';

export interface AuthUserLookup {
  id: string;
  role: UserRole;
  displayName: string;
}

export interface AuthenticateOptions {
  jwtService?: JwtService;
  findUserById?: (id: string) => Promise<AuthUserLookup | null>;
}

async function defaultFindUserById(id: string): Promise<AuthUserLookup | null> {
  const prisma = getPrismaClient();
  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      role: true,
      displayName: true,
    },
  });

  if (!user) {
    return null;
  }

  return {
    id: user.id,
    role: user.role,
    displayName: user.displayName,
  };
}

export function createAuthenticateMiddleware(options: AuthenticateOptions = {}) {
  const jwt = options.jwtService ?? defaultJwtService;
  const findUserById = options.findUserById ?? defaultFindUserById;

  return async function authenticateMiddleware(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (req.user) {
      next();
      return;
    }

    const authHeader = req.header('authorization');
    if (!authHeader) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    const parts = authHeader.trim().split(/\s+/);
    if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer' || !parts[1]) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    const token = parts[1];

    try {
      const claims = await jwt.verifyToken(token);
      const user = await findUserById(claims.sub);

      if (!user || user.role !== claims.role) {
        next(
          new AppError({
            statusCode: 401,
            code: 'INVALID_TOKEN',
            message: 'Invalid authentication token',
          }),
        );
        return;
      }

      req.user = {
        id: user.id,
        role: user.role,
        displayName: user.displayName,
        jti: claims.jti,
        expMs: claims.exp * 1000,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const requireAuth = createAuthenticateMiddleware();
