import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { prisma } from '../../prisma/client.js';
import { EXPO_PUSH_TOKEN } from '../../shared/push/push.service.js';

const tokenSchema = z.object({
  body: z.object({ token: z.string().trim().max(200).regex(EXPO_PUSH_TOKEN, 'Not an Expo push token') }),
  query: z.object({}),
  params: z.object({}),
});

type TokenBody = z.infer<typeof tokenSchema>['body'];

// A phone belongs to whoever signed in on it last, so a token moves between accounts
const saveToken = (userId: string, { token }: TokenBody) =>
  prisma.pushToken.upsert({
    where: { token },
    create: { token, userId },
    update: { userId },
    select: { id: true },
  });

// Only removes the caller's own token, so nobody can switch off someone else's alerts
const removeToken = async (userId: string, { token }: TokenBody) => {
  await prisma.pushToken.deleteMany({ where: { token, userId } });
};

const respond =
  (action: (req: Request) => Promise<unknown>, statusCode: number) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await action(req);
      res.status(statusCode).json({ status: 'success', data: null });
    } catch (error) {
      next(error);
    }
  };

const pushTokenRouter = Router();

pushTokenRouter.use(authMiddleware);
pushTokenRouter.post(
  '/',
  validate(tokenSchema),
  respond((req) => saveToken(req.user!.id, req.body), 201)
);
pushTokenRouter.delete(
  '/',
  validate(tokenSchema),
  respond((req) => removeToken(req.user!.id, req.body), 200)
);

export default pushTokenRouter;
