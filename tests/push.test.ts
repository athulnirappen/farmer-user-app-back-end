import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  bearer,
  createCategory,
  createFarmer,
  createProduct,
  createUser,
  prisma,
  resetDatabase,
} from './helpers.js';

type SentMessage = { to: string; title: string; body: string; data?: { orderId?: string } };

// Stands in for Expo's push service; each call answers with one ticket per message
const expo = vi.hoisted(() => ({
  sent: [] as SentMessage[],
  unregistered: new Set<string>(),
}));

const fakeFetch = vi.fn(async (_url: string, init: { body: string }) => {
  const messages = JSON.parse(init.body) as SentMessage[];
  expo.sent.push(...messages);
  return {
    ok: true,
    json: async () => ({
      data: messages.map(({ to }) =>
        expo.unregistered.has(to)
          ? { status: 'error', details: { error: 'DeviceNotRegistered' } }
          : { status: 'ok' }
      ),
    }),
  };
});

const token = (name: string) => `ExponentPushToken[${name}]`;

const register = (accessToken: string, pushToken: string) =>
  api.post('/users/me/push-tokens').set(bearer(accessToken)).send({ token: pushToken });

// Notifications go out after the response, so wait for them to arrive
const sentTo = async (pushToken: string, count = 1) => {
  await vi.waitFor(() => expect(expo.sent.filter(({ to }) => to === pushToken)).toHaveLength(count));
  return expo.sent.filter(({ to }) => to === pushToken);
};

beforeEach(async () => {
  await resetDatabase();
  expo.sent.length = 0;
  expo.unregistered.clear();
  fakeFetch.mockClear();
  vi.stubGlobal('fetch', fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('push tokens', () => {
  it('saves a token, moves it to whoever signs in next, and only lets its owner remove it', async () => {
    const first = await createUser();
    const second = await createUser();

    await register(first.token, 'not-a-token').expect(400);
    await register(first.token, token('phone-1')).expect(201);
    await register(first.token, token('phone-1')).expect(201);
    expect(await prisma.pushToken.count()).toBe(1);

    await register(second.token, token('phone-1')).expect(201);
    expect((await prisma.pushToken.findFirstOrThrow()).userId).toBe(second.user.id);

    await api
      .delete('/users/me/push-tokens')
      .set(bearer(first.token))
      .send({ token: token('phone-1') })
      .expect(200);
    expect(await prisma.pushToken.count()).toBe(1);

    await api
      .delete('/users/me/push-tokens')
      .set(bearer(second.token))
      .send({ token: token('phone-1') })
      .expect(200);
    expect(await prisma.pushToken.count()).toBe(0);
  });
});

describe('order notifications', () => {
  const setUp = async () => {
    const buyer = await createUser();
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { price: 40, stock: 20 });
    await register(buyer.token, token('buyer')).expect(201);
    await register(farmer.token, token('farmer')).expect(201);

    const placeOrder = async () => {
      const response = await api
        .post('/orders')
        .set(bearer(buyer.token))
        .send({
          fulfilmentType: 'PICKUP',
          timeSlot: '07-09',
          items: [{ productId: product.id, quantity: 2 }],
        })
        .expect(201);
      return response.body.data.orders[0] as { id: string };
    };

    return { buyer, farmer, placeOrder };
  };

  it('tells the farmer about a new order and the buyer when it is confirmed', async () => {
    const { buyer, farmer, placeOrder } = await setUp();
    const order = await placeOrder();

    const [newOrder] = await sentTo(token('farmer'));
    expect(newOrder.title).toBe('New order from Test Person · ₹80');
    expect(newOrder.body).toContain('Tomato × 2');
    expect(newOrder.data).toEqual({ orderId: order.id });

    await api
      .patch(`/orders/${order.id}/status`)
      .set(bearer(farmer.token))
      .send({ status: 'CONFIRMED' })
      .expect(200);
    const [confirmed] = await sentTo(token('buyer'));
    expect(confirmed.title).toBe('Order confirmed');
    expect(confirmed.body).toContain('Test Farm confirmed your order');

    // Nobody is told about their own action
    expect(expo.sent.filter(({ to }) => to === token('buyer'))).toHaveLength(1);
    void buyer;
  });

  it('tells the other side when an order is cancelled', async () => {
    const { buyer, farmer, placeOrder } = await setUp();

    const byBuyer = await placeOrder();
    await sentTo(token('farmer'));
    await api.post(`/orders/${byBuyer.id}/cancel`).set(bearer(buyer.token)).expect(200);
    const farmerMessages = await sentTo(token('farmer'), 2);
    expect(farmerMessages[1].title).toBe('Order cancelled by the buyer');

    const byFarmer = await placeOrder();
    await sentTo(token('farmer'), 3);
    await api
      .post(`/orders/${byFarmer.id}/cancel`)
      .set(bearer(farmer.token))
      .send({ reason: 'Rain damaged the crop' })
      .expect(200);
    const [cancelled] = await sentTo(token('buyer'));
    expect(cancelled.title).toBe('Order cancelled');
    expect(cancelled.body).toContain('Reason: Rain damaged the crop');
  });

  it('forgets a phone that Expo says is no longer registered', async () => {
    const { placeOrder } = await setUp();
    expo.unregistered.add(token('farmer'));

    await placeOrder();
    await sentTo(token('farmer'));
    await vi.waitFor(async () =>
      expect(await prisma.pushToken.findUnique({ where: { token: token('farmer') } })).toBeNull()
    );
  });

  it('still places the order when Expo is down', async () => {
    const { placeOrder } = await setUp();
    fakeFetch.mockImplementationOnce(async () => {
      throw new Error('network down');
    });

    await placeOrder();
    expect(await prisma.order.count()).toBe(1);
  });
});
