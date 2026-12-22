import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../shared/errors/app-error.js';
import type { UserRole } from '../shared/types/auth.js';

export function requireRoles(...allowedRoles: UserRole[]) {
  const allowed = new Set<UserRole>(allowedRoles);

  return function authorizeRolesMiddleware(req: Request, _res: Response, next: NextFunction): void {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    if (!allowed.has(req.user.role)) {
      next(
        new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Insufficient permissions',
        }),
      );
      return;
    }

    next();
  };
}

export function requireSelfOrAdmin(getTargetUserId: (req: Request) => string | undefined) {
  return function authorizeSelfOrAdminMiddleware(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): void {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    if (req.user.role === 'ADMIN') {
      next();
      return;
    }

    const targetId = getTargetUserId(req);
    if (!targetId || targetId !== req.user.id) {
      next(
        new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Access denied',
        }),
      );
      return;
    }

    next();
  };
}
