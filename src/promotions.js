// Promotions and discount codes, run by a restaurant (it pays the discount) or by the platform.
//
// Kinds:   percent        x% off the food, optionally capped (maxDiscount)
//          amount         ฿x off the food
//          free_delivery  delivery fee off, optionally capped (value = cap, null = the whole fee)
// Modes:   automatic (no code: applies by itself and shows as a badge) or with a code the customer types
// Rules:   minimum food subtotal, start/end, total uses (budget), uses per customer, first order only,
//          platform promotions can be limited to some restaurants.
//
// Stacking: at most ONE restaurant-funded and ONE platform-funded discount per order. Between an
// automatic promotion and a code from the same funder, the bigger discount wins (the customer is told).
// Food discounts never exceed the food; delivery discounts never exceed the fee. Riders are paid on
// the full fee either way.
//
// Uses are recorded with the order (same transaction) and released when the order is cancelled, so a
// cancelled order gives the customer their code back and does not use up the budget.

import { randomBytes } from 'node:crypto';

export class PromoError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const KINDS = ['percent', 'amount', 'free_delivery'];
const r2 = (n) => Math.round(n * 100) / 100;
const CODE_RE = /^[A-Z0-9]{4,16}$/;
export const normCode = (c) => String(c ?? '').trim().toUpperCase().replace(/\s+/g, '');

/** Short Thai label for badges and order lines, e.g. "ลด 10% (สูงสุด ฿50)". */
export function promoLabel(p) {
  const min = p.minSubtotal ? ` เมื่อสั่งครบ ฿${p.minSubtotal}` : '';
  if (p.kind === 'percent') return `ลด ${p.value}%${p.maxDiscount ? ` สูงสุด ฿${p.maxDiscount}` : ''}${min}`;
  if (p.kind === 'amount') return `ลด ฿${p.value}${min}`;
  return `${p.value ? `ลดค่าส่ง ฿${p.value}` : 'ส่งฟรี'}${min}`;
}

export class Promotions {
  /** @param {{store: import('./store.js').Store, now?: () => number}} o */
  constructor({ store, now = Date.now }) {
    this.store = store;
    this.now = now;
  }

  // ---------------------------------------------------------------- managing
  /**
   * @param {string} owner  'platform' or a restaurant id
   * @param {object} input  { name, kind, value, maxDiscount?, minSubtotal?, code?, public?, restaurants?, startsAt?, endsAt?,
   *                          totalLimit?, perCustomer?, firstOrderOnly? }
   */
  create(owner, input = {}, createdBy = null) {
    const p = this.#validate(owner, input);
    if (p.code && this.store.promoByCode(p.code)) throw new PromoError(409, 'โค้ดนี้ถูกใช้แล้ว เลือกโค้ดอื่น');
    const promo = { id: `pro_${randomBytes(6).toString('base64url')}`, owner, ...p, active: true, createdAt: this.now(), createdBy };
    this.store.savePromo(promo);
    return this.view(promo);
  }

  /** Pause/resume, or change the end date and limits. Kind and value stay fixed once customers may have seen them. */
  update(id, owner, patch = {}) {
    const p = this.store.promo(id);
    if (!p || (owner !== '*' && p.owner !== owner)) throw new PromoError(404, 'ไม่พบโปรโมชันนี้');
    const next = { ...p };
    if (patch.active !== undefined) next.active = !!patch.active;
    if (patch.endsAt !== undefined) next.endsAt = patch.endsAt == null ? null : this.#time(patch.endsAt, 'endsAt');
    if (patch.totalLimit !== undefined) next.totalLimit = this.#optInt(patch.totalLimit, 'totalLimit', 1, 1_000_000);
    if (next.endsAt != null && next.startsAt != null && next.endsAt <= next.startsAt) throw new PromoError(400, 'วันสิ้นสุดต้องหลังวันเริ่ม');
    this.store.savePromo(next);
    return this.view(next);
  }

  list(owner = '*') { return this.store.promos(owner === '*' ? null : owner).map((p) => this.view(p)); }

  view(p) {
    const s = this.store.promoStats(p.id);
    const now = this.now();
    const state = !p.active ? 'PAUSED' : p.startsAt && now < p.startsAt ? 'SCHEDULED' : p.endsAt && now >= p.endsAt ? 'ENDED'
      : p.totalLimit && s.uses >= p.totalLimit ? 'USED_UP' : 'LIVE';
    return { ...p, label: promoLabel(p), funder: p.owner === 'platform' ? 'platform' : 'restaurant', uses: s.uses, discountGiven: s.amount / 100, state };
  }

  /** What customers see for a restaurant: automatic promotions and codes marked public. */
  visibleFor(restaurantId) {
    return this.store.promos(null).filter((p) => this.#live(p) && this.#appliesTo(p, restaurantId) && (!p.code || p.public))
      .map((p) => ({ id: p.id, name: p.name, label: promoLabel(p), kind: p.kind, code: p.code ?? null, funder: p.owner === 'platform' ? 'platform' : 'restaurant',
                     minSubtotal: p.minSubtotal, firstOrderOnly: p.firstOrderOnly, endsAt: p.endsAt }));
  }

  // ---------------------------------------------------------------- pricing an order
  /**
   * @param {{customerId: string, restaurantId: string, subtotal: number, fee: number, code?: string, firstOrder: boolean}} o
   * @returns {{lines: Array, total: number, code: null | {code: string, ok: boolean, message: string}}}
   */
  evaluate({ customerId, restaurantId, subtotal, fee, code = null, firstOrder = false }) {
    const ctx = { customerId, restaurantId, subtotal, fee, firstOrder };
    const best = { restaurant: null, platform: null };
    const consider = (p, viaCode) => {
      const why = this.#ineligible(p, ctx);
      if (why) return why;
      const amount = this.#discount(p, subtotal, fee);
      if (amount <= 0) return 'ส่วนลดเป็น ฿0 สำหรับออเดอร์นี้';
      const slot = p.owner === 'platform' ? 'platform' : 'restaurant';
      const cand = { promo: p, amount, viaCode };
      if (!best[slot] || amount > best[slot].amount || (amount === best[slot].amount && viaCode)) best[slot] = cand;
      return null;
    };
    for (const p of this.store.promos(null)) if (!p.code) consider(p, false);

    let codeResult = null;
    const c = normCode(code);
    if (c) {
      const p = this.store.promoByCode(c);
      const why = !p ? 'ไม่พบโค้ดนี้' : consider(p, true);
      if (why) codeResult = { code: c, ok: false, message: why };
      else {
        const slot = p.owner === 'platform' ? 'platform' : 'restaurant';
        codeResult = best[slot].promo.id === p.id
          ? { code: c, ok: true, message: `ใช้โค้ด ${c} แล้ว` }
          : { code: c, ok: false, better: true, message: `โปรอัตโนมัติ "${best[slot].promo.name}" คุ้มกว่าโค้ดนี้ จึงใช้โปรนั้นแทน` };
      }
    }

    // Apply restaurant first, then platform, never past the food or the fee.
    let foodLeft = subtotal, feeLeft = fee;
    const lines = [];
    for (const slot of ['restaurant', 'platform']) {
      const b = best[slot]; if (!b) continue;
      const onFee = b.promo.kind === 'free_delivery';
      const amount = r2(Math.min(b.amount, onFee ? feeLeft : foodLeft));
      if (amount <= 0) continue;
      if (onFee) feeLeft = r2(feeLeft - amount); else foodLeft = r2(foodLeft - amount);
      lines.push({ promoId: b.promo.id, name: b.promo.name, label: promoLabel(b.promo), code: b.viaCode ? b.promo.code : null,
                   funder: slot, appliesTo: onFee ? 'delivery' : 'food', amount });
    }
    return { lines, total: r2(lines.reduce((s, l) => s + l.amount, 0)), code: codeResult };
  }

  /**
   * Record the uses for an order. Call inside the order's transaction, right before saving the order:
   * the limits are checked again here so two orders racing for the last use cannot both get it.
   */
  redeem(orderId, customerId, discount) {
    for (const l of discount.lines) {
      const p = this.store.promo(l.promoId);
      const s = this.store.promoStats(l.promoId, customerId);
      if (!p || !this.#live(p) || (p.totalLimit && s.uses >= p.totalLimit) || (p.perCustomer && s.mine >= p.perCustomer)) {
        throw new PromoError(409, `โปรโมชัน "${l.name}" ใช้ไม่ได้แล้ว ลองสั่งใหม่อีกครั้ง`);
      }
      this.store.addRedemption({ promoId: l.promoId, orderId, customerId, amount: Math.round(l.amount * 100), createdAt: this.now() });
    }
  }

  /** The order was cancelled or found no rider: give the uses back. */
  release(orderId) { return this.store.voidRedemptions(orderId, this.now()); }

  // ---------------------------------------------------------------- internals
  #live(p, now = this.now()) {
    return p.active && (!p.startsAt || now >= p.startsAt) && (!p.endsAt || now < p.endsAt);
  }
  #appliesTo(p, restaurantId) {
    return p.owner === 'platform' ? !p.restaurants?.length || p.restaurants.includes(restaurantId) : p.owner === restaurantId;
  }
  #ineligible(p, { customerId, restaurantId, subtotal, firstOrder }) {
    const now = this.now();
    if (!p.active) return 'โปรโมชันนี้ปิดอยู่';
    if (p.startsAt && now < p.startsAt) return 'โปรโมชันนี้ยังไม่เริ่ม';
    if (p.endsAt && now >= p.endsAt) return 'โปรโมชันนี้หมดเขตแล้ว';
    if (!this.#appliesTo(p, restaurantId)) return 'โค้ดนี้ใช้กับร้านนี้ไม่ได้';
    if (p.minSubtotal && subtotal < p.minSubtotal) return `ต้องสั่งอาหารขั้นต่ำ ฿${p.minSubtotal} (ขาดอีก ฿${r2(p.minSubtotal - subtotal)})`;
    if (p.firstOrderOnly && !firstOrder) return 'สำหรับออเดอร์แรกเท่านั้น';
    const s = this.store.promoStats(p.id, customerId);
    if (p.totalLimit && s.uses >= p.totalLimit) return 'สิทธิ์ของโปรโมชันนี้หมดแล้ว';
    if (p.perCustomer && s.mine >= p.perCustomer) return `คุณใช้โปรโมชันนี้ครบ ${p.perCustomer} ครั้งแล้ว`;
    return null;
  }
  #discount(p, subtotal, fee) {
    if (p.kind === 'percent') return r2(Math.min(subtotal * p.value / 100, p.maxDiscount ?? Infinity));
    if (p.kind === 'amount') return r2(Math.min(p.value, subtotal));
    return r2(Math.min(fee, p.value ?? Infinity));
  }
  #validate(owner, i) {
    const name = String(i.name ?? '').trim().slice(0, 60);
    if (!name) throw new PromoError(400, 'ตั้งชื่อโปรโมชัน');
    if (!KINDS.includes(i.kind)) throw new PromoError(400, 'เลือกประเภทส่วนลด');
    let value = i.value == null || i.value === '' ? null : Number(i.value);
    if (i.kind === 'percent' && !(Number.isInteger(value) && value >= 1 && value <= 90)) throw new PromoError(400, 'ส่วนลดเปอร์เซ็นต์ต้องเป็น 1-90%');
    if (i.kind === 'amount' && !(Number.isInteger(value) && value >= 1 && value <= 5000)) throw new PromoError(400, 'ส่วนลดต้องเป็น ฿1-5,000');
    if (i.kind === 'free_delivery') {
      if (value != null && !(Number.isInteger(value) && value >= 1 && value <= 500)) throw new PromoError(400, 'ลดค่าส่งได้ ฿1-500 (เว้นว่าง = ส่งฟรี)');
      value = value ?? null;
    }
    const code = i.code ? normCode(i.code) : null;
    if (code && !CODE_RE.test(code)) throw new PromoError(400, 'โค้ดต้องเป็นตัวอักษรอังกฤษหรือตัวเลข 4-16 ตัว');
    const restaurants = owner === 'platform' && Array.isArray(i.restaurants) ? [...new Set(i.restaurants.map(String))].slice(0, 100) : [];
    const p = {
      name, kind: i.kind, value,
      maxDiscount: i.kind === 'percent' ? this.#optInt(i.maxDiscount, 'maxDiscount', 1, 5000) : null,
      minSubtotal: this.#optInt(i.minSubtotal, 'minSubtotal', 1, 10000),
      code, public: !!(code && i.public), restaurants,
      startsAt: i.startsAt == null || i.startsAt === '' ? null : this.#time(i.startsAt, 'startsAt'),
      endsAt: i.endsAt == null || i.endsAt === '' ? null : this.#time(i.endsAt, 'endsAt'),
      totalLimit: this.#optInt(i.totalLimit, 'totalLimit', 1, 1_000_000),
      perCustomer: this.#optInt(i.perCustomer, 'perCustomer', 1, 100) ?? (code ? 1 : null), // codes: once per customer unless told otherwise
      firstOrderOnly: !!i.firstOrderOnly,
    };
    if (p.endsAt != null && p.startsAt != null && p.endsAt <= p.startsAt) throw new PromoError(400, 'วันสิ้นสุดต้องหลังวันเริ่ม');
    if (p.endsAt != null && p.endsAt <= this.now()) throw new PromoError(400, 'วันสิ้นสุดต้องเป็นเวลาในอนาคต');
    return p;
  }
  #optInt(v, name, min, max) {
    if (v == null || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new PromoError(400, `${name} ต้องเป็นจำนวนเต็ม ${min}-${max}`);
    return n;
  }
  #time(v, name) {
    const t = typeof v === 'number' ? v : Date.parse(v);
    if (!Number.isFinite(t)) throw new PromoError(400, `${name} ไม่ใช่วันเวลาที่ถูกต้อง`);
    return t;
  }
}
