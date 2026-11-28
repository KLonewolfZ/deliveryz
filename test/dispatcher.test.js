import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Dispatcher } from '../src/dispatcher.js';

const SIAM = { lat: 13.7466, lng: 100.5347 };
const HOME = { lat: 13.7300, lng: 100.5400 };
// batchWindowMs: 0 -> every order is planned (as a job of one) the moment it arrives.
const fast = { offerTimeoutMs: 40, retryDelayMs: 20, maxSearchMs: 150, batchWindowMs: 0 };

function setup(opts = {}) {
  const d = new Dispatcher({ ...fast, ...opts });
  d.updateRiderLocation('near', 13.7470, 100.5350); // ~50 m from pickup
  d.updateRiderLocation('far', 13.7600, 100.5347); // ~1.5 km
  return d;
}
const jobOf = (d, orderId) => d.orders.get(orderId).jobId;

test('offers the order to the nearest available rider first', () => {
  const d = setup();
  const offers = [];
  d.on('offer', (o) => offers.push(o.riderId));
  const order = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.deepEqual(offers, ['near']);
  assert.equal(d.orders.get(order.id).status, 'OFFERED');
  assert.equal(d.riders.get('near').status, 'OFFERED');
  d.shutdown();
});

test('full happy path: accept -> picked up -> delivered frees the rider', () => {
  const d = setup();
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.ok(d.acceptOffer('near', jobOf(d, id)));
  assert.equal(d.orders.get(id).status, 'ASSIGNED');
  assert.equal(d.riders.get('near').status, 'BUSY');
  assert.equal(d.advanceOrder('near', id, 'DELIVERED'), false, 'cannot skip PICKED_UP');
  assert.ok(d.advanceOrder('near', id, 'PICKED_UP'));
  assert.ok(d.advanceOrder('near', id, 'DELIVERED'));
  assert.equal(d.riders.get('near').status, 'AVAILABLE');
  d.shutdown();
});

test('a decline moves the offer to the next rider and is never re-offered', () => {
  const d = setup();
  const offers = [];
  d.on('offer', (o) => offers.push(o.riderId));
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.ok(d.declineOffer('near', jobOf(d, id)));
  assert.deepEqual(offers, ['near', 'far']);
  assert.equal(d.riders.get('near').status, 'AVAILABLE');
  assert.ok(d.orders.get(id).declinedBy.has('near'));
  d.shutdown();
});

test('only the offered rider can accept, and only once', () => {
  const d = setup();
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  const job = jobOf(d, id);
  assert.equal(d.acceptOffer('far', job), false);
  assert.ok(d.acceptOffer('near', job));
  assert.equal(d.acceptOffer('near', job), false);
  d.shutdown();
});

test('an unanswered offer times out and goes to the next rider', async () => {
  const d = setup();
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  const [closed] = await once(d, 'offer:closed');
  assert.equal(closed.reason, 'timeout');
  assert.equal(d.orders.get(id).offer.riderId, 'far');
  d.shutdown();
});

test('a busy rider is not offered a second order', () => {
  const d = setup();
  const a = d.createOrder({ pickup: SIAM, dropoff: HOME });
  d.acceptOffer('near', jobOf(d, a.id));
  const b = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.equal(d.orders.get(b.id).offer.riderId, 'far');
  d.shutdown();
});

test('marks NO_RIDER when nobody is in range before maxSearchMs', async () => {
  const d = new Dispatcher(fast);
  d.updateRiderLocation('chiangmai', 18.79, 98.98);
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  while (d.orders.get(id).status !== 'NO_RIDER') await once(d, 'order:update');
  d.shutdown();
});

test('riders with stale GPS are skipped', () => {
  let t = 0;
  const d = new Dispatcher({ ...fast, now: () => t });
  d.updateRiderLocation('stale', 13.7470, 100.5350);
  t = 60_000;
  d.updateRiderLocation('fresh', 13.7600, 100.5347);
  assert.deepEqual(d.rankCandidates({ pickup: SIAM, declinedBy: new Set() }).map((c) => c.riderId), ['fresh']);
  d.shutdown();
});

test('GPS pings from the assigned rider produce tracking events with ETA', () => {
  const d = setup();
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  d.acceptOffer('near', jobOf(d, id));
  const events = [];
  d.on('tracking', (e) => events.push(e));
  d.updateRiderLocation('near', 13.7468, 100.5348);
  d.updateRiderLocation('far', 13.7601, 100.5347); // idle rider: no tracking event
  assert.equal(events.length, 1);
  assert.equal(events[0].orderId, id);
  assert.equal(events[0].phase, 'ASSIGNED');
  assert.ok(events[0].etaMin > 0);
  d.shutdown();
});

test('cancelling an offered order releases the rider', () => {
  const d = setup();
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.ok(d.cancelOrder(id));
  assert.equal(d.orders.get(id).status, 'CANCELLED');
  assert.equal(d.riders.get('near').status, 'AVAILABLE');
  d.shutdown();
});

test('a rider who comes online gets an already-waiting order at once, not after the retry delay', async () => {
  const d = new Dispatcher({ batchWindowMs: 0, retryDelayMs: 60_000, offerTimeoutMs: 60_000 });
  const { id } = d.createOrder({ pickup: SIAM, dropoff: HOME });
  assert.equal(d.orders.get(id).status, 'SEARCHING', 'nobody online yet');
  d.updateRiderLocation('late', 13.7470, 100.5350);
  await Promise.resolve(); // one microtask, far less than the 60 s retry
  assert.equal(d.orders.get(id).offer?.riderId, 'late');
  d.shutdown();
});
