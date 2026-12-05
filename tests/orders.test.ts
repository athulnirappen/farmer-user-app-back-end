import { UserRole } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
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

const pickup = { fulfilmentType: 'PICKUP', timeSlot: '07-09' };

const placeOrder = async (token: string, productId: string, quantity = 2) => {
  const response = await api
    .post('/orders')
    .set(bearer(token))
    .send({ ...pickup, items: [{ productId, quantity }] })
    .expect(201);
  return response.body.data;
};

const firstOrder = (result: { orders: { id: string }[] }) => result.orders[0];

const stockOf = async (productId: string) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stock;

describe('checkout', () => {
  beforeEach(resetDatabase);

  it('splits one checkout into one order per farm and takes stock', async () => {
    const buyer = await createUser();
    const farmA = await createFarmer();
    const farmB = await createFarmer();
    const category = await createCategory();
    const tomato = await createProduct(farmA.farm.id, category.id, { price: 40, stock: 10 });
    const onion = await createProduct(farmB.farm.id, category.id, { price: 25, stock: 10 });

    await api
      .post('/orders')
      .set(bearer(buyer.token))
      .send({
        ...pickup,
        items: [
          { productId: tomato.id, quantity: 2 },
          { productId: onion.id, quantity: 4 },
        ],
      })
      .expect(201);

    const orders = await prisma.order.findMany({ orderBy: { totalAmount: 'asc' } });
    expect(orders).toHaveLength(2);
    expect(orders[0].orderGroupId).toBe(orders[1].orderGroupId);
    expect(orders.map((order) => order.totalAmount.toString())).toEqual(['80', '100']);
    expect(await stockOf(tomato.id)).toBe(8);
    expect(await stockOf(onion.id)).toBe(6);
  });

  it('refuses more than is in stock and leaves stock alone', async () => {
    const buyer = await createUser();
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { stock: 1 });

    await api
      .post('/orders')
      .set(bearer(buyer.token))
      .send({ ...pickup, items: [{ productId: product.id, quantity: 2 }] })
      .expect(409);

    expect(await stockOf(product.id)).toBe(1);
    expect(await prisma.order.count()).toBe(0);
  });

  it('sells the last stock to only one of two buyers ordering at the same moment', async () => {
    const [first, second] = [await createUser(), await createUser()];
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { stock: 3 });

    const order = (token: string) =>
      api
        .post('/orders')
        .set(bearer(token))
        .send({ ...pickup, items: [{ productId: product.id, quantity: 2 }] });
    const responses = await Promise.all([order(first.token), order(second.token)]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const refused = responses.find((response) => response.status === 409)!;
    // The message shows what is really left, not what was there when checkout began
    expect(refused.body.message).toMatch(/^Only 1 /);
    expect(await stockOf(product.id)).toBe(1);
    expect(await prisma.order.count()).toBe(1);
  });

  it('says a product sold out when another buyer took the last of it', async () => {
    const [first, second] = [await createUser(), await createUser()];
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { stock: 2 });

    await placeOrder(first.token, product.id, 2);
    const refused = await api
      .post('/orders')
      .set(bearer(second.token))
      .send({ ...pickup, items: [{ productId: product.id, quantity: 1 }] })
      .expect(409);
    expect(refused.body.message).toMatch(/just sold out/);
  });

  it('checks out from the cart and empties it', async () => {
    const buyer = await createUser();
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id);

    await api
      .post('/cart/items')
      .set(bearer(buyer.token))
      .send({ productId: product.id, quantity: 1 })
      .expect(200);

    await api.post('/orders/from-cart').set(bearer(buyer.token)).send(pickup).expect(201);

    expect(await prisma.cartItem.count()).toBe(0);
  });

  it('stops a cart checkout when the price has changed', async () => {
    const buyer = await createUser();
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { price: 40 });

    await api
      .post('/cart/items')
      .set(bearer(buyer.token))
      .send({ productId: product.id, quantity: 1 })
      .expect(200);
    await prisma.product.update({ where: { id: product.id }, data: { price: 55 } });

    await api.post('/orders/from-cart').set(bearer(buyer.token)).send(pickup).expect(409);
    expect(await prisma.order.count()).toBe(0);
  });
});

describe('cancelling and fulfilling', () => {
  beforeEach(resetDatabase);

  const setup = async () => {
    const buyer = await createUser();
    const farmer = await createFarmer();
    const category = await createCategory();
    const product = await createProduct(farmer.farm.id, category.id, { stock: 10 });
    const order = firstOrder(await placeOrder(buyer.token, product.id));
    return { buyer, farmer, product, order };
  };

  it('lets the buyer cancel a PLACED order and puts the stock back', async () => {
    const { buyer, product, order } = await setup();

    await api.post(`/orders/${order.id}/cancel`).set(bearer(buyer.token)).expect(200);

    expect(await stockOf(product.id)).toBe(10);
  });

  it('puts stock back once when buyer and farmer cancel at the same moment', async () => {
    const { buyer, farmer, product, order } = await setup();

    const responses = await Promise.all([
      api.post(`/orders/${order.id}/cancel`).set(bearer(buyer.token)),
      api
        .post(`/orders/${order.id}/cancel`)
        .set(bearer(farmer.token))
        .send({ reason: 'Out of stock' }),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await stockOf(product.id)).toBe(10);
  });

  it('stops the buyer cancelling once confirmed, but lets the farmer', async () => {
    const { buyer, farmer, product, order } = await setup();

    await api
      .patch(`/orders/${order.id}/status`)
      .set(bearer(farmer.token))
      .send({ status: 'CONFIRMED' })
      .expect(200);

    await api.post(`/orders/${order.id}/cancel`).set(bearer(buyer.token)).expect(409);
    await api.post(`/orders/${order.id}/cancel`).set(bearer(farmer.token)).expect(200);

    expect(await stockOf(product.id)).toBe(10);
  });

  it('moves status only in order, and never past COMPLETED', async () => {
    const { farmer, order } = await setup();
    const move = (status: string) =>
      api.patch(`/orders/${order.id}/status`).set(bearer(farmer.token)).send({ status });

    await move('COMPLETED').expect(409);
    await move('CONFIRMED').expect(200);
    await move('COMPLETED').expect(200);
    await api.post(`/orders/${order.id}/cancel`).set(bearer(farmer.token)).expect(409);
  });

  it('hides an order from people who are not part of it', async () => {
    const { order } = await setup();
    const stranger = await createUser();
    const otherFarmer = await createFarmer();

    await api.get(`/orders/${order.id}`).set(bearer(stranger.token)).expect(404);
    await api.get(`/orders/${order.id}`).set(bearer(otherFarmer.token)).expect(404);
  });

  it('lets an admin read any order', async () => {
    const { order } = await setup();
    const admin = await createUser(UserRole.ADMIN);

    await api.get(`/orders/${order.id}`).set(bearer(admin.token)).expect(200);
  });
});

describe('order alerts', () => {
  beforeEach(resetDatabase);

  it("counts a farm's orders still waiting for it to confirm", async () => {
    const buyer = await createUser();
    const farm = await createFarmer();
    const otherFarm = await createFarmer();
    const category = await createCategory();
    const tomato = await createProduct(farm.farm.id, category.id, { stock: 20 });
    const onion = await createProduct(otherFarm.farm.id, category.id, { stock: 20 });

    const first = firstOrder(await placeOrder(buyer.token, tomato.id));
    await placeOrder(buyer.token, tomato.id);
    await placeOrder(buyer.token, onion.id);

    const summary = () =>
      api.get('/orders/farmer/summary').set(bearer(farm.token)).expect(200);
    expect((await summary()).body.data).toEqual({ newOrders: 2 });

    await api
      .patch(`/orders/${first.id}/status`)
      .set(bearer(farm.token))
      .send({ status: 'CONFIRMED' })
      .expect(200);
    expect((await summary()).body.data).toEqual({ newOrders: 1 });

    // Yesterday's unconfirmed order is history, not news
    await prisma.order.updateMany({
      where: { farmId: farm.farm.id, status: 'PLACED' },
      data: { deliveryDate: new Date('2020-01-01T00:00:00.000Z') },
    });
    expect((await summary()).body.data).toEqual({ newOrders: 0 });

    await api.get('/orders/farmer/summary').set(bearer(buyer.token)).expect(403);
  });

  it("counts changes to a buyer's orders made by someone else since a time", async () => {
    const buyer = await createUser();
    const farm = await createFarmer();
    const category = await createCategory();
    const tomato = await createProduct(farm.farm.id, category.id, { stock: 20 });

    const confirmed = firstOrder(await placeOrder(buyer.token, tomato.id));
    const cancelledByFarm = firstOrder(await placeOrder(buyer.token, tomato.id));
    const cancelledByBuyer = firstOrder(await placeOrder(buyer.token, tomato.id));
    const since = new Date().toISOString();

    await api
      .patch(`/orders/${confirmed.id}/status`)
      .set(bearer(farm.token))
      .send({ status: 'CONFIRMED' })
      .expect(200);
    await api
      .post(`/orders/${cancelledByFarm.id}/cancel`)
      .set(bearer(farm.token))
      .send({ reason: 'Out of stock' })
      .expect(200);
    await api.post(`/orders/${cancelledByBuyer.id}/cancel`).set(bearer(buyer.token)).expect(200);

    const updates = (after: string) =>
      api.get(`/orders/updates?since=${encodeURIComponent(after)}`).set(bearer(buyer.token)).expect(200);
    expect((await updates(since)).body.data).toEqual({ updates: 2 });
    expect((await updates(new Date().toISOString())).body.data).toEqual({ updates: 0 });

    await api.get('/orders/updates').set(bearer(buyer.token)).expect(400);
  });
});
