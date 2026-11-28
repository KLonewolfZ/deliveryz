import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pricing } from '../src/pricing.js';
import { Dispatcher } from '../src/dispatcher.js';

// Bangkok is UTC+7: build a timestamp for a Bangkok wall-clock time.
const bkk = (h, m = 0) => Date.UTC(2026, 10, 24, h - 7, m);
const SHOP = { lat: 13.7466, lng: 100.5347 };
const HOME = { lat: 13.7300, lng: 100.5400 }; // ~1.9 km straight, ~2.6 km road
const calm = { waitingOrders: 1, freeRiders: 5 };

test('time periods follow Bangkok wall clock, including night across midnight', () => {
  const p = new Pricing();
  const cases = [[9, 0, 'NORMAL'], [10, 59, 'NORMAL'], [11, 0, 'RUSH'], [13, 29, 'RUSH'], [13, 30, 'NORMAL'],
    [17, 0, 'RUSH'], [19, 59, 'RUSH'], [20, 0, 'NORMAL'], [22, 0, 'NIGHT'], [23, 59, 'NIGHT'], [0, 0, 'NIGHT'],
    [4, 59, 'NIGHT'], [5, 0, 'NORMAL']];
  for (const [h, m, want] of cases) assert.equal(p.periodAt(bkk(h, m)).id, want, `${h}:${m}`);
});

test('normal conditions: no surge, rider gets 70%', () => {
  const p = new Pricing();
  const q = p.quote({ pickup: SHOP, dropoff: HOME, demand: calm, at: bkk(9) });
  assert.equal(q.multiplier, 1);
  assert.equal(q.fee, Math.ceil(q.normalFee));
  assert.ok(q.fee >= 20 && q.fee < 40, `fee ${q.fee}`);
  assert.equal(q.riderPay, Math.round(q.normalFee * 0.7 + q.surgeAmount * 0.8));
});

test('each condition raises the fee: rush, night, light rain, heavy rain', () => {
  const p = new Pricing();
  const fee = (at) => p.quote({ pickup: SHOP, dropoff: HOME, demand: calm, at }).fee;
  const normal = fee(bkk(9));
  const rush = fee(bkk(12));
  const night = fee(bkk(23));
  p.setWeather('LIGHT_RAIN'); const light = fee(bkk(9));
  p.setWeather('HEAVY_RAIN'); const heavy = fee(bkk(9));
  const all = JSON.stringify({ normal, light, rush, heavy, night });
  // 1.0 < 1.15 < 1.3 = 1.3 < 1.4
  assert.ok(normal < light && light < rush && rush < night, all);
  assert.ok(light < heavy && heavy === rush, all);
});

test('multipliers stack and are capped at 2.5x', () => {
  const p = new Pricing();
  p.setWeather('HEAVY_RAIN');
  const q = p.quote({ pickup: SHOP, dropoff: HOME, demand: { waitingOrders: 12, freeRiders: 1 }, at: bkk(23) });
  assert.equal(q.uncappedMultiplier, 3.28); // 1.4 × 1.3 × 1.8
  assert.equal(q.multiplier, 2.5);
  assert.ok(q.capped);
  assert.equal(q.fee, Math.ceil(q.normalFee * 2.5));
});

test('demand tiers by waiting orders per free rider', () => {
  const p = new Pricing();
  assert.equal(p.demandFactor(1, 4).multiplier, 1.0);
  assert.equal(p.demandFactor(4, 4).multiplier, 1.1);
  assert.equal(p.demandFactor(6, 4).multiplier, 1.25);
  assert.equal(p.demandFactor(8, 4).multiplier, 1.5);
  assert.equal(p.demandFactor(12, 4).multiplier, 1.8);
  assert.equal(p.demandFactor(1, 0).multiplier, 1.5, 'no free riders at all is high demand');
});

test('riders get most of the surge', () => {
  const p = new Pricing();
  const a = p.quote({ pickup: SHOP, dropoff: HOME, demand: calm, at: bkk(9) });
  const b = p.quote({ pickup: SHOP, dropoff: HOME, demand: calm, at: bkk(23) });
  assert.ok(b.riderPay - a.riderPay >= 0.75 * (b.fee - a.fee));
});

test('a quote is honoured once, only for the same trip, only before it expires', () => {
  let t = bkk(9);
  const p = new Pricing({ now: () => t });
  const q = p.quote({ pickup: SHOP, dropoff: HOME, demand: calm });
  assert.equal(p.redeem(q.id, SHOP, { lat: 13.70, lng: 100.50 }), null, 'different address');
  assert.equal(p.redeem(q.id, SHOP, HOME).fee, q.fee);
  assert.equal(p.redeem(q.id, SHOP, HOME), null, 'single use');
  const q2 = p.quote({ pickup: SHOP, dropoff: HOME, demand: calm });
  t += 6 * 60_000;
  assert.equal(p.redeem(q2.id, SHOP, HOME), null, 'expired');
});

test('dispatcher: orders lock the quoted fee even if it starts raining afterwards', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, now: () => bkk(9) });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const q = d.quote({ pickup: SHOP, dropoff: HOME });
  d.pricing.setWeather('HEAVY_RAIN');
  const locked = d.createOrder({ pickup: SHOP, dropoff: HOME, quoteId: q.id });
  const fresh = d.createOrder({ pickup: SHOP, dropoff: HOME });
  assert.equal(locked.price.fee, q.fee);
  assert.ok(locked.price.locked);
  assert.ok(fresh.price.fee > q.fee);
  d.shutdown();
});

test('dispatcher: demand surge rises as orders pile up around one restaurant', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, now: () => bkk(9) });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  d.updateRiderLocation('B', 13.7480, 100.5340);
  const fees = [];
  for (let i = 0; i < 7; i++) fees.push(d.createOrder({ pickup: SHOP, dropoff: HOME, restaurant: 'x' }).price);
  assert.equal(fees[0].factors.demand, 1.0); // 1 order / 2 riders
  assert.equal(fees[6].factors.demand, 1.8); // 7 orders / 2 riders
  assert.ok(fees[6].fee > fees[0].fee);
  d.shutdown();
});
