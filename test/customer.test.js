import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dispatcher } from '../src/dispatcher.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http } from './helpers.js';

const SHOP = { lat: 13.7510, lng: 100.5410 };
const HOME = { lat: 13.7560, lng: 100.5350 };

test('customers can cancel only their own order, and only before a rider accepts', () => {
  const d = new Dispatcher({ batchWindowMs: 0, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7512, 100.5405);
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, customerId: 'c1' });
  assert.equal(d.customerCancel(o.id, 'someone-else').code, 403);
  d.acceptOffer('A', d.orders.get(o.id).jobId);
  assert.equal(d.customerCancel(o.id, 'c1').code, 409, 'rider already on the way');

  const p = d.createOrder({ pickup: SHOP, dropoff: HOME, customerId: 'c1' });
  assert.ok(d.customerCancel(p.id, 'c1').ok);
  assert.equal(d.orders.get(p.id).cancelReason, 'customer_cancelled');
  assert.equal(d.riders.get('A').status, 'BUSY', 'the other job is untouched');
  d.shutdown();
});

test('ETA includes waiting at the restaurant when the food is not ready yet', () => {
  let t = 1_000_000;
  const d = new Dispatcher({ batchWindowMs: 0, offerTimeoutMs: 60_000, now: () => t });
  d.registerMerchant('shop');
  d.updateMerchant('shop', { autoAccept: true, defaultPrepMin: 30 }); // food in 30 min
  d.updateRiderLocation('A', 13.7512, 100.5405); // already at the restaurant
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, restaurantId: 'shop' });
  t += 25 * 60_000; // dispatch happens 5 min before ready
  d.updateRiderLocation('A', 13.7512, 100.5405);
  d.planRestaurant('shop');
  d.acceptOffer('A', d.orders.get(o.id).jobId);
  const ev = [];
  d.on('tracking', (e) => ev.push(e));
  d.updateRiderLocation('A', 13.7512, 100.5405);
  assert.ok(ev[0].etaMin >= 5, `rider waits ~5 min for food, eta ${ev[0].etaMin}`);
  d.merchantReady('shop', o.id);
  d.updateRiderLocation('A', 13.7512, 100.5405);
  assert.ok(ev[1].etaMin < ev[0].etaMin - 4, 'food ready -> ETA drops');
  d.shutdown();
});

const next = (ws, pred) => new Promise((resolve) => {
  const h = (raw) => { const m = JSON.parse(raw); if (pred(m)) { ws.off('message', h); resolve(m.data); } };
  ws.on('message', h);
});

test('customer flow over HTTP: quote by restaurant, order with locked price, live status, cancel rules', async () => {
  const app = createServer({ batchWindowMs: 0 });
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const me = as(app, 'customer'), stranger = as(app, 'customer');
    const anon = http(base), mine = http(base, me.cookie), theirs = http(base, stranger.cookie);
    const q = await (await anon.post('/api/quote', { restaurantId: 'somtam-silom', dropoff: HOME })).json();
    assert.ok(q.fee > 0 && q.id, 'quotes are public');
    assert.equal((await anon.post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }] })).status, 401, 'ordering needs login');
    const res = await mine.post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, quoteId: q.id, customerId: stranger.user.id,
      items: [{ id: 'st1', qty: 1 }, { id: 'st5', qty: 2 }] });
    const order = await res.json();
    assert.equal(order.price.fee, q.fee);
    assert.ok(order.price.locked);
    assert.equal(order.subtotal, 70);
    assert.equal(app.dispatcher.orders.get(order.id).customerId, me.user.id, 'customerId in the body is ignored');

    assert.equal((await theirs.get(`/api/orders/${order.id}`)).status, 404, 'other customers cannot see it');
    assert.equal((await mine.get(`/api/orders/${order.id}`)).status, 200);
    assert.deepEqual((await (await mine.get('/api/me/orders')).json()).map((o) => o.id), [order.id]);
    assert.deepEqual(await (await theirs.get('/api/me/orders')).json(), []);

    const ws = wsAs(port, `role=customer&orderId=${order.id}`, me.cookie);
    const first = await next(ws, (m) => m.type === 'order:update');
    assert.equal(first.id, order.id);
    const spy = wsAs(port, `role=customer&orderId=${order.id}`, stranger.cookie);
    assert.equal(await new Promise((r) => spy.once('close', r)), 4004, 'cannot watch someone else\'s order');

    assert.equal((await theirs.post(`/api/orders/${order.id}/cancel`)).status, 404);
    const cancelled = next(ws, (m) => m.data?.status === 'CANCELLED');
    assert.equal((await mine.post(`/api/orders/${order.id}/cancel`)).status, 200);
    assert.equal((await cancelled).cancelReason, 'customer_cancelled');
    assert.equal((await mine.post(`/api/orders/${order.id}/cancel`)).status, 409);
    ws.close();
  } finally { await app.close(); }
});
