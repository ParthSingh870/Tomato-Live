import { z } from 'zod';

export const loginBodySchema = z.strictObject({
  email: z.email('Valid email is required').max(254),
  password: z.string().min(1, 'Password is required').max(200),
});

export const authUserResponseSchema = z.object({
  id: z.uuid(),
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']),
  display_name: z.string(),
});

export const loginResponseSchema = z.object({
  token: z.string(),
  user: authUserResponseSchema,
});

export type LoginBody = z.infer<typeof loginBodySchema>;
export type AuthUserResponse = z.infer<typeof authUserResponseSchema>;
export type LoginResponse = z.infer<typeof loginResponseSchema>;
