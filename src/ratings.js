// Ratings for riders and restaurants, given by the customer after delivery.
//
// Rules
// - Only the customer who placed the order, only once it is DELIVERED, once per order,
//   within RATING_WINDOW_MS. Rider and restaurant parts are separate and both optional.
// - Fairness: if the restaurant handed over the food 5+ minutes later than it promised,
//   a low rider rating (≤3 stars) on that order is kept but EXCUSED: it does not count
//   toward the rider's score, because the delay was not the rider's fault.
// - Scores use the most recent 100 counted ratings. Fewer than 5 ratings = "new".
//   Ranking uses a Bayesian average so one 5-star review does not beat 200 4.8-star ones.

export const RATING_WINDOW_MS = 7 * 24 * 3600_000;
export const EXCUSE_LATE_MIN = 5;
const WINDOW = 100;
const PRIOR_MEAN = 4.5;
const PRIOR_WEIGHT = 5;

export const TAGS = {
  rider: {
    fast: { label: 'ส่งเร็ว', positive: true },
    polite: { label: 'สุภาพ', positive: true },
    careful: { label: 'อาหารไม่หก', positive: true },
    followed_note: { label: 'ทำตามหมายเหตุ', positive: true },
    late: { label: 'ส่งช้า', positive: false },
    rude: { label: 'ไม่สุภาพ', positive: false },
    damaged: { label: 'อาหารหก/เสียหาย', positive: false },
    lost: { label: 'หาที่อยู่ไม่เจอ', positive: false },
  },
  restaurant: {
    tasty: { label: 'อร่อย', positive: true },
    worth: { label: 'ปริมาณคุ้ม', positive: true },
    packed_well: { label: 'แพ็กดี', positive: true },
    accurate: { label: 'ได้ครบตามสั่ง', positive: true },
    not_tasty: { label: 'ไม่อร่อย', positive: false },
    missing_items: { label: 'ได้ของไม่ครบ', positive: false },
    bad_packing: { label: 'แพ็กไม่ดี', positive: false },
    slow: { label: 'ทำอาหารช้า', positive: false },
  },
};

export class RatingError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function cleanPart(kind, part) {
  if (part == null) return null;
  const stars = Number(part.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new RatingError(400, `${kind} stars must be 1-5`);
  const tags = [...new Set(Array.isArray(part.tags) ? part.tags : [])];
  for (const t of tags) if (!TAGS[kind][t]) throw new RatingError(400, `unknown ${kind} tag ${t}`);
  const comment = typeof part.comment === 'string' ? part.comment.trim().slice(0, 300) : '';
  return { stars, tags, comment };
}

/** Aggregate counted ratings (newest first). */
export function summarize(entries, kind) {
  const recent = entries.slice(0, WINDOW);
  const n = recent.length;
  const sum = recent.reduce((a, e) => a + e.stars, 0);
  const histogram = [1, 2, 3, 4, 5].map((s) => recent.filter((e) => e.stars === s).length);
  const tagCounts = {};
  for (const e of recent) for (const t of e.tags) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
  const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([id, count]) => ({ id, label: TAGS[kind][id]?.label ?? id, positive: !!TAGS[kind][id]?.positive, count }));
  return {
    avg: n ? Math.round((sum / n) * 10) / 10 : null,
    count: entries.length,
    windowCount: n,
    histogram,
    topTags,
    isNew: entries.length < 5,
    score: Math.round(((PRIOR_MEAN * PRIOR_WEIGHT + sum) / (PRIOR_WEIGHT + n)) * 100) / 100,
  };
}

export class Ratings {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.byOrder = new Map(); // orderId -> rating record (newest inserted last)
  }

  has(orderId) { return this.byOrder.has(orderId); }
  get(orderId) { return this.byOrder.get(orderId) ?? null; }

  /**
   * Record a rating. `order` is the dispatcher's order; `context.restaurantLateMin` is how
   * late (in real minutes) the restaurant handed over the food versus its promise.
   */
  submit(order, customerId, body = {}, context = {}) {
    if (!order) throw new RatingError(404, 'order not found');
    if (order.customerId && order.customerId !== customerId) throw new RatingError(403, 'not your order');
    if (order.status !== 'DELIVERED') throw new RatingError(409, 'order not delivered yet');
    if (this.byOrder.has(order.id)) throw new RatingError(409, 'already rated');
    const deliveredAt = order.history.find((h) => h.event === 'DELIVERED')?.at ?? order.createdAt;
    if (this.now() - deliveredAt > RATING_WINDOW_MS) throw new RatingError(409, 'rating window closed');

    const rider = cleanPart('rider', body.rider);
    const restaurant = cleanPart('restaurant', body.restaurant);
    if (!rider && !restaurant) throw new RatingError(400, 'rate the rider, the restaurant, or both');

    const lateMin = context.restaurantLateMin ?? null;
    if (rider) rider.excused = lateMin != null && lateMin >= EXCUSE_LATE_MIN && rider.stars <= 3;
    const record = { orderId: order.id, at: this.now(), riderId: order.riderId, restaurantKey: order.restaurantKey,
                     restaurantLateMin: lateMin, rider, restaurant };
    this.byOrder.set(order.id, record);
    return record;
  }

  #entries(pred, part) {
    return [...this.byOrder.values()].filter(pred).map((r) => ({ ...r[part], at: r.at, orderId: r.orderId }))
      .sort((a, b) => b.at - a.at);
  }

  riderSummary(riderId) {
    const all = this.#entries((r) => r.riderId === riderId && r.rider, 'rider');
    const counted = all.filter((e) => !e.excused);
    return { ...summarize(counted, 'rider'), excused: all.length - counted.length };
  }

  restaurantSummary(key) {
    return summarize(this.#entries((r) => r.restaurantKey === key && r.restaurant, 'restaurant'), 'restaurant');
  }

  /** Recent feedback for the rider app: no customer identity, no order address. */
  riderFeedback(riderId, limit = 20) {
    return this.#entries((r) => r.riderId === riderId && r.rider, 'rider').slice(0, limit)
      .map(({ stars, tags, comment, excused, at }) => ({ stars, tags: tags.map((t) => TAGS.rider[t].label), comment, excused, at }));
  }

  /** Public restaurant reviews (shown to every customer): stars, tags, comment, date only. */
  restaurantReviews(key, limit = 20) {
    return this.#entries((r) => r.restaurantKey === key && r.restaurant, 'restaurant').slice(0, limit)
      .map(({ stars, tags, comment, at }) => ({ stars, tags: tags.map((t) => TAGS.restaurant[t].label), comment, at }));
  }
}
