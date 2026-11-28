import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dispatcher } from '../src/dispatcher.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http } from './helpers.js';

const SHOP = { lat: 13.7510, lng: 100.5410 };
const HOME = { lat: 13.7560, lng: 100.5350 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// timeScale 0.0001: a 10-minute prep lasts 60 ms, the 5-minute dispatch lead 30 ms.
const opts = { batchWindowMs: 0, offerTimeoutMs: 60_000, timeScale: 0.0001 };

function setup(extra = {}) {
  const d = new Dispatcher({ ...opts, ...extra });
  d.updateRiderLocation('A', 13.7512, 100.5405);
  d.registerMerchant('shop', { name: 'ร้าน' });
  return d;
}
const order = (d, more = {}) => d.createOrder({ pickup: SHOP, dropoff: HOME, restaurantId: 'shop', restaurant: 'ร้าน',
  items: [{ name: 'ข้าวมันไก่', qty: 2, price: 50 }], ...more });

test('orders wait for the restaurant before any rider is offered', () => {
  const d = setup();
  const offers = []; d.on('offer', (o) => offers.push(o));
  const o = order(d);
  assert.equal(o.status, 'PENDING_RESTAURANT');
  assert.equal(o.subtotal, 100);
  assert.equal(offers.length, 0);
  d.shutdown();
});

test('rider is dispatched before the food is ready, not before the restaurant accepts', async () => {
  const d = setup();
  const offers = []; d.on('offer', (o) => offers.push(o));
  const o = order(d);
  assert.ok(d.merchantAccept('shop', o.id, 10)); // ready in 60 ms, dispatch 30 ms before
  const acc = d.orders.get(o.id);
  assert.equal(acc.status, 'SEARCHING');
  assert.equal(acc.prepMin, 10);
  assert.ok(acc.dispatchAt < acc.readyAt);
  await sleep(5);
  assert.equal(offers.length, 0, 'too early: rider would wait at the restaurant');
  await sleep(50);
  assert.equal(offers.length, 1, 'dispatched around readyAt - lead');
  d.shutdown();
});

test('marking food ready early dispatches immediately', () => {
  const d = setup({ timeScale: 1 }); // real minutes: the plan would otherwise wait 5 min
  const offers = []; d.on('offer', (o) => offers.push(o));
  const o = order(d);
  d.merchantAccept('shop', o.id, 10);
  assert.equal(offers.length, 0);
  assert.ok(d.merchantReady('shop', o.id));
  assert.equal(offers.length, 1);
  assert.equal(d.orders.get(o.id).foodReady, true);
  d.shutdown();
});

test('restaurant can reject with a reason', () => {
  const d = setup();
  const o = order(d);
  assert.ok(d.merchantReject('shop', o.id, 'sold_out'));
  assert.equal(d.orders.get(o.id).status, 'CANCELLED');
  assert.equal(d.orders.get(o.id).cancelReason, 'sold_out');
  d.shutdown();
});

test('an unanswered order is cancelled when the accept window runs out', async () => {
  const d = setup({ merchantAcceptTimeoutMs: 100_000 }); // × 0.0001 = 10 ms
  const o = order(d);
  await sleep(40);
  assert.equal(d.orders.get(o.id).status, 'CANCELLED');
  assert.equal(d.orders.get(o.id).cancelReason, 'restaurant_timeout');
  d.shutdown();
});

test('a restaurant cannot act on another restaurant\'s orders, or on food already picked up', () => {
  const d = setup();
  const o = order(d);
  assert.equal(d.merchantAccept('other', o.id, 10), false);
  d.updateMerchant('shop', { autoAccept: true });
  const b = order(d);
  d.flush();
  d.acceptOffer('A', d.orders.get(b.id).jobId);
  d.advanceOrder('A', b.id, 'PICKED_UP');
  assert.equal(d.merchantReject('shop', b.id, 'oops'), false);
  d.shutdown();
});

test('closed restaurants refuse orders; auto-accept skips the wait', () => {
  const d = setup();
  d.updateMerchant('shop', { open: false });
  assert.throws(() => order(d), /closed/);
  d.updateMerchant('shop', { open: true, autoAccept: true, defaultPrepMin: 15 });
  const o = order(d);
  assert.equal(o.status, 'SEARCHING');
  assert.equal(d.orders.get(o.id).prepMin, 15);
  d.shutdown();
});

test('restaurants without the app keep the old behaviour (dispatch at once)', () => {
  const d = new Dispatcher(opts);
  d.updateRiderLocation('A', 13.7512, 100.5405);
  const offers = []; d.on('offer', (o) => offers.push(o));
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, restaurant: 'no-app' });
  assert.equal(o.status, 'OFFERED');
  assert.equal(offers.length, 1);
  d.shutdown();
});

const next = (ws, type) => new Promise((resolve) => {
  const h = (raw) => { const m = JSON.parse(raw); if (m.type === type) { ws.off('message', h); resolve(m.data); } };
  ws.on('message', h);
});

test('end to end: customer orders by menu, kitchen accepts, rider is shown heading to the restaurant', async () => {
  const app = createServer({ batchWindowMs: 0, timeScale: 0.0001 });
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const M = as(app, 'merchant', { restaurantId: 'khaoman-pratunam' }), R = as(app, 'rider', { riderCode: 'R1' }), C = as(app, 'customer');
    const kitchen = wsAs(port, 'role=merchant&id=somtam-silom', M.cookie); // the id in the URL is ignored
    const st = await next(kitchen, 'merchant:state');
    assert.equal(st.restaurant.name, 'ข้าวมันไก่ประตูน้ำ');

    const rider = wsAs(port, 'role=rider&id=SOMEONE-ELSE', R.cookie);
    await next(rider, 'rider:state');
    rider.send(JSON.stringify({ type: 'location', lat: 13.7512, lng: 100.5405 }));
    await sleep(30);

    const newP = next(kitchen, 'order:new');
    const res = await http(base, C.cookie).post('/api/orders', { restaurantId: 'khaoman-pratunam', dropoff: HOME, items: [{ id: 'km1', qty: 2 }, { id: 'km6', qty: 1 }], note: 'ไม่เอาหนัง' });
    assert.equal(res.status, 201);
    const incoming = await newP;
    assert.deepEqual(incoming.items.map((i) => [i.name, i.qty, i.price]), [['ข้าวมันไก่ต้ม', 2, 50], ['น้ำเก๊กฮวย', 1, 20]]);
    assert.equal(incoming.subtotal, 120);
    assert.equal(incoming.note, 'ไม่เอาหนัง');

    const offerP = next(rider, 'offer');
    kitchen.send(JSON.stringify({ type: 'accept', orderId: incoming.id, prepMin: 10 }));
    const offer = await offerP;
    const etaP = next(kitchen, 'rider:eta');
    rider.send(JSON.stringify({ type: 'accept', jobId: offer.job.id }));
    rider.send(JSON.stringify({ type: 'location', lat: 13.7511, lng: 100.5406 }));
    const eta = await etaP;
    assert.equal(eta.riderId, 'R1');
    assert.ok(eta.etaToPickupMin >= 0);

    const readyP = new Promise((resolve) => kitchen.on('message', (raw) => { const m = JSON.parse(raw); if (m.data?.foodReady) resolve(m.data); }));
    kitchen.send(JSON.stringify({ type: 'ready', orderId: incoming.id }));
    assert.equal((await readyP).id, incoming.id);

    const list = await (await fetch(`${base}/api/restaurants`)).json();
    assert.equal(list.find((r) => r.id === 'khaoman-pratunam').usesApp, true);
    assert.equal((await http(base, C.cookie).post('/api/orders', { restaurantId: 'nope', dropoff: { lat: 1, lng: 1 } })).status, 404);
    assert.equal((await http(base, M.cookie).get(`/api/orders/${incoming.id}`)).status, 200, 'the restaurant can read its own order');
    const other = as(app, 'merchant', { restaurantId: 'somtam-silom' });
    assert.equal((await http(base, other.cookie).get(`/api/orders/${incoming.id}`)).status, 404, 'but not another restaurant');
    kitchen.close(); rider.close();
  } finally { await app.close(); }
});
