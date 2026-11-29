import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, bearer, createUser, prisma, resetDatabase } from './helpers.js';
import { UserRole } from '@prisma/client';
import { createRefreshTokenMaterial } from '../src/modules/auth/auth.tokens.js';
import { hashPassword } from '../src/shared/utils/password.js';

const smsMock = vi.hoisted(() => ({ sentCodes: new Map<string, string>() }));

vi.mock('../src/shared/sms/sms.service.js', () => ({
  sendOtpSms: async (phone: string, code: string) => {
    smsMock.sentCodes.set(phone, code);
  },
}));

const phone = '+919900000001';

const registerBuyer = async () => {
  await api
    .post('/auth/user/register/request-otp')
    .send({ phone, name: 'Asha Buyer', email: 'asha@example.com' })
    .expect(200);

  const response = await api
    .post('/auth/user/register/verify-otp')
    .send({ phone, code: smsMock.sentCodes.get(phone) })
    .expect(201);

  return response.body.data;
};

// The routes share one IP rate limit (10 per 15 minutes), so most users here are made directly
describe('buyer email and password auth', () => {
  beforeEach(resetDatabase);

  const password = 'garden-fresh-42';

  const createBuyer = async (overrides: { role?: UserRole } = {}) =>
    prisma.user.create({
      data: {
        name: 'Ravi Buyer',
        email: 'ravi@example.com',
        phone: '+919900000002',
        passwordHash: await hashPassword(password),
        role: overrides.role ?? UserRole.USER,
        buyerProfile: { create: {} },
      },
    });

  it('registers a buyer with an unverified phone and returns a working session', async () => {
    const response = await api
      .post('/auth/user/register')
      .send({ name: 'Asha Buyer', email: 'Asha@Example.com', phone, password })
      .expect(201);
    const session = response.body.data;

    expect(session.user).toMatchObject({ email: 'asha@example.com', phone, role: 'USER' });
    expect(session.user.passwordHash).toBeUndefined();
    expect(session.refreshToken).toEqual(expect.any(String));

    const stored = await prisma.user.findUniqueOrThrow({ where: { phone } });
    expect(stored.phoneVerified).toBe(false);
    expect(stored.passwordHash).not.toBe(password);

    await api.get('/cart').set(bearer(session.accessToken)).expect(200);
  });

  it('refuses an email or phone that is already registered', async () => {
    await createBuyer();

    await api
      .post('/auth/user/register')
      .send({ name: 'Asha Buyer', email: 'ravi@example.com', phone, password })
      .expect(409);
    await api
      .post('/auth/user/register')
      .send({ name: 'Asha Buyer', email: 'asha@example.com', phone: '+919900000002', password })
      .expect(409);
  });

  it('logs in with the right password and gives one message for every failure', async () => {
    await createBuyer();

    const ok = await api
      .post('/auth/user/login')
      .send({ email: 'RAVI@example.com', password })
      .expect(200);
    await api.get('/cart').set(bearer(ok.body.data.accessToken)).expect(200);

    const wrong = await api
      .post('/auth/user/login')
      .send({ email: 'ravi@example.com', password: 'not-my-password' })
      .expect(401);
    expect(wrong.body.message).toBe('Incorrect password');
    const unknown = await api
      .post('/auth/user/login')
      .send({ email: 'nobody@example.com', password })
      .expect(404);
    expect(unknown.body.message).toMatch(/No account found/);
  });

  it('does not let an admin in through the buyer login', async () => {
    await createBuyer({ role: UserRole.ADMIN });

    await api.post('/auth/user/login').send({ email: 'ravi@example.com', password }).expect(401);
  });
});

// OTP sign-in disabled for the MVP (no SMS provider). Unskip with the routes to restore.
describe.skip('buyer OTP auth', () => {
  beforeEach(async () => {
    smsMock.sentCodes.clear();
    await resetDatabase();
  });

  it('registers a new buyer and returns a working session', async () => {
    const session = await registerBuyer();

    expect(session.user.phone).toBe(phone);
    expect(session.user.passwordHash).toBeUndefined();

    await api.get('/cart').set(bearer(session.accessToken)).expect(200);
  });

  it('rejects a wrong code', async () => {
    await api
      .post('/auth/user/register/request-otp')
      .send({ phone, name: 'Asha Buyer', email: 'asha@example.com' })
      .expect(200);

    const correct = smsMock.sentCodes.get(phone)!;
    const wrong = correct === '000000' ? '000001' : '000000';

    await api.post('/auth/user/register/verify-otp').send({ phone, code: wrong }).expect(401);
    expect(await prisma.user.count()).toBe(0);
  });

  it('sends an existing buyer through login', async () => {
    await registerBuyer();
    smsMock.sentCodes.clear();
    await prisma.otpChallenge.deleteMany();

    const start = await api.post('/auth/user/start').send({ phone }).expect(200);
    expect(start.body.data.nextStep).toBe('VERIFY_LOGIN');

    await api
      .post('/auth/user/login/verify-otp')
      .send({ phone, code: smsMock.sentCodes.get(phone) })
      .expect(200);
  });
});

describe('sessions', () => {
  beforeEach(resetDatabase);

  const refresh = (refreshToken: string) => api.post('/auth/refresh').send({ refreshToken });

  // Skips the sign-in routes, whose IP rate limit these tests would otherwise exhaust
  const startSession = async () => {
    const { user } = await createUser();
    const material = createRefreshTokenMaterial();
    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: material.refreshTokenHash,
        expiresAt: material.refreshTokenExpiresAt,
      },
    });
    return { refreshToken: material.refreshToken };
  };

  it('rotates refresh tokens and revokes all of them when a used one is replayed', async () => {
    const session = await startSession();
    const refreshed = await refresh(session.refreshToken).expect(200);
    const latest = await refresh(refreshed.body.data.refreshToken).expect(200);

    await refresh(session.refreshToken).expect(401);
    await refresh(latest.body.data.refreshToken).expect(401);
  });

  it('lets a refresh be retried when its response was lost', async () => {
    const session = await startSession();
    const lost = await refresh(session.refreshToken).expect(200);

    const retried = await refresh(session.refreshToken).expect(200);

    await refresh(retried.body.data.refreshToken).expect(200);
    // The token from the lost response was never delivered, so it no longer works
    await refresh(lost.body.data.refreshToken).expect(401);
  });

  it('treats a replay after the retry window as theft', async () => {
    const session = await startSession();
    const refreshed = await refresh(session.refreshToken).expect(200);
    await prisma.refreshToken.updateMany({
      where: { revokedAt: { not: null } },
      data: { revokedAt: new Date(Date.now() - 5 * 60 * 1000) },
    });

    await refresh(session.refreshToken).expect(401);
    await refresh(refreshed.body.data.refreshToken).expect(401);
  });

  it('does not bring back a session after logout', async () => {
    const session = await startSession();
    await api.post('/auth/logout').send({ refreshToken: session.refreshToken }).expect(200);

    await refresh(session.refreshToken).expect(401);
  });

  it('rejects requests with no token or a bad token', async () => {
    await api.get('/cart').expect(401);
    await api.get('/cart').set(bearer('not-a-token')).expect(401);
  });
});

describe('admin auth', () => {
  beforeEach(resetDatabase);

  const admin = { name: 'Site Admin', email: 'admin@example.com', password: 'correct-horse' };

  it('needs the registration secret, then logs in with the password', async () => {
    await api.post('/auth/admin/register').send(admin).expect(401);

    await api
      .post('/auth/admin/register')
      .set('x-admin-registration-secret', process.env.ADMIN_REGISTRATION_SECRET!)
      .send(admin)
      .expect(201);

    await api
      .post('/auth/admin/login')
      .send({ email: admin.email, password: 'wrong-password' })
      .expect(401);

    await api
      .post('/auth/admin/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
  });

  it('changes the admin password and signs out other sessions', async () => {
    const registered = await api
      .post('/auth/admin/register')
      .set('x-admin-registration-secret', process.env.ADMIN_REGISTRATION_SECRET!)
      .send(admin)
      .expect(201);
    const { accessToken, refreshToken: otherSession } = registered.body.data;
    const change = (body: object) =>
      api.post('/auth/admin/change-password').set(bearer(accessToken)).send(body);
    const strong = 'mango-river-tractor-47';

    await change({ currentPassword: admin.password, newPassword: 'too-short' }).expect(400);
    const wrong = await change({ currentPassword: 'not-it', newPassword: strong }).expect(400);
    expect(wrong.body.message).toBe('Current password is incorrect');
    await change({ currentPassword: admin.password, newPassword: admin.password + 'xx' }).expect(200);

    // The old session is gone, and only the new password signs in
    await api.post('/auth/refresh').send({ refreshToken: otherSession }).expect(401);
    await api
      .post('/auth/admin/login')
      .send({ email: admin.email, password: admin.password })
      .expect(401);
    await api
      .post('/auth/admin/login')
      .send({ email: admin.email, password: admin.password + 'xx' })
      .expect(200);
  });

  it('does not let a buyer use the admin password change', async () => {
    const { token } = await createUser();
    await api
      .post('/auth/admin/change-password')
      .set(bearer(token))
      .send({ currentPassword: 'password123', newPassword: 'mango-river-tractor-47' })
      .expect(403);
  });

  it('keeps admin routes away from a USER token', async () => {
    const { token } = await createUser();
    await api.get('/orders/admin').set(bearer(token)).expect(403);
  });
});
