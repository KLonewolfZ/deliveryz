// Dispatch engine with per-restaurant batching.
//
// Orders arriving at the same restaurant within `batchWindowMs` are planned together
// (src/batching.js): orders going the same way become one JOB for one rider, the rest
// become separate jobs, so a busy restaurant is spread across several riders at once.
// A single order is simply a job of one.
//
// Order lifecycle:  [AWAITING_PAYMENT ->] [PENDING_RESTAURANT ->] SEARCHING -> OFFERED -> ASSIGNED -> PICKED_UP -> DELIVERED
//                   PENDING_RESTAURANT exists only for restaurants using the restaurant app with
//                   auto-accept off; they accept with a prep time, and the rider is dispatched so
//                   they arrive about when the food is ready (readyAt - dispatchLeadMin).
//                   SEARCHING -> NO_RIDER (nobody accepted within maxSearchMs)
//                   any non-final -> CANCELLED
// Job lifecycle:    SEARCHING -> OFFERED -> ACTIVE -> DONE   (or DISSOLVED, then replanned)
// Rider states:     AVAILABLE -> OFFERED -> BUSY -> AVAILABLE, or OFFLINE.

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { GeoIndex, etaMinutes, haversineKm } from './geo.js';
import { BATCH_DEFAULTS, planBatches, routeArrivals } from './batching.js';
import { Pricing } from './pricing.js';
import { Ratings } from './ratings.js';
import { Payments } from './payments.js';

const FINAL = new Set(['DELIVERED', 'NO_RIDER', 'CANCELLED']);
const NEXT_STATUS = { ASSIGNED: 'PICKED_UP', PICKED_UP: 'DELIVERED' };
const round1 = (x) => Math.round(x * 10) / 10;
const shortId = () => randomUUID().slice(0, 8);

export const DEFAULTS = {
  offerTimeoutMs: 10_000, // how long a rider has to accept
  searchRadiiKm: [2, 4, 7], // widen the search ring step by step
  retryDelayMs: 5_000, // wait before replanning when nobody is free
  maxSearchMs: 3 * 60_000, // give up and mark NO_RIDER after this
  staleLocationMs: 30_000, // ignore riders whose GPS is older than this
  batchWindowMs: 3_000, // collect orders per restaurant this long before planning
  merchantAcceptTimeoutMs: 3 * 60_000, // restaurant must accept within this, else auto-cancel
  dispatchLeadMin: 5, // start looking for a rider this many minutes before the food is ready
  defaultPrepMin: 10,
  timeScale: 1, // multiplies prep/lead/accept durations; 0.1 makes a 10-minute prep take 1 minute (demos)
  ...BATCH_DEFAULTS,
};

/** What the customer pays: food + delivery fee - discounts (never below zero). */
export const orderTotal = (o) => Math.max(0, Math.round((o.subtotal + (o.price?.fee ?? 0) - (o.discount?.total ?? 0)) * 100) / 100);

export class Dispatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.opts = { ...DEFAULTS, ...options };
    this.now = options.now ?? Date.now;
    this.geo = new GeoIndex();
    this.riders = new Map();
    this.orders = new Map();
    this.jobs = new Map();
    this.timers = new Map(); // key -> timeout handle ("plan:<restaurant>" or "job:<id>")
    this.planDue = new Map(); // restaurantKey -> when its plan timer fires
    this.merchants = new Map(); // restaurantKey -> settings, once a restaurant app has connected
    this.pricing = options.pricing ?? new Pricing({ now: this.now });
    this.ratings = options.ratings ?? new Ratings({ now: this.now });
    this.payments = options.payments ?? new Payments({ now: this.now });
  }

  // ---------- restart ----------

  /**
   * Rebuild memory from the database after a restart and resume unfinished work:
   * - AWAITING_PAYMENT / PENDING_RESTAURANT: timers re-armed with the time that was left
   *   (already overdue -> expires/cancels right away, exactly as if the server had stayed up);
   * - SEARCHING / OFFERED: offers in flight are void; the order goes back to SEARCHING and is replanned;
   * - ASSIGNED / PICKED_UP: the job stays with its rider (BUSY until delivered; the rider app
   *   gets it back on reconnect).
   * Nothing is emitted, so restoring never re-writes the database.
   */
  restore({ orders = [], jobs = [], payments = [], topups = [], ratings = [], merchants = [], riders = [], settings = {} } = {}) {
    const now = this.now();
    for (const m of merchants) this.merchants.set(m.key, m);
    for (const r of riders) {
      const rec = this.#rider(r.id);
      Object.assign(rec, { earnings: r.earnings ?? 0, completed: r.completed ?? [], offers: r.offers ?? 0, accepts: r.accepts ?? 0 });
    }
    for (const r of ratings) this.ratings.byOrder.set(r.orderId, r);
    for (const p of [...payments, ...topups]) this.payments.restore(p);
    for (const j of jobs) { j.declinedBy = new Set(j.declinedBy ?? []); j.offer = null; this.jobs.set(j.id, j); }
    for (const o of orders) { o.declinedBy = new Set(o.declinedBy ?? []); o.offer = null; this.orders.set(o.id, o); }
    if (settings.pricing) {
      try { this.pricing.setWeather(settings.pricing.weather ?? 'NONE'); this.pricing.setPeriodOverride(settings.pricing.periodOverride ?? null); } catch {}
    }

    const replan = new Map(); // restaurantKey -> earliest dispatch time
    for (const o of this.orders.values()) {
      if (o.status === 'AWAITING_PAYMENT') {
        const p = this.payments.forOrder(o.id);
        this.#setTimer(`pay:${o.id}`, Math.max(0, (p?.expiresAt ?? now) - now), () => {
          if (o.status === 'AWAITING_PAYMENT') { o.cancelReason = 'payment_expired'; this.cancelOrder(o.id); }
        });
      } else if (o.status === 'PENDING_RESTAURANT') {
        this.#setTimer(`merchant:${o.id}`, Math.max(0, (o.acceptBy ?? now) - now),
          () => this.merchantReject(o.restaurantKey, o.id, 'restaurant_timeout'));
      } else if (o.status === 'SEARCHING' || o.status === 'OFFERED') {
        const job = o.jobId && this.jobs.get(o.jobId);
        if (job) { job.status = 'DISSOLVED'; job.offer = null; }
        o.jobId = null; o.riderId = null;
        if (o.status === 'OFFERED') { o.status = 'SEARCHING'; this.#log(o, 'SEARCHING', { resumedAfterRestart: true }); }
        const at = Math.max(now, o.dispatchAt ?? now);
        replan.set(o.restaurantKey, Math.min(replan.get(o.restaurantKey) ?? Infinity, at));
      } else if (o.status === 'ASSIGNED' || o.status === 'PICKED_UP') {
        const job = this.jobs.get(o.jobId);
        const r = o.riderId && this.#rider(o.riderId);
        if (job && r) { job.status = 'ACTIVE'; r.status = 'BUSY'; r.jobId = job.id; }
      }
    }
    for (const j of this.jobs.values()) if (j.status !== 'ACTIVE') this.jobs.delete(j.id);
    for (const [key, at] of replan) this.#schedulePlan(key, Math.max(this.opts.batchWindowMs, at - now));
    return { orders: this.orders.size, resumed: [...this.orders.values()].filter((o) => !FINAL.has(o.status)).length };
  }

  /** The parts of a rider worth keeping across restarts (position and status are live data). */
  riderStats(id) {
    const r = this.riders.get(id);
    return r && { id: r.id, earnings: r.earnings, completed: r.completed.slice(0, 200), offers: r.offers, accepts: r.accepts };
  }

  // ---------- riders ----------

  #rider(id) {
    let r = this.riders.get(id);
    if (!r) {
      r = { id, status: 'OFFLINE', lat: null, lng: null, lastSeen: 0, idleSince: this.now(),
            offers: 0, accepts: 0, jobId: null, earnings: 0, completed: [] };
      this.riders.set(id, r);
    }
    return r;
  }

  /** GPS ping from a rider app. Also drives live ETAs for every order the rider carries. */
  updateRiderLocation(riderId, lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('invalid coordinates');
    const r = this.#rider(riderId);
    const cameOnline = r.status === 'OFFLINE';
    if (cameOnline) { r.status = 'AVAILABLE'; r.idleSince = this.now(); }
    Object.assign(r, { lat, lng, lastSeen: this.now() });
    this.geo.upsert(riderId, lat, lng);
    if (cameOnline && !this.stopped) queueMicrotask(() => this.#replanWaiting()); // waiting orders get the new rider now
    if (r.status === 'BUSY') this.#emitTracking(r);
    return r;
  }

  setRiderOffline(riderId) {
    const r = this.riders.get(riderId);
    if (!r) return;
    if (r.status === 'OFFERED') this.declineOffer(riderId, r.jobId, 'rider_offline');
    if (r.status === 'BUSY') return; // keep the job; a real system would alert ops
    r.status = 'OFFLINE';
    this.geo.remove(riderId);
    this.emit('rider:update', this.#publicRider(r));
  }

  // ---------- orders ----------

  // ---------- pricing ----------

  /** Waiting orders and free riders around a point; feeds the demand part of surge. */
  demandAt(point) {
    const r = this.pricing.opts.demandRadiusKm;
    const now = this.now();
    const near = (p) => haversineKm(point, p) <= r;
    const waitingOrders = [...this.orders.values()]
      .filter((o) => (o.status === 'SEARCHING' || o.status === 'OFFERED') && near(o.pickup)).length;
    const freeRiders = this.geo.nearby(point.lat, point.lng, r)
      .map(({ id }) => this.riders.get(id))
      .filter((x) => x.status === 'AVAILABLE' && now - x.lastSeen <= this.opts.staleLocationMs).length;
    return { waitingOrders, freeRiders };
  }

  /** Price a trip as if it were ordered now (the new order counts as waiting). */
  quote({ pickup, dropoff }) {
    for (const p of [pickup, dropoff]) {
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) throw new Error('pickup and dropoff need lat/lng');
    }
    const d = this.demandAt(pickup);
    return this.pricing.quote({ pickup, dropoff, demand: { ...d, waitingOrders: d.waitingOrders + 1 } });
  }

  // ---------- orders ----------

  createOrder({ pickup, dropoff, customerId = null, restaurant = null, restaurantId = null, quoteId = null,
                items = [], note = null, paymentMethod = 'cash', applyDiscount = null }) {
    if (!['cash', 'promptpay', 'wallet'].includes(paymentMethod)) throw new Error('unknown payment method');
    for (const p of [pickup, dropoff]) {
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) throw new Error('pickup and dropoff need lat/lng');
    }
    const key = restaurantId ?? restaurant ?? `${pickup.lat.toFixed(4)},${pickup.lng.toFixed(4)}`;
    const merchant = this.merchants.get(key);
    if (merchant && !merchant.open) throw new Error('restaurant is closed');
    // Honour a still-valid quote the customer saw; otherwise price it now.
    const q = (quoteId && this.pricing.redeem(quoteId, pickup, dropoff)) || this.quote({ pickup, dropoff });
    const price = { quoteId: q.id, fee: q.fee, normalFee: q.normalFee, multiplier: q.multiplier, capped: q.capped,
                    riderPay: q.riderPay, roadKm: q.roadKm, locked: q.id === quoteId,
                    factors: { time: q.factors.time.id, weather: q.factors.weather.id, demand: q.factors.demand.multiplier } };
    const order = {
      id: shortId(), customerId, restaurant, pickup, dropoff,
      restaurantKey: key, items, note: note ? String(note).slice(0, 200) : null,
      subtotal: items.reduce((sum, i) => sum + i.price * i.qty, 0),
      status: 'SEARCHING', riderId: null, jobId: null, declinedBy: new Set(),
      createdAt: this.now(), etaMin: null, stopsBefore: null, riderLocation: null, history: [], price,
      prepMin: null, readyAt: null, foodReady: null, dispatchAt: this.now(), cancelReason: null,
      acceptBy: null, etaToPickupMin: null, releasedAt: null,
    };
    this.orders.set(order.id, order);
    // If anything below fails (wallet too low, the database refusing a write), the caller's transaction
    // rolls the money back; this takes the half-made order out of memory so both sides agree.
    try {
      // Promotions are priced on the final delivery fee; the caller records the uses in the same transaction.
      order.discount = applyDiscount ? applyDiscount(order) : null;
      const payment = this.payments.create(order, paymentMethod); // wallet: throws 402 if the balance is short
      if (payment.status === 'PENDING') { // PromptPay (a fully discounted order has nothing to pay)
        // Nobody (restaurant, riders) sees the order until the money is in.
        order.status = 'AWAITING_PAYMENT';
        this.#log(order, 'AWAITING_PAYMENT', { paymentId: payment.id });
        this.#setTimer(`pay:${order.id}`, payment.expiresAt - this.now(), () => {
          if (order.status === 'AWAITING_PAYMENT') { order.cancelReason = 'payment_expired'; this.cancelOrder(order.id); }
        });
        this.emit('order:update', this.publicOrder(order));
        return this.publicOrder(order);
      }
      this.#release(order);
      return this.publicOrder(order);
    } catch (err) {
      for (const t of [`pay:${order.id}`, `merchant:${order.id}`]) this.#clearTimer(t);
      this.orders.delete(order.id);
      this.payments.forget(order.id);
      throw err;
    }
  }

  /** A payment was confirmed (gateway webhook, admin, or demo). Releases the order to the restaurant. */
  confirmPayment(paymentId, info = {}) {
    const r = this.payments.markPaid(paymentId, info);
    const o = this.orders.get(r.payment.orderId);
    if (r.changed && !r.late && o?.status === 'AWAITING_PAYMENT') {
      this.#clearTimer(`pay:${o.id}`);
      this.#log(o, 'PAID', { source: info.source });
      this.#release(o);
    } else if (r.changed && o) {
      this.emit('order:update', this.publicOrder(o));
    }
    if (r.changed) this.emit('payment:update', r.payment);
    return r;
  }

  /** Hand the order to the restaurant (or straight to dispatch for restaurants without the app). */
  #release(order) {
    const key = order.restaurantKey;
    const merchant = this.merchants.get(key);
    order.releasedAt = this.now();
    order.dispatchAt = this.now();
    if (merchant && !merchant.autoAccept) {
      order.status = 'PENDING_RESTAURANT';
      order.acceptBy = this.now() + this.#scaled(this.opts.merchantAcceptTimeoutMs);
      this.#log(order, 'PENDING_RESTAURANT');
      this.#setTimer(`merchant:${order.id}`, order.acceptBy - this.now(),
        () => this.merchantReject(key, order.id, 'restaurant_timeout'));
      this.emit('order:new', this.publicOrder(order));
      this.emit('order:update', this.publicOrder(order));
      return;
    }
    if (merchant) { // auto-accept with the restaurant's default prep time
      this.emit('order:new', this.publicOrder(order));
      this.#startDispatch(order, merchant.defaultPrepMin);
      return;
    }
    order.status = 'SEARCHING';
    this.#log(order, 'SEARCHING');
    this.emit('order:update', this.publicOrder(order));
    this.#schedulePlan(key, this.opts.batchWindowMs);
  }

  /**
   * Customer cancels their own order. Allowed until a rider has accepted it;
   * after that the food is being cooked and a rider is on the way.
   */
  customerCancel(orderId, customerId) {
    const o = this.orders.get(orderId);
    if (!o) return { ok: false, code: 404, error: 'not found' };
    if (o.customerId && o.customerId !== customerId) return { ok: false, code: 403, error: 'not your order' };
    if (!['AWAITING_PAYMENT', 'PENDING_RESTAURANT', 'SEARCHING', 'OFFERED'].includes(o.status)) return { ok: false, code: 409, error: 'too late to cancel' };
    o.cancelReason = 'customer_cancelled';
    this.cancelOrder(orderId);
    return { ok: true };
  }

  // ---------- ratings ----------

  /** How many real minutes after its promise the restaurant handed over the food (null if no promise). */
  restaurantLateMin(o) {
    if (!o.promisedReadyAt || !o.foodReadyAt) return null;
    return Math.round(Math.max(0, (o.foodReadyAt - o.promisedReadyAt) / 60_000 / this.opts.timeScale) * 10) / 10;
  }

  /** Customer rates a delivered order; throws RatingError with an HTTP-ish code on refusal. */
  rateOrder(orderId, customerId, body) {
    const o = this.orders.get(orderId);
    const rec = this.ratings.submit(o, customerId, body, { restaurantLateMin: o ? this.restaurantLateMin(o) : null });
    this.emit('rating', { ...rec,
      riderSummary: rec.rider ? this.ratings.riderSummary(rec.riderId) : null,
      restaurantSummary: rec.restaurant ? this.ratings.restaurantSummary(rec.restaurantKey) : null });
    this.emit('order:update', this.publicOrder(o));
    return rec;
  }

  // ---------- restaurants ----------

  #scaled(ms) { return ms * this.opts.timeScale; }

  /** Called when a restaurant app connects. Settings survive reconnects. */
  registerMerchant(key, info = {}) {
    let m = this.merchants.get(key);
    if (!m) {
      m = { key, name: info.name ?? key, open: true, autoAccept: false, defaultPrepMin: this.opts.defaultPrepMin };
      this.merchants.set(key, m);
      this.emit('merchant:update', { ...m });
    }
    return m;
  }

  updateMerchant(key, patch = {}) {
    const m = this.merchants.get(key);
    if (!m) return null;
    if (typeof patch.open === 'boolean') m.open = patch.open;
    if (typeof patch.autoAccept === 'boolean') m.autoAccept = patch.autoAccept;
    if (Number.isFinite(patch.defaultPrepMin)) m.defaultPrepMin = Math.max(1, Math.min(90, Math.round(patch.defaultPrepMin)));
    this.emit('merchant:update', { ...m });
    return m;
  }

  /** Restaurant accepts and says how long the food takes. */
  merchantAccept(key, orderId, prepMin) {
    const o = this.orders.get(orderId);
    if (!o || o.restaurantKey !== key || o.status !== 'PENDING_RESTAURANT') return false;
    this.#clearTimer(`merchant:${orderId}`);
    this.#startDispatch(o, prepMin);
    return true;
  }

  /** Restaurant declines (sold out, too busy...) or cancels before the rider has the food. */
  merchantReject(key, orderId, reason = 'restaurant_rejected') {
    const o = this.orders.get(orderId);
    if (!o || o.restaurantKey !== key || FINAL.has(o.status) || o.status === 'PICKED_UP') return false;
    this.#clearTimer(`merchant:${orderId}`);
    o.cancelReason = reason;
    return this.cancelOrder(orderId);
  }

  /** Food is packed. If it is earlier than planned, start looking for a rider now. */
  merchantReady(key, orderId) {
    const o = this.orders.get(orderId);
    if (!o || o.restaurantKey !== key || FINAL.has(o.status) || o.status === 'PENDING_RESTAURANT' || o.status === 'PICKED_UP') return false;
    o.foodReady = true;
    o.readyAt = this.now();
    o.foodReadyAt = this.now();
    this.#log(o, 'FOOD_READY');
    if (o.status === 'SEARCHING' && !o.jobId && o.dispatchAt > this.now()) {
      o.dispatchAt = this.now();
      this.#schedulePlan(key, 0);
    }
    this.emit('order:update', this.publicOrder(o));
    return true;
  }

  #startDispatch(order, prepMin) {
    const prep = Math.max(1, Math.min(90, Math.round(Number(prepMin) || this.opts.defaultPrepMin)));
    order.prepMin = prep;
    order.foodReady = false;
    order.readyAt = this.now() + this.#scaled(prep * 60_000);
    order.promisedReadyAt = order.readyAt; // kept for fairness checks when ratings come in
    order.dispatchAt = Math.max(this.now(), order.readyAt - this.#scaled(this.opts.dispatchLeadMin * 60_000));
    this.#setStatus(order, 'SEARCHING', { prepMin: prep });
    this.#schedulePlan(order.restaurantKey, Math.max(this.opts.batchWindowMs, order.dispatchAt - this.now()));
  }

  /** Plan a restaurant after `delayMs`, unless a plan is already due sooner. */
  #schedulePlan(key, delayMs) {
    if (delayMs <= 0 && this.opts.batchWindowMs <= 0) { this.planRestaurant(key); return; }
    const due = this.now() + Math.max(0, delayMs);
    const current = this.planDue.get(key);
    if (current !== undefined && this.timers.has(`plan:${key}`) && current <= due) return;
    this.planDue.set(key, due);
    this.#setTimer(`plan:${key}`, Math.max(0, delayMs), () => this.planRestaurant(key));
  }

  merchantState(key) {
    const since = this.now() - 24 * 3600_000;
    const orders = [...this.orders.values()]
      .filter((o) => o.restaurantKey === key && o.createdAt >= since && o.releasedAt)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((o) => this.publicOrder(o));
    return { merchant: this.merchants.get(key) ?? null, orders, serverNow: this.now(),
             rating: this.ratings.restaurantSummary(key), reviews: this.ratings.restaurantReviews(key) };
  }

  cancelOrder(orderId) {
    const o = this.orders.get(orderId);
    if (!o || FINAL.has(o.status)) return false;
    this.#clearTimer(`merchant:${orderId}`);
    const job = o.jobId && this.jobs.get(o.jobId);
    this.#setStatus(o, 'CANCELLED');
    if (job) {
      job.orderIds = job.orderIds.filter((id) => id !== orderId);
      const rest = this.#jobOrders(job);
      if (rest.length === 0 || (job.status === 'ACTIVE' && rest.every((x) => FINAL.has(x.status)))) {
        this.#clearTimer(`job:${job.id}`);
        const r = job.riderId ? this.riders.get(job.riderId) : job.offer && this.riders.get(job.offer.riderId);
        if (r) this.#freeRider(r);
        job.status = 'DONE';
        job.offer = null;
      }
      this.emit('job:update', this.publicJob(job));
    }
    return true;
  }

  // ---------- planning ----------

  /** Plan all waiting orders of one restaurant now (normally called by the batch window timer). */
  planRestaurant(restaurantKey, { force = false } = {}) {
    this.#clearTimer(`plan:${restaurantKey}`);
    this.planDue.delete(restaurantKey);
    const now = this.now();
    const waiting = [...this.orders.values()]
      .filter((o) => o.restaurantKey === restaurantKey && o.status === 'SEARCHING' && !o.jobId);
    const later = waiting.filter((o) => !force && o.dispatchAt > now); // food not ready soon enough yet
    if (later.length) this.#schedulePlan(restaurantKey, Math.min(...later.map((o) => o.dispatchAt)) - now);
    const live = [];
    for (const o of waiting) {
      if (later.includes(o)) continue;
      if (now - Math.max(o.createdAt, o.dispatchAt) >= this.opts.maxSearchMs) this.#setStatus(o, 'NO_RIDER');
      else live.push(o);
    }
    if (live.length === 0) return [];

    // Batch only orders that the same riders have declined. Otherwise one rider's "no" to an old
    // order would also hide every new order batched with it from that rider.
    const byDeclined = new Map();
    for (const o of live) {
      const sig = [...o.declinedBy].sort().join(',');
      if (!byDeclined.has(sig)) byDeclined.set(sig, []);
      byDeclined.get(sig).push(o);
    }
    const groups = [...byDeclined.values()].flatMap((part) => planBatches(part[0].pickup, part, this.opts))
      .sort((a, b) => Math.min(...a.orders.map((o) => o.createdAt)) - Math.min(...b.orders.map((o) => o.createdAt)));
    const jobs = groups.map((g) => {
      const job = {
        id: shortId(), restaurantKey, restaurant: live[0].restaurant, pickup: live[0].pickup,
        orderIds: g.orders.map((o) => o.id), plannedMin: round1(g.totalMin),
        status: 'SEARCHING', riderId: null, offer: null,
        declinedBy: new Set(g.orders.flatMap((o) => [...o.declinedBy])), createdAt: this.now(),
      };
      this.jobs.set(job.id, job);
      for (const o of g.orders) o.jobId = job.id;
      this.emit('job:update', this.publicJob(job));
      return job;
    });
    // Oldest job first, so it gets the best rider; each job reserves its rider,
    // which is what spreads one restaurant over several riders.
    for (const job of jobs) this.#dispatchJob(job);
    return jobs.map((j) => this.publicJob(j));
  }

  /** Plan every restaurant that has waiting orders (useful for tests and manual triggers). */
  flush() {
    const keys = new Set([...this.orders.values()]
      .filter((o) => o.status === 'SEARCHING' && !o.jobId).map((o) => o.restaurantKey));
    return [...keys].flatMap((k) => this.planRestaurant(k, { force: true }));
  }

  /** Rank available riders near the job's restaurant. Lower score = better. */
  rankCandidates(job) {
    const now = this.now();
    for (const radius of this.opts.searchRadiiKm) {
      const found = this.geo.nearby(job.pickup.lat, job.pickup.lng, radius)
        .map(({ id, distanceKm }) => ({ rider: this.riders.get(id), distanceKm }))
        .filter(({ rider }) => rider.status === 'AVAILABLE'
          && !job.declinedBy.has(rider.id)
          && now - rider.lastSeen <= this.opts.staleLocationMs);
      if (found.length === 0) continue;
      return found.map(({ rider, distanceKm }) => {
        const etaToPickup = etaMinutes(rider, job.pickup);
        const idleMin = (now - rider.idleSince) / 60_000;
        const acceptRate = rider.offers ? rider.accepts / rider.offers : 1;
        // Quality: once a rider has 5+ counted ratings, each star below 4.6 costs ~1 minute of score.
        const rating = this.ratings.riderSummary(rider.id);
        const quality = rating.isNew ? 0 : Math.max(-0.5, 4.6 - rating.avg);
        const score = etaToPickup - Math.min(idleMin, 10) * 0.3 + (1 - acceptRate) * 3 + quality;
        return { riderId: rider.id, distanceKm, etaToPickup, score, radiusKm: radius };
      }).sort((a, b) => a.score - b.score);
    }
    return [];
  }

  #dispatchJob(job) {
    if (job.status !== 'SEARCHING') return;
    const [best] = this.rankCandidates(job);
    if (!best) {
      // Nobody free: dissolve and replan later, so new orders can join and the
      // batch can be re-split for whichever riders become available.
      this.#dissolve(job);
      this.#schedulePlan(job.restaurantKey, this.opts.retryDelayMs);
      return;
    }
    const rider = this.riders.get(best.riderId);
    rider.status = 'OFFERED';
    rider.jobId = job.id;
    rider.offers += 1;
    job.status = 'OFFERED';
    job.offer = { riderId: rider.id, expiresAt: this.now() + this.opts.offerTimeoutMs,
                  etaToPickupMin: round1(best.etaToPickup) };
    for (const o of this.#jobOrders(job)) {
      o.offer = { riderId: rider.id };
      this.#setStatus(o, 'OFFERED', { riderId: rider.id, jobId: job.id });
    }
    this.emit('job:update', this.publicJob(job));
    this.emit('offer', { riderId: rider.id, job: this.publicJob(job), ...job.offer, timeoutMs: this.opts.offerTimeoutMs });
    this.emit('rider:update', this.#publicRider(rider));
    this.#setTimer(`job:${job.id}`, this.opts.offerTimeoutMs,
      () => this.declineOffer(rider.id, job.id, 'timeout'));
  }

  #dissolve(job) {
    this.#clearTimer(`job:${job.id}`);
    job.status = 'DISSOLVED';
    job.offer = null;
    for (const o of this.#jobOrders(job)) {
      o.jobId = null;
      o.offer = null;
      if (o.status !== 'SEARCHING') this.#setStatus(o, 'SEARCHING');
    }
    this.emit('job:update', this.publicJob(job));
  }

  acceptOffer(riderId, jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'OFFERED' || job.offer?.riderId !== riderId) return false;
    this.#clearTimer(`job:${jobId}`);
    const r = this.riders.get(riderId);
    r.status = 'BUSY';
    r.accepts += 1;
    job.status = 'ACTIVE';
    job.riderId = riderId;
    job.offer = null;
    for (const o of this.#jobOrders(job)) {
      o.riderId = riderId;
      o.offer = null;
      this.#setStatus(o, 'ASSIGNED', { riderId, jobId });
    }
    this.#emitTracking(r);
    this.emit('job:update', this.publicJob(job));
    this.emit('rider:update', this.#publicRider(r));
    return true;
  }

  declineOffer(riderId, jobId, reason = 'declined') {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'OFFERED' || job.offer?.riderId !== riderId) return false;
    this.#clearTimer(`job:${jobId}`);
    this.#freeRider(this.riders.get(riderId));
    job.declinedBy.add(riderId);
    job.offer = null;
    job.status = 'SEARCHING';
    for (const o of this.#jobOrders(job)) {
      o.declinedBy.add(riderId);
      o.offer = null;
      this.#log(o, 'OFFER_REJECTED', { riderId, reason, jobId });
      this.#setStatus(o, 'SEARCHING');
    }
    this.emit('offer:closed', { riderId, jobId, reason });
    this.#dispatchJob(job);
    return true;
  }

  /** Rider advances one order: ASSIGNED -> PICKED_UP -> DELIVERED. */
  advanceOrder(riderId, orderId, status) {
    const o = this.orders.get(orderId);
    if (!o || o.riderId !== riderId || NEXT_STATUS[o.status] !== status) return false;
    if (status === 'PICKED_UP') { o.foodReady = true; o.etaToPickupMin = null; o.foodReadyAt ??= this.now(); }
    this.#setStatus(o, status, { riderId });
    const job = this.jobs.get(o.jobId);
    if (status === 'DELIVERED') {
      o.etaMin = 0;
      o.stopsBefore = 0;
      if (this.#jobOrders(job).every((x) => FINAL.has(x.status))) {
        job.status = 'DONE';
        this.#payRider(this.riders.get(riderId), job);
        this.#freeRider(this.riders.get(riderId));
        this.emit('job:update', this.publicJob(job));
        return true;
      }
    }
    this.#emitTracking(this.riders.get(riderId));
    return true;
  }

  // ---------- tracking ----------

  /**
   * Remaining route for a busy rider: restaurant first if anything is still to collect,
   * then the undelivered drop-offs in planned order. Every customer gets their own ETA
   * and how many other drops come before theirs.
   */
  #emitTracking(r) {
    const job = this.jobs.get(r.jobId);
    if (!job || job.status !== 'ACTIVE') return;
    const open = this.#jobOrders(job).filter((o) => !FINAL.has(o.status));
    if (open.length === 0) return;
    const needPickup = open.some((o) => o.status === 'ASSIGNED');
    const stops = [...(needPickup ? [job.pickup] : []), ...open.map((o) => o.dropoff)];
    const arrivals = routeArrivals(r, stops, this.opts.stopServiceMin);
    if (needPickup) {
      // If the rider gets there before the food, everything after the restaurant shifts by the wait.
      const notReady = open.filter((o) => o.status === 'ASSIGNED' && !o.foodReady && o.readyAt);
      const readyInMin = notReady.length ? (Math.max(...notReady.map((o) => o.readyAt)) - this.now()) / 60_000 : 0;
      const wait = Math.max(0, readyInMin - arrivals[0]);
      for (let i = 1; i < arrivals.length; i++) arrivals[i] += wait;
    }
    const offset = needPickup ? 1 : 0;
    const etaToPickupMin = needPickup ? round1(arrivals[0]) : null;
    open.forEach((o, i) => {
      o.etaToPickupMin = etaToPickupMin;
      o.etaMin = round1(arrivals[i + offset]);
      o.stopsBefore = i;
      o.riderLocation = { lat: r.lat, lng: r.lng };
      this.emit('tracking', { orderId: o.id, jobId: job.id, riderId: r.id, lat: r.lat, lng: r.lng,
                              phase: o.status, etaMin: o.etaMin, etaToPickupMin, stopsBefore: i,
                              restaurantKey: o.restaurantKey, at: this.now() });
    });
  }

  // ---------- helpers ----------

  #payRider(r, job) {
    const delivered = this.#jobOrders(job).filter((o) => o.status === 'DELIVERED');
    const pay = delivered.reduce((sum, o) => sum + (o.price?.riderPay ?? 0), 0);
    r.earnings += pay;
    r.completed.unshift({ jobId: job.id, restaurant: job.restaurant, orders: delivered.length, pay, at: this.now() });
  }

  /** Everything a rider app needs to restore its screen after a reconnect. */
  riderState(riderId) {
    const r = this.riders.get(riderId);
    if (!r) return { rider: null, offer: null, job: null };
    const job = r.jobId ? this.jobs.get(r.jobId) : null;
    const offer = job && job.status === 'OFFERED' && job.offer?.riderId === riderId
      ? { job: this.publicJob(job), ...job.offer, timeoutMs: Math.max(0, job.offer.expiresAt - this.now()) }
      : null;
    return {
      rider: { ...this.#publicRider(r), earnings: r.earnings, completed: r.completed.slice(0, 50),
               rating: this.ratings.riderSummary(riderId), feedback: this.ratings.riderFeedback(riderId) },
      offer,
      job: job && job.status === 'ACTIVE' ? this.publicJob(job) : null,
    };
  }

  #jobOrders(job) { return job ? job.orderIds.map((id) => this.orders.get(id)) : []; }

  #freeRider(r) {
    r.status = 'AVAILABLE';
    r.jobId = null;
    r.idleSince = this.now();
    this.emit('rider:update', this.#publicRider(r));
    // A rider just became free: offer orders that are already waiting instead of waiting for the
    // next retry. Runs after the current operation finishes (microtask), never inside it.
    if (!this.stopped) queueMicrotask(() => this.#replanWaiting());
  }

  /** Plan restaurants whose orders wait for a rider (past their batch window, ready to dispatch). */
  #replanWaiting() {
    if (this.stopped) return;
    const now = this.now(), keys = new Set();
    for (const o of this.orders.values()) {
      if (o.status === 'SEARCHING' && !o.jobId && (o.dispatchAt ?? 0) <= now
          && now - Math.max(o.createdAt, o.dispatchAt ?? 0) >= this.opts.batchWindowMs) keys.add(o.restaurantKey);
    }
    for (const k of keys) this.planRestaurant(k);
  }

  #setStatus(order, status, extra = {}) {
    order.status = status;
    this.#log(order, status, extra);
    // Money follows the order: closed after payment -> refund owed; delivered cash order -> collected.
    let pay = null;
    if (status === 'CANCELLED' || status === 'NO_RIDER') {
      this.#clearTimer(`pay:${order.id}`);
      pay = this.payments.orderClosed(order.id, status === 'NO_RIDER' ? 'no_rider' : order.cancelReason ?? 'cancelled');
    } else if (status === 'DELIVERED') pay = this.payments.orderDelivered(order.id);
    this.emit('order:update', this.publicOrder(order));
    if (pay) this.emit('payment:update', pay);
  }

  #log(order, event, extra = {}) {
    order.history.push({ event, at: this.now(), ...extra });
  }

  #setTimer(key, ms, fn) {
    this.#clearTimer(key);
    if (this.stopped) return; // shutting down: no new work
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); fn(); }, ms));
  }

  #clearTimer(key) {
    const h = this.timers.get(key);
    if (h) { clearTimeout(h); this.timers.delete(key); }
  }

  #publicRider(r) {
    const { id, status, lat, lng, jobId, offers, accepts } = r;
    return { id, status, lat, lng, jobId, offers, accepts };
  }

  publicOrder(o) {
    const { id, status, pickup, dropoff, riderId, jobId, etaMin, stopsBefore, riderLocation,
            createdAt, restaurant, history, price, restaurantKey, items, note, subtotal, prepMin, readyAt,
            foodReady, cancelReason, acceptBy, etaToPickupMin, dispatchAt, discount = null } = o;
    return { id, status, pickup, dropoff, riderId, jobId, etaMin, stopsBefore, riderLocation,
             createdAt, restaurant, offer: o.offer ?? null, history, price, restaurantKey, items, note, subtotal, discount,
             total: orderTotal(o),
             prepMin, readyAt, foodReady, cancelReason, acceptBy, etaToPickupMin, dispatchAt,
             rated: this.ratings.has(id), restaurantLateMin: this.restaurantLateMin(o), releasedAt: o.releasedAt,
             payment: (({ id: pid, method, status: ps, amount, ref, refundedTo = null } = {}) => pid ? { id: pid, method, status: ps, amount, ref, refundedTo } : null)(this.payments.forOrder(id) ?? {}) };
  }

  publicJob(j) {
    const { id, status, restaurant, pickup, orderIds, plannedMin, riderId, createdAt } = j;
    return { id, status, restaurant, pickup, orderIds, plannedMin, riderId, createdAt, offer: j.offer,
             riderPay: this.#jobOrders(j).reduce((sum, o) => sum + (o.price?.riderPay ?? 0), 0),
             surge: Math.max(1, ...this.#jobOrders(j).map((o) => o.price?.multiplier ?? 1)),
             orders: this.#jobOrders(j).map((o) => ({ id: o.id, status: o.status, dropoff: o.dropoff,
               riderPay: o.price?.riderPay ?? 0, fee: o.price?.fee ?? 0, etaMin: o.etaMin, stopsBefore: o.stopsBefore,
               foodReady: o.foodReady, readyAt: o.readyAt, itemCount: o.items.reduce((n, i) => n + i.qty, 0),
               // cash orders: what the rider must collect at the door
               collect: this.payments.forOrder(o.id)?.method === 'cash' ? this.payments.forOrder(o.id).amount : 0 })) };
  }

  snapshot() {
    return {
      riders: [...this.riders.values()].map((r) => this.#publicRider(r)),
      orders: [...this.orders.values()].map((o) => this.publicOrder(o)),
      jobs: [...this.jobs.values()].filter((j) => j.status !== 'DISSOLVED').map((j) => this.publicJob(j)),
      pricing: this.pricing.status(),
    };
  }

  shutdown() {
    this.stopped = true;
    for (const key of [...this.timers.keys()]) this.#clearTimer(key);
  }
}
