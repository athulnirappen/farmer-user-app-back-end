import { Router } from 'express';
import { adminLoginRateLimit } from '../../../middleware/rate-limit.middleware.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { requireRole } from '../../../middleware/require-role.middleware.js';
import { validate } from '../../../middleware/validate.middleware.js';
import { requireAdminRegistrationSecret } from '../../../middleware/admin-registration.middleware.js';
import {
  changeAdminPasswordController,
  loginAdminController,
  registerAdminController,
} from './admin.controller.js';
import {
  adminChangePasswordSchema,
  adminLoginSchema,
  adminRegisterSchema,
} from './admin.schemas.js';

const adminAuthRouter = Router();

adminAuthRouter.post(
  '/register',
  requireAdminRegistrationSecret,
  validate(adminRegisterSchema),
  registerAdminController
);
adminAuthRouter.post('/login', adminLoginRateLimit, validate(adminLoginSchema), loginAdminController);

// Rate limited like sign-in, since it also checks a password
adminAuthRouter.post(
  '/change-password',
  adminLoginRateLimit,
  authMiddleware,
  requireRole('ADMIN'),
  validate(adminChangePasswordSchema),
  changeAdminPasswordController
);

export default adminAuthRouter;