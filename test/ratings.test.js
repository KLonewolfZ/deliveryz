import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dispatcher } from '../src/dispatcher.js';
import { summarize, RATING_WINDOW_MS } from '../src/ratings.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http as client } from './helpers.js';

const SHOP = { lat: 13.7510, lng: 100.5410 };
const HOME = { lat: 13.7560, lng: 100.5350 };

/** Deliver one order end to end, in real order of events. `lateMin`: kitchen lateness vs its promise. */
function deliver(d, clock, { riderId = 'A', customerId = 'c1', lateMin = 0, managed = true } = {}) {
  if (managed && !d.merchants.has('shop')) { d.registerMerchant('shop'); d.updateMerchant('shop', { autoAccept: true, defaultPrepMin: 10 }); }
  d.updateRiderLocation(riderId, 13.7512, 100.5405);
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, customerId, restaurantId: managed ? 'shop' : undefined, restaurant: managed ? undefined : 'no-app' });
  if (managed) clock.t += 5 * 60_000; // dispatch moment: 5 min before the promised ready time
  d.updateRiderLocation(riderId, 13.7512, 100.5405);
  d.flush();
  assert.ok(d.acceptOffer(riderId, d.orders.get(o.id).jobId), 'rider got the job');
  if (managed) { clock.t += (5 + lateMin) * 60_000; d.merchantReady('shop', o.id); } // rider waits at the shop
  d.advanceOrder(riderId, o.id, 'PICKED_UP');
  d.advanceOrder(riderId, o.id, 'DELIVERED');
  assert.equal(d.orders.get(o.id).status, 'DELIVERED');
  return o.id;
}
const setup = () => { const clock = { t: 1e12 }; const d = new Dispatcher({ batchWindowMs: 0, offerTimeoutMs: 60_000, now: () => clock.t }); return { d, clock }; };

test('only the customer, only after delivery, only once', () => {
  const { d, clock } = setup();
  d.updateRiderLocation('A', 13.7512, 100.5405);
  const early = d.createOrder({ pickup: SHOP, dropoff: HOME, customerId: 'c1' });
  assert.throws(() => d.rateOrder(early.id, 'c1', { rider: { stars: 5 } }), { code: 409 }, 'not delivered yet');
  d.cancelOrder(early.id);
  const id = deliver(d, clock);
  assert.throws(() => d.rateOrder(id, 'intruder', { rider: { stars: 1 } }), { code: 403 });
  assert.throws(() => d.rateOrder(id, 'c1', {}), { code: 400 }, 'must rate something');
  assert.throws(() => d.rateOrder(id, 'c1', { rider: { stars: 6 } }), { code: 400 });
  assert.throws(() => d.rateOrder(id, 'c1', { rider: { stars: 5, tags: ['tasty'] } }), { code: 400 }, 'restaurant tag on rider');
  d.rateOrder(id, 'c1', { rider: { stars: 5, tags: ['fast', 'fast'], comment: `  ${'ดีมาก'.repeat(100)}  ` } });
  const rec = d.ratings.get(id);
  assert.deepEqual(rec.rider.tags, ['fast']);
  assert.equal(rec.rider.comment.length, 300);
  assert.throws(() => d.rateOrder(id, 'c1', { rider: { stars: 1 } }), { code: 409 }, 'already rated');
  assert.equal(d.publicOrder(d.orders.get(id)).rated, true);
  d.shutdown();
});

test('rating window closes after 7 days', () => {
  const { d, clock } = setup();
  const id = deliver(d, clock);
  clock.t += RATING_WINDOW_MS + 1;
  assert.throws(() => d.rateOrder(id, 'c1', { restaurant: { stars: 4 } }), { code: 409 });
  d.shutdown();
});

test('a slow kitchen does not cost the rider: low rider rating is excused', () => {
  const { d, clock } = setup();
  const late = deliver(d, clock, { lateMin: 12 });
  assert.equal(d.publicOrder(d.orders.get(late)).restaurantLateMin, 12);
  d.rateOrder(late, 'c1', { rider: { stars: 1, tags: ['late'] }, restaurant: { stars: 2, tags: ['slow'] } });
  const onTime = deliver(d, clock, { lateMin: 0 });
  d.rateOrder(onTime, 'c1', { rider: { stars: 5 } });
  const s = d.ratings.riderSummary('A');
  assert.equal(s.avg, 5, 'the excused 1-star is not counted');
  assert.equal(s.excused, 1);
  assert.equal(d.ratings.riderFeedback('A').find((f) => f.stars === 1).excused, true, 'still visible to the rider, marked excused');
  assert.equal(d.ratings.restaurantSummary('shop').avg, 2, 'the restaurant carries it');
  d.shutdown();
});

test('high rider ratings are never excused, and orders without a promise are never excused', () => {
  const { d, clock } = setup();
  const late = deliver(d, clock, { lateMin: 20 });
  d.rateOrder(late, 'c1', { rider: { stars: 4 } });
  assert.equal(d.ratings.get(late).rider.excused, false);
  const noApp = deliver(d, clock, { managed: false });
  d.rateOrder(noApp, 'c1', { rider: { stars: 1 } });
  assert.equal(d.ratings.get(noApp).rider.excused, false);
  d.shutdown();
});

test('summary: average, histogram, tags, "new" flag and Bayesian score', () => {
  const e = (stars, tags = []) => ({ stars, tags });
  const few = summarize([e(5, ['fast'])], 'rider');
  assert.equal(few.isNew, true);
  assert.ok(few.score < 5 && few.score > 4.5, 'one 5-star review is pulled toward the prior');
  const many = summarize([...Array(40)].map((_, i) => e(i % 10 === 0 ? 3 : 5, i % 2 ? ['fast'] : ['polite'])), 'rider');
  assert.equal(many.isNew, false);
  assert.equal(many.avg, 4.8);
  assert.deepEqual(many.histogram, [0, 0, 4, 0, 36]);
  assert.deepEqual(many.topTags.map((t) => t.id).sort(), ['fast', 'polite']);
  assert.ok(many.score > few.score);
  const big = summarize([...Array(150)].map((_, i) => e(i < 100 ? 5 : 1)), 'rider');
  assert.equal(big.avg, 5, 'only the most recent 100 count');
  assert.equal(big.count, 150);
});

test('better-rated rider wins a tie in dispatch', () => {
  const { d, clock } = setup();
  for (const [rider, stars] of [['good', 5], ['poor', 2]]) {
    for (let i = 0; i < 6; i++) { const id = deliver(d, clock, { riderId: rider }); d.rateOrder(id, 'c1', { rider: { stars } }); }
    d.setRiderOffline(rider);
  }
  d.updateRiderLocation('good', 13.7512, 100.5405);
  d.updateRiderLocation('poor', 13.7512, 100.5405); // same spot
  const [first] = d.rankCandidates({ pickup: SHOP, declinedBy: new Set() });
  assert.equal(first.riderId, 'good');
  d.shutdown();
});

const next = (ws, type) => new Promise((resolve) => {
  const h = (raw) => { const m = JSON.parse(raw); if (m.type === type) { ws.off('message', h); resolve(m.data); } };
  ws.on('message', h);
});

test('over HTTP: customer rates, rider and kitchen are told, public reviews hide the customer', async () => {
  const app = createServer({ batchWindowMs: 0, timeScale: 0.0001 });
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  const M = as(app, 'merchant', { restaurantId: 'somtam-silom' }), R = as(app, 'rider', { riderCode: 'R9' });
  const me = as(app, 'customer'), other = as(app, 'customer');
  const post = (p, body) => client(base, me.cookie).post(p, body);
  try {
    const kitchen = wsAs(port, 'role=merchant', M.cookie);
    await next(kitchen, 'merchant:state');
    kitchen.send(JSON.stringify({ type: 'settings', autoAccept: true }));
    await next(kitchen, 'merchant:update');
    const rider = wsAs(port, 'role=rider', R.cookie);
    await next(rider, 'rider:state');
    rider.send(JSON.stringify({ type: 'location', lat: 13.7282, lng: 100.5312 }));
    await new Promise((r) => setTimeout(r, 30));
    const offerP = next(rider, 'offer');
    const order = await (await post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }] })).json();
    const offer = await offerP;
    rider.send(JSON.stringify({ type: 'accept', jobId: offer.job.id }));
    await new Promise((r) => setTimeout(r, 30));
    rider.send(JSON.stringify({ type: 'status', orderId: order.id, status: 'PICKED_UP' }));
    rider.send(JSON.stringify({ type: 'status', orderId: order.id, status: 'DELIVERED' }));
    await new Promise((r) => setTimeout(r, 50));

    const riderNote = next(rider, 'rating:new');
    const kitchenNote = next(kitchen, 'rating:new');
    assert.equal((await client(base, other.cookie).post(`/api/orders/${order.id}/rating`, { rider: { stars: 1 } })).status, 404, 'only the customer who ordered');
    const res = await post(`/api/orders/${order.id}/rating`, {
      rider: { stars: 5, tags: ['fast', 'polite'], comment: 'ขอบคุณครับ' }, restaurant: { stars: 4, tags: ['tasty'], comment: 'อร่อย เผ็ดไปนิด' } });
    assert.equal(res.status, 201);
    assert.equal((await riderNote).stars, 5);
    assert.equal((await kitchenNote).summary.avg, 4);
    assert.equal((await post(`/api/orders/${order.id}/rating`, { rider: { stars: 1 } })).status, 409);

    const pub = await (await fetch(`${base}/api/restaurants/somtam-silom/reviews`)).json();
    assert.deepEqual(pub.reviews[0], { stars: 4, tags: ['อร่อย'], comment: 'อร่อย เผ็ดไปนิด', at: pub.reviews[0].at });
    assert.ok(!JSON.stringify(pub).includes('me"'), 'no customer id in public reviews');
    const list = await (await fetch(`${base}/api/restaurants`)).json();
    assert.equal(list.find((r) => r.id === 'somtam-silom').rating.count, 1);
    assert.equal((await client(base, other.cookie).get(`/api/orders/${order.id}/rating`)).status, 404);
    const mine = await (await client(base, me.cookie).get(`/api/orders/${order.id}/rating`)).json();
    assert.equal((await client(base, R.cookie).get('/api/riders/me/ratings')).status, 200);
    assert.equal((await client(base, R.cookie).get('/api/riders/SIM01/ratings')).status, 404, 'riders only see their own feedback');
    assert.equal(mine.rating.rider.stars, 5);
    const tags = await (await fetch(`${base}/api/rating-tags`)).json();
    assert.equal(tags.rider.fast.label, 'ส่งเร็ว');
    kitchen.close(); rider.close();
  } finally { await app.close(); }
});
