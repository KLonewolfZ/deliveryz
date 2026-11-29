import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { DatabaseSync } from 'node:sqlite';
import { Auth } from '../src/auth.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http, next, sleep } from './helpers.js';

const HOME = { lat: 13.7300, lng: 100.5400 };
const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'db-')), 'delivery.db');

test('schema migrations run once; reopening keeps the version; Sets survive as arrays', () => {
  const path = tmpDb();
  const a = new Store(path);
  assert.equal(a.version, 6, 'v1 core, v2 wallet, v3 transfers, v4 notifications, v5 support tickets, v6 promotions');
  a.saveOrder({ id: 'o1', customerId: 'c', restaurantKey: 'r', status: 'SEARCHING', createdAt: Date.now(), declinedBy: new Set(['R1']) });
  a.close();
  const b = new Store(path);
  assert.equal(b.version, 6);
  assert.deepEqual(b.loadState().orders[0].declinedBy, ['R1']);
  b.close();
});

test('a transaction is all or nothing', () => {
  const s = new Store();
  assert.throws(() => s.transaction(() => {
    s.saveOrder({ id: 'x', restaurantKey: 'r', status: 'SEARCHING', createdAt: 1 });
    throw new Error('boom');
  }));
  assert.equal(s.counts().orders, 0);
});

test('backup produces a complete, openable copy while the database is in use', () => {
  const s = new Store(tmpDb());
  s.saveOrder({ id: 'o1', restaurantKey: 'r', status: 'DELIVERED', createdAt: Date.now() });
  const copy = join(mkdtempSync(join(tmpdir(), 'bk-')), 'backup.db');
  s.backup(copy);
  assert.ok(existsSync(copy));
  assert.equal(new Store(copy).counts().orders, 1);
});

/** Start a server on a database file (a fresh process would do exactly this). */
async function boot(path, opts = {}) {
  const store = new Store(path);
  const app = createServer({ batchWindowMs: 0, offerTimeoutMs: 60_000, timeScale: 0.001, ...opts },
    { auth: new Auth({ store }), store, payments: { allowSimulate: true } });
  const port = await app.listen(0);
  return { app, store, port, base: `http://localhost:${port}`, stop: async () => { await app.close(); store.close(); } };
}

test('restart: finished work, money, ratings, settings and logins all survive', async () => {
  const path = tmpDb();
  let s = await boot(path);
  const C = as(s.app, 'customer'), R = as(s.app, 'rider', { riderCode: 'R1' }), A = as(s.app, 'admin');
  const M = as(s.app, 'merchant', { restaurantId: 'somtam-silom' });
  const kitchen = wsAs(s.port, 'role=merchant', M.cookie);
  await next(kitchen, 'merchant:state');
  kitchen.send(JSON.stringify({ type: 'settings', autoAccept: true, defaultPrepMin: 5 }));
  await next(kitchen, 'merchant:update');
  const rider = wsAs(s.port, 'role=rider', R.cookie);
  await next(rider, 'rider:state');
  rider.send(JSON.stringify({ type: 'location', lat: 13.7282, lng: 100.5312 }));
  await sleep(30);
  await http(s.base, A.cookie).post('/api/pricing', { weather: 'HEAVY_RAIN' });

  // a cash order, delivered and rated
  const offerP = next(rider, 'offer');
  const o = await (await http(s.base, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 2 }] })).json();
  const offer = await offerP;
  rider.send(JSON.stringify({ type: 'accept', jobId: offer.job.id })); await sleep(30);
  rider.send(JSON.stringify({ type: 'status', orderId: o.id, status: 'PICKED_UP' }));
  rider.send(JSON.stringify({ type: 'status', orderId: o.id, status: 'DELIVERED' })); await sleep(50);
  assert.equal((await http(s.base, C.cookie).post(`/api/orders/${o.id}/rating`, { rider: { stars: 5, tags: ['fast'] }, restaurant: { stars: 4 } })).status, 201);
  // a PromptPay order paid and then cancelled -> refund owed
  const p = await (await http(s.base, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'promptpay' })).json();
  await http(s.base, C.cookie).post(`/api/payments/${p.payment.id}/simulate-paid`);
  await http(s.base, C.cookie).post(`/api/orders/${p.id}/cancel`);
  const earnings = (await (await http(s.base, R.cookie).get('/api/riders/me')).json()).rider.earnings;
  assert.ok(earnings > 0);
  kitchen.close(); rider.close();
  await s.stop();

  // ---- restart ----
  s = await boot(path);
  try {
    const me = http(s.base, C.cookie); // same cookie as before the restart
    const mine = await (await me.get('/api/me/orders')).json();
    assert.deepEqual(mine.map((x) => x.status).sort(), ['CANCELLED', 'DELIVERED'], 'customer still logged in, history intact');
    const delivered = mine.find((x) => x.id === o.id);
    assert.equal(delivered.rated, true);
    assert.equal(delivered.payment.status, 'COLLECTED');
    const riderAgain = await (await http(s.base, R.cookie).get('/api/riders/me')).json();
    assert.equal(riderAgain.rider.earnings, earnings, 'rider earnings kept');
    assert.equal(riderAgain.rider.rating.avg, 5);
    const shops = await (await http(s.base).get('/api/restaurants')).json();
    assert.equal(shops.find((r) => r.id === 'somtam-silom').rating.count, 1);
    assert.equal(s.app.dispatcher.merchants.get('somtam-silom').autoAccept, true, 'restaurant settings kept');
    assert.equal((await (await http(s.base).get('/api/pricing')).json()).weather.id, 'HEAVY_RAIN');
    const refunds = await (await http(s.base, A.cookie).get('/api/admin/payments?status=REFUND_PENDING')).json();
    assert.deepEqual(refunds.map((x) => x.orderId), [p.id], 'refund still owed after restart');
  } finally { await s.stop(); }
});

test('restart: unfinished orders resume (payment, restaurant, searching, on the road)', async () => {
  const path = tmpDb();
  let s = await boot(path, { merchantAcceptTimeoutMs: 60_000_000 }); // × 0.001 = 60 s
  const C = as(s.app, 'customer'), R = as(s.app, 'rider', { riderCode: 'R1' });
  const M = as(s.app, 'merchant', { restaurantId: 'khaoman-pratunam' });
  const kitchen = wsAs(s.port, 'role=merchant', M.cookie);
  await next(kitchen, 'merchant:state'); kitchen.close();
  const order = (restaurantId, extra = {}) => http(s.base, C.cookie).post('/api/orders', { restaurantId, dropoff: HOME, items: [{ id: restaurantId === 'somtam-silom' ? 'st1' : 'km1', qty: 1 }], ...extra }).then((r) => r.json());

  const awaitingPay = await order('somtam-silom', { paymentMethod: 'promptpay' });
  const atKitchen = await order('khaoman-pratunam');               // PENDING_RESTAURANT
  const searching = await order('somtam-silom');                    // no rider online -> SEARCHING
  // one order already on the road with R1
  const rider = wsAs(s.port, 'role=rider', R.cookie);
  await next(rider, 'rider:state');
  const offerP = next(rider, 'offer');
  rider.send(JSON.stringify({ type: 'location', lat: 13.7282, lng: 100.5312 }));
  const offer = await offerP;                                        // R1 is offered the searching order
  rider.send(JSON.stringify({ type: 'accept', jobId: offer.job.id })); await sleep(30);
  rider.send(JSON.stringify({ type: 'status', orderId: searching.id, status: 'PICKED_UP' })); await sleep(30);
  const waiting = await order('somtam-silom');                      // R1 busy -> stays SEARCHING
  rider.close(); await sleep(30);
  const before = Object.fromEntries([awaitingPay, atKitchen, searching, waiting].map((x) => [x.id, s.app.dispatcher.orders.get(x.id).status]));
  assert.deepEqual(Object.values(before), ['AWAITING_PAYMENT', 'PENDING_RESTAURANT', 'PICKED_UP', 'SEARCHING']);
  await s.stop();

  // ---- restart ----
  s = await boot(path, { merchantAcceptTimeoutMs: 60_000_000 });
  try {
    assert.equal(s.app.restored.resumed, 4);
    // 1. the customer can still pay, and the order then goes to the restaurant
    await http(s.base, C.cookie).post(`/api/payments/${awaitingPay.payment.id}/simulate-paid`);
    assert.notEqual(s.app.dispatcher.orders.get(awaitingPay.id).status, 'AWAITING_PAYMENT');
    // 2. the kitchen still has the order waiting and can accept it
    const kitchen2 = wsAs(s.port, 'role=merchant', M.cookie);
    const st = await next(kitchen2, 'merchant:state');
    assert.ok(st.orders.some((x) => x.id === atKitchen.id && x.status === 'PENDING_RESTAURANT'));
    kitchen2.send(JSON.stringify({ type: 'accept', orderId: atKitchen.id, prepMin: 5 })); await sleep(30);
    assert.equal(s.app.dispatcher.orders.get(atKitchen.id).status, 'SEARCHING');
    // 3. the rider reconnects, gets the job back and finishes it; then is free for the waiting order
    const rider2 = wsAs(s.port, 'role=rider', R.cookie);
    const rs = await next(rider2, 'rider:state');
    assert.equal(rs.job?.orderIds[0], searching.id, 'job restored to its rider');
    rider2.send(JSON.stringify({ type: 'location', lat: 13.7282, lng: 100.5312 }));
    const offer2 = next(rider2, 'offer');
    rider2.send(JSON.stringify({ type: 'status', orderId: searching.id, status: 'DELIVERED' }));
    assert.ok((await offer2).job.orderIds.includes(waiting.id), 'the waiting order is dispatched after the restart');
    kitchen2.close(); rider2.close();
  } finally { await s.stop(); }
});

test('restart: a payment window that ran out while the server was down expires at once', async () => {
  const path = tmpDb();
  const store = new Store(path);
  const app = createServer({ batchWindowMs: 0 }, { auth: new Auth({ store }), store, payments: { ttlMs: 20 } });
  const port = await app.listen(0);
  const C = as(app, 'customer');
  const o = await (await http(`http://localhost:${port}`, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'promptpay' })).json();
  app.dispatcher.shutdown(); // stop timers: simulate the process dying before expiry
  await app.close(); store.close();
  await sleep(40);
  const s = await boot(path);
  try {
    await sleep(20);
    const after = s.app.dispatcher.orders.get(o.id);
    assert.equal(after.status, 'CANCELLED');
    assert.equal(after.cancelReason, 'payment_expired');
    assert.equal(s.app.payments.forOrder(o.id).status, 'EXPIRED');
  } finally { await s.stop(); }
});

test('failed rider searches do not pile up job rows', async () => {
  const s = await boot(tmpDb(), { retryDelayMs: 10 });
  try {
    const C = as(s.app, 'customer');
    await http(s.base, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }] });
    await sleep(120); // ~10 retries with no rider online
    assert.equal(s.store.counts().jobs, 0);
  } finally { await s.stop(); }
});

test('an existing v1 database is upgraded to the latest schema without losing data', () => {
  const path = tmpDb();
  const a = new Store(path);
  a.saveOrder({ id: 'old', restaurantKey: 'r', status: 'DELIVERED', createdAt: Date.now() });
  a.close();
  // roll the file back to what a v1 install looked like
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE promo_redemptions; DROP TABLE promotions; DROP TABLE support_tickets; DROP TABLE notifications; DROP TABLE push_subscriptions; DROP TABLE transfers; DROP TABLE wallet_entries; DROP TABLE wallets; DROP TABLE topups; UPDATE schema_version SET version = 1;');
  raw.close();
  const b = new Store(path);
  assert.equal(b.version, 6);
  assert.equal(b.counts().orders, 1);
  assert.equal(b.walletBalance('nobody'), 0);
  b.close();
});
