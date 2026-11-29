// Surge pricing for delivery fees (Thai baht).
//
//   fee = max(minFee, baseFee + perKm * roadKm) × time × weather × demand   (capped)
//
//   time     NORMAL 1.0 | RUSH 1.3 (11:00–13:30, 17:00–20:00) | NIGHT 1.4 (22:00–05:00), Bangkok time
//   weather  NONE 1.0 | LIGHT_RAIN 1.15 | HEAVY_RAIN 1.3
//   demand   waiting orders ÷ free riders near the restaurant: <1 → 1.0 … ≥3 → 1.8
//
// Riders get most of the surge (that is the point: it pulls riders onto the road),
// and quotes are locked for a few minutes so the customer pays what they saw.

import { randomUUID } from 'node:crypto';
import { haversineKm, ROAD_FACTOR } from './geo.js';

export const PRICING_DEFAULTS = {
  baseFee: 15, // ฿ flag fall
  perKm: 7, // ฿ per road km
  minFee: 20, // ฿
  maxMultiplier: 2.5, // never charge more than 2.5× the normal fee
  utcOffsetMin: 7 * 60, // Asia/Bangkok, no daylight saving
  riderBaseShare: 0.7, // rider gets 70% of the normal fee ...
  riderSurgeShare: 0.8, // ... plus 80% of everything surge adds
  quoteTtlMs: 5 * 60_000, // a quote is honoured for 5 minutes
  demandRadiusKm: 3,
  periods: [
    // Checked in order; the first match wins. Minutes after local midnight, end exclusive.
    { id: 'NIGHT', label: 'กลางคืน', multiplier: 1.4, ranges: [[22 * 60, 24 * 60], [0, 5 * 60]] },
    { id: 'RUSH', label: 'ชั่วโมงเร่งด่วน', multiplier: 1.3, ranges: [[11 * 60, 13 * 60 + 30], [17 * 60, 20 * 60]] },
  ],
  normalPeriod: { id: 'NORMAL', label: 'เวลาปกติ', multiplier: 1.0 },
  weather: {
    NONE: { label: 'ไม่มีฝน', multiplier: 1.0 },
    LIGHT_RAIN: { label: 'ฝนตกเล็กน้อย', multiplier: 1.15 },
    HEAVY_RAIN: { label: 'ฝนตกหนัก', multiplier: 1.3 },
  },
  // Orders waiting per free rider -> multiplier. First tier whose minRatio is reached wins.
  demandTiers: [
    { minRatio: 3, multiplier: 1.8, label: 'ดีมานด์สูงมาก' },
    { minRatio: 2, multiplier: 1.5, label: 'ดีมานด์สูง' },
    { minRatio: 1.5, multiplier: 1.25, label: 'ไรเดอร์เริ่มไม่พอ' },
    { minRatio: 1, multiplier: 1.1, label: 'ไรเดอร์พอดี' },
    { minRatio: 0, multiplier: 1.0, label: 'ไรเดอร์เพียงพอ' },
  ],
};

const round2 = (x) => Math.round(x * 100) / 100;

export class Pricing {
  constructor(options = {}) {
    this.opts = { ...PRICING_DEFAULTS, ...options };
    this.now = options.now ?? Date.now;
    this.weather = 'NONE';
    this.periodOverride = null; // 'NORMAL' | 'RUSH' | 'NIGHT' for demos; null = use the clock
    this.quotes = new Map();
  }

  setWeather(weather) {
    if (!this.opts.weather[weather]) throw new Error(`unknown weather ${weather}`);
    this.weather = weather;
  }

  setPeriodOverride(id) {
    const valid = id === null || id === this.opts.normalPeriod.id || this.opts.periods.some((p) => p.id === id);
    if (!valid) throw new Error(`unknown period ${id}`);
    this.periodOverride = id;
  }

  /** Local minutes after midnight for a timestamp. */
  localMinutes(at = this.now()) {
    const d = new Date(at);
    return (((d.getUTCHours() * 60 + d.getUTCMinutes() + this.opts.utcOffsetMin) % 1440) + 1440) % 1440;
  }

  periodAt(at = this.now()) {
    const all = [...this.opts.periods, this.opts.normalPeriod];
    if (this.periodOverride) return { ...all.find((p) => p.id === this.periodOverride), overridden: true };
    const m = this.localMinutes(at);
    const hit = this.opts.periods.find((p) => p.ranges.some(([s, e]) => m >= s && m < e));
    const { id, label, multiplier } = hit ?? this.opts.normalPeriod;
    return { id, label, multiplier, overridden: false };
  }

  demandFactor(waitingOrders, freeRiders) {
    // Zero free riders counts as half a rider so the ratio stays finite but high.
    const ratio = waitingOrders / Math.max(freeRiders, 0.5);
    const tier = this.opts.demandTiers.find((t) => ratio >= t.minRatio);
    return { ratio: round2(ratio), multiplier: tier.multiplier, label: tier.label, waitingOrders, freeRiders };
  }

  /**
   * Price one delivery. `demand` = { waitingOrders, freeRiders } around the restaurant,
   * where waitingOrders already includes the order being priced.
   */
  quote({ pickup, dropoff, demand = { waitingOrders: 0, freeRiders: 1 }, at = this.now() }) {
    const o = this.opts;
    const roadKm = round2(haversineKm(pickup, dropoff) * ROAD_FACTOR);
    const normalFee = Math.max(o.minFee, o.baseFee + o.perKm * roadKm);

    const time = this.periodAt(at);
    const weather = { id: this.weather, ...o.weather[this.weather] };
    const dem = this.demandFactor(demand.waitingOrders, demand.freeRiders);
    const raw = time.multiplier * weather.multiplier * dem.multiplier;
    const multiplier = Math.min(raw, o.maxMultiplier);

    const fee = Math.ceil(normalFee * multiplier); // whole baht, rounded up
    const surgeAmount = fee - normalFee;
    const riderPay = Math.round(normalFee * o.riderBaseShare + surgeAmount * o.riderSurgeShare);

    const q = {
      id: randomUUID().slice(0, 8), fee, currency: 'THB', roadKm,
      normalFee: round2(normalFee), surgeAmount: round2(surgeAmount),
      multiplier: round2(multiplier), uncappedMultiplier: round2(raw), capped: raw > o.maxMultiplier,
      factors: { time, weather, demand: dem },
      riderPay, platformTake: fee - riderPay,
      pickup, dropoff, createdAt: at, expiresAt: at + o.quoteTtlMs,
    };
    for (const [id, old] of this.quotes) if (at > old.expiresAt) this.quotes.delete(id);
    this.quotes.set(q.id, q);
    return q;
  }

  /** Like redeem() but leaves the quote usable: for showing a price breakdown before ordering. */
  peek(quoteId, pickup, dropoff, at = this.now()) {
    const q = this.quotes.get(quoteId);
    if (!q || at > q.expiresAt) return null;
    return haversineKm(q.pickup, pickup) < 0.05 && haversineKm(q.dropoff, dropoff) < 0.05 ? q : null;
  }

  /** A previously issued quote if it is still valid for this trip; otherwise null. */
  redeem(quoteId, pickup, dropoff, at = this.now()) {
    const q = this.quotes.get(quoteId);
    if (!q || at > q.expiresAt) return null;
    const same = (a, b) => haversineKm(a, b) < 0.05; // within 50 m
    if (!same(q.pickup, pickup) || !same(q.dropoff, dropoff)) return null;
    this.quotes.delete(quoteId); // single use
    return q;
  }

  /** Current conditions for dashboards. */
  status(at = this.now()) {
    return { period: this.periodAt(at), weather: { id: this.weather, ...this.opts.weather[this.weather] },
             localTime: `${String(Math.floor(this.localMinutes(at) / 60)).padStart(2, '0')}:${String(this.localMinutes(at) % 60).padStart(2, '0')}` };
  }
}
