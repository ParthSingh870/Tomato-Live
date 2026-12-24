export type UserRole = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';

export interface AuthenticatedPrincipal {
  id: string;
  role: UserRole;
  displayName: string;
  jti: string;
  expMs?: number;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthenticatedPrincipal;
  }
}
