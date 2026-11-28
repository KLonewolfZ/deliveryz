import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBatches, bestRoute, bearingDeg } from '../src/batching.js';
import { Dispatcher } from '../src/dispatcher.js';

const SHOP = { lat: 13.7466, lng: 100.5347 }; // one restaurant
// Drop-offs ~1-3 km away in four directions.
const N1 = { lat: 13.7560, lng: 100.5350 }, N2 = { lat: 13.7650, lng: 100.5355 }, N3 = { lat: 13.7600, lng: 100.5330 };
const S1 = { lat: 13.7370, lng: 100.5345 }, S2 = { lat: 13.7290, lng: 100.5350 };
const E1 = { lat: 13.7466, lng: 100.5500 };
const W1 = { lat: 13.7466, lng: 100.5200 };
let seq = 0;
const order = (dropoff) => ({ id: `o${++seq}`, dropoff, createdAt: seq });

test('bearing: north is ~0, east is ~90', () => {
  assert.ok(bearingDeg(SHOP, N2) < 5 || bearingDeg(SHOP, N2) > 355);
  assert.ok(Math.abs(bearingDeg(SHOP, E1) - 90) < 2);
});

test('orders in the same direction share a rider; opposite directions are split', () => {
  const groups = planBatches(SHOP, [order(N1), order(S1), order(N2), order(S2)]);
  assert.equal(groups.length, 2);
  for (const g of groups) {
    const lats = g.orders.map((o) => o.dropoff.lat);
    assert.ok(lats.every((l) => l > SHOP.lat) || lats.every((l) => l < SHOP.lat), 'a group mixes north and south');
  }
});

test('nearest drop-off is visited first inside a batch', () => {
  const far = order(N2), near = order(N1);
  const r = bestRoute(SHOP, [far, near]);
  assert.deepEqual(r.orders.map((o) => o.id), [near.id, far.id]);
  assert.ok(r.arrivals[far.id] > r.arrivals[near.id]);
});

test('respects bag capacity', () => {
  const groups = planBatches(SHOP, [order(N1), order(N2), order(N3), order(N1), order(N2)], { maxOrdersPerJob: 2 });
  assert.ok(groups.every((g) => g.orders.length <= 2));
  assert.equal(groups.flatMap((g) => g.orders).length, 5, 'every order planned exactly once');
});

test('no batch when the detour would delay a customer too much', () => {
  const groups = planBatches(SHOP, [order(N1), order(N2)], { maxDetourMin: 0.5 });
  assert.equal(groups.length, 2);
});

test('lunch rush: 7 orders at one restaurant are spread across several riders', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  for (const [id, lat, lng] of [['A', 13.7470, 100.5350], ['B', 13.7480, 100.5340], ['C', 13.7455, 100.5360], ['D', 13.7500, 100.5300]]) {
    d.updateRiderLocation(id, lat, lng);
  }
  const offers = [];
  d.on('offer', (o) => offers.push(o));
  for (const drop of [N1, N2, S1, S2, E1, W1, N3]) d.createOrder({ pickup: SHOP, dropoff: drop, restaurant: 'ร้านดัง' });
  assert.equal(offers.length, 0, 'orders wait for the batch window');

  const jobs = d.flush();
  assert.equal(jobs.length, 4, 'north x3, south x2, east, west');
  assert.equal(new Set(offers.map((o) => o.riderId)).size, 4, 'each job went to a different rider');
  assert.deepEqual(offers.map((o) => o.job.orders.length).sort(), [1, 1, 2, 3]);
  assert.equal(offers.flatMap((o) => o.job.orderIds).length, 7);
  d.shutdown();
});

test('jobs beyond available riders wait and are replanned when a rider frees up', async () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, retryDelayMs: 20, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const s = d.createOrder({ pickup: SHOP, dropoff: S1, restaurant: 'x' });
  const n = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'x' });
  d.flush();
  const offered = [s, n].filter((o) => d.orders.get(o.id).status === 'OFFERED');
  assert.equal(offered.length, 1, 'only one rider, so only one job is offered');
  const waiting = [s, n].find((o) => d.orders.get(o.id).status === 'SEARCHING');
  d.updateRiderLocation('B', 13.7480, 100.5340); // a rider comes online
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(d.orders.get(waiting.id).status, 'OFFERED');
  assert.equal(d.orders.get(waiting.id).offer.riderId, 'B');
  d.shutdown();
});

test('batched delivery: per-customer ETA and stops-before, rider freed after last drop', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const a = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'x' });
  const b = d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'x' });
  const [job] = d.flush();
  assert.deepEqual(job.orderIds, [a.id, b.id]);
  assert.ok(d.acceptOffer('A', job.id));

  const track = new Map();
  d.on('tracking', (t) => track.set(t.orderId, t));
  d.updateRiderLocation('A', 13.7468, 100.5348);
  assert.equal(track.get(a.id).stopsBefore, 0);
  assert.equal(track.get(b.id).stopsBefore, 1);
  assert.ok(track.get(b.id).etaMin > track.get(a.id).etaMin);

  for (const o of [a, b]) assert.ok(d.advanceOrder('A', o.id, 'PICKED_UP'));
  assert.ok(d.advanceOrder('A', a.id, 'DELIVERED'));
  assert.equal(d.riders.get('A').status, 'BUSY', 'still has one drop left');
  d.updateRiderLocation('A', N1.lat, N1.lng);
  assert.equal(track.get(b.id).stopsBefore, 0, 'now next in line');
  assert.ok(d.advanceOrder('A', b.id, 'DELIVERED'));
  assert.equal(d.riders.get('A').status, 'AVAILABLE');
  assert.equal(d.jobs.get(job.id).status, 'DONE');
  d.shutdown();
});

test('a declined batch goes whole to the next rider', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  d.updateRiderLocation('B', 13.7600, 100.5347);
  d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'x' });
  d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'x' });
  const [job] = d.flush();
  const offers = [];
  d.on('offer', (o) => offers.push(o));
  assert.ok(d.declineOffer('A', job.id));
  assert.equal(offers[0].riderId, 'B');
  assert.equal(offers[0].job.orderIds.length, 2);
  d.shutdown();
});

test('cancelling one order of an active batch keeps the rider on the rest', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const a = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'x' });
  const b = d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'x' });
  const [job] = d.flush();
  d.acceptOffer('A', job.id);
  assert.ok(d.cancelOrder(a.id));
  assert.equal(d.riders.get('A').status, 'BUSY');
  d.advanceOrder('A', b.id, 'PICKED_UP');
  d.advanceOrder('A', b.id, 'DELIVERED');
  assert.equal(d.riders.get('A').status, 'AVAILABLE');
  d.shutdown();
});

test('a rider who declined one order still gets new orders from the same restaurant', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('only', 13.7470, 100.5350); // the only rider nearby
  const a = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'busy' });
  const [jobA] = d.flush();
  d.declineOffer('only', jobA.id); // "no" to order A
  const b = d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'busy' }); // same restaurant, same direction
  const offers = [];
  d.on('offer', (o) => offers.push(o));
  d.flush();
  assert.equal(offers.length, 1, 'B is offered');
  assert.deepEqual(offers[0].job.orderIds, [b.id], 'B alone, not batched with the declined A');
  assert.equal(offers[0].riderId, 'only');
  assert.equal(d.orders.get(a.id).status, 'SEARCHING', 'A still waits for someone else');
  d.shutdown();
});
