import { z } from 'zod';

const credentials = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(72),
});

export const adminRegisterSchema = z.object({
  body: credentials.extend({
    name: z.string().trim().min(2).max(100),
  }),
  query: z.object({}),
  params: z.object({}),
});

export const adminLoginSchema = z.object({
  body: credentials,
  query: z.object({}),
  params: z.object({}),
});

export type AdminRegisterInput = z.infer<typeof adminRegisterSchema>['body'];
export type AdminLoginInput = z.infer<typeof adminLoginSchema>['body'];

// Admins guard every farm and order, so their passwords must be longer than buyers'
export const ADMIN_MIN_PASSWORD_LENGTH = 12;

export const adminChangePasswordSchema = z.object({
  body: z.object({
    currentPassword: z.string().min(1).max(72),
    newPassword: z
      .string()
      .min(ADMIN_MIN_PASSWORD_LENGTH, `Use at least ${ADMIN_MIN_PASSWORD_LENGTH} characters`)
      .max(72),
  }),
  query: z.object({}),
  params: z.object({}),
});

export type AdminChangePasswordInput = z.infer<typeof adminChangePasswordSchema>['body'];
