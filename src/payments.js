// PromptPay payments.
//
// 1. Thai QR (EMVCo) payload for a PromptPay credit transfer with a fixed amount:
//    any Thai banking app can scan it. Built here, verified against the `promptpay-qr` package in tests.
// 2. Payment records: PENDING -> PAID, or EXPIRED / CANCELLED; PAID -> REFUND_PENDING -> REFUNDED
//    when the order is cancelled after payment (customer before a rider accepts, restaurant reject,
//    no rider). Refunds are recorded for an admin to pay back; no money moves automatically.
//
// How a payment becomes PAID
// - A payment gateway calls POST /api/payments/webhook, signed with HMAC-SHA256 (PAYMENT_WEBHOOK_SECRET).
//   A plain PromptPay transfer does not notify anyone by itself: real confirmation needs a gateway
//   or a bank API that watches the receiving account.
// - An admin confirms it by hand in /ops (after checking the bank statement).
// - Demo mode only: the customer presses "simulate payment".

import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { Wallets, toSatang } from './wallets.js';

export const PAYMENT_TTL_MS = 15 * 60_000;
// Nobody owns 000-000-0000, so a demo QR can never send real money to a stranger.
export const DEMO_PROMPTPAY_ID = '0000000000';

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), as required by EMVCo QR. Uppercase hex. */
export function crc16(str) {
  let crc = 0xffff;
  for (const byte of Buffer.from(str, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

const tlv = (id, value) => `${id}${String(value.length).padStart(2, '0')}${value}`;

/**
 * PromptPay target: 10-digit mobile (0812345678), 13-digit national/tax id, or 15-digit e-wallet id.
 * Returns the EMVCo string to put in a QR code.
 */
export function promptPayPayload(target, amount) {
  const digits = String(target ?? '').replace(/\D/g, '');
  let account;
  if (digits.length === 10 && digits.startsWith('0')) account = tlv('01', `0066${digits.slice(1)}`.padStart(13, '0'));
  else if (digits.length === 13) account = tlv('02', digits);
  else if (digits.length === 15) account = tlv('03', digits);
  else throw new Error('PromptPay id must be a 10-digit mobile, 13-digit id or 15-digit e-wallet');
  if (amount != null && !(Number.isFinite(amount) && amount > 0 && amount < 1e7)) throw new Error('invalid amount');
  const body = tlv('00', '01')
    + tlv('01', amount != null ? '12' : '11') // 12 = dynamic, single amount; 11 = static
    + tlv('29', tlv('00', 'A000000677010111') + account)
    + tlv('58', 'TH')
    + tlv('53', '764') // THB
    + (amount != null ? tlv('54', amount.toFixed(2)) : '')
    + '6304';
  return body + crc16(body);
}

/** Mask a PromptPay id for display: 081-xxx-5678. */
export function maskTarget(target) {
  const d = String(target).replace(/\D/g, '');
  return d.length === 10 ? `${d.slice(0, 3)}-xxx-${d.slice(6)}` : `${'x'.repeat(Math.max(0, d.length - 4))}${d.slice(-4)}`;
}

export class PaymentError extends Error { constructor(code, message) { super(message); this.code = code; } }

export class Payments {
  constructor({ now = Date.now, promptPayId = DEMO_PROMPTPAY_ID, accountName = 'อิ่มไว (ตัวอย่าง)', webhookSecret = null, allowSimulate = false, ttlMs = PAYMENT_TTL_MS, wallets = null } = {}) {
    this.ttlMs = ttlMs;
    this.wallets = wallets ?? new Wallets({ now });
    promptPayPayload(promptPayId, 1); // validate the id at start-up
    this.now = now;
    this.promptPayId = promptPayId;
    this.accountName = accountName;
    this.webhookSecret = webhookSecret;
    this.allowSimulate = allowSimulate;
    this.isDemoAccount = promptPayId.replace(/\D/g, '') === DEMO_PROMPTPAY_ID;
    this.byId = new Map();
    this.byOrder = new Map();
  }

  create(order, method) {
    const amount = Math.max(0, Math.round((order.subtotal + order.price.fee - (order.discount?.total ?? 0)) * 100) / 100);
    if (amount === 0) method = 'promo'; // fully covered by promotions: nothing to collect
    const p = {
      id: `pay_${randomBytes(9).toString('base64url')}`,
      ref: `IMW${randomBytes(4).toString('hex').toUpperCase()}`, // shown to customer and admin for reconciliation
      orderId: order.id, customerId: order.customerId, method, amount, createdAt: this.now(), history: [],
      ...(method === 'promptpay'
        ? { status: 'PENDING', expiresAt: this.now() + this.ttlMs, qrPayload: promptPayPayload(this.promptPayId, amount) }
        : method === 'wallet' || method === 'promo' ? { status: 'PAID', paidAt: this.now(), paidVia: method } : { status: 'COLLECT_ON_DELIVERY' }),
    };
    // Throws (402) before anything is recorded when the balance is too low.
    if (method === 'wallet') this.wallets.debit(order.customerId, toSatang(amount), 'order_payment', order.id, `ออเดอร์ #${order.id}`);
    this.#log(p, p.status);
    this.byId.set(p.id, p);
    this.byOrder.set(order.id, p);
    return p;
  }

  /** A PromptPay QR that adds money to the customer's wallet once paid. */
  createTopup(customerId, amountBaht) {
    const satang = toSatang(amountBaht);
    this.wallets.checkTopup(customerId, satang);
    const amount = satang / 100;
    const t = {
      id: `top_${randomBytes(9).toString('base64url')}`, kind: 'topup',
      ref: `IMT${randomBytes(4).toString('hex').toUpperCase()}`,
      orderId: null, customerId, method: 'promptpay', amount, status: 'PENDING', createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs, qrPayload: promptPayPayload(this.promptPayId, amount), history: [],
    };
    this.#log(t, 'PENDING');
    this.byId.set(t.id, t);
    return t;
  }

  /** A top-up past its window is expired (checked lazily; money that still arrives is credited anyway). */
  #expireTopup(t) {
    if (t.kind === 'topup' && t.status === 'PENDING' && this.now() > t.expiresAt) { t.status = 'EXPIRED'; this.#log(t, 'EXPIRED'); }
    return t;
  }

  topupsOf(customerId, limit = 20) {
    return [...this.byId.values()].filter((t) => t.kind === 'topup' && t.customerId === customerId)
      .map((t) => this.#expireTopup(t)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  /** Refund a payment that is owed back by crediting the customer's wallet (instant, no bank transfer). */
  refundToWallet(id) {
    const p = this.byId.get(id);
    if (!p || p.kind === 'topup') throw new PaymentError(404, 'payment not found');
    if (p.status !== 'REFUND_PENDING') throw new PaymentError(409, `payment is ${p.status}`);
    this.wallets.credit(p.customerId, toSatang(p.amount), 'refund', p.id, `คืนเงินออเดอร์ #${p.orderId}`);
    p.status = 'REFUNDED'; p.refundedAt = this.now(); p.refundedTo = 'wallet'; p.refundNote = 'คืนเข้ากระเป๋าเงิน';
    this.#log(p, 'REFUNDED', { to: 'wallet' });
    return p;
  }

  /** Put a saved payment back after a restart. */
  restore(p) { this.byId.set(p.id, p); if (p.orderId) this.byOrder.set(p.orderId, p); }

  /** Drop the in-memory record of an order whose creation was rolled back. */
  forget(orderId) { const p = this.byOrder.get(orderId); if (p) { this.byId.delete(p.id); this.byOrder.delete(orderId); } }

  get(id) { return this.byId.get(id) ?? null; }
  forOrder(orderId) { return this.byOrder.get(orderId) ?? null; }

  /** PENDING -> PAID. Idempotent for the same payment; refuses wrong amounts and late payments. */
  markPaid(id, { source, amount, transactionId = null } = {}) {
    const p = this.byId.get(id);
    if (!p || p.method !== 'promptpay') throw new PaymentError(404, 'payment not found');
    if (p.status === 'PAID') return { payment: p, changed: false };
    if (amount != null && Math.abs(Number(amount) - p.amount) > 0.001) throw new PaymentError(409, 'amount does not match');
    if (p.kind === 'topup') {
      // Money that arrives is always credited, even after the QR expired: never keep it in limbo.
      if (p.status !== 'PENDING' && p.status !== 'EXPIRED') throw new PaymentError(409, `top-up is ${p.status}`);
      this.wallets.credit(p.customerId, toSatang(p.amount), 'topup', p.id, `เติมเงินพร้อมเพย์ ${p.ref}`);
      const late = p.status === 'EXPIRED';
      p.status = 'PAID'; p.paidAt = this.now(); p.transactionId = transactionId; p.paidVia = source;
      this.#log(p, late ? 'PAID_AFTER_EXPIRY' : 'PAID', { source, transactionId });
      return { payment: p, changed: true, topup: true };
    }
    if (p.status !== 'PENDING') {
      // Money arrived for an order that already expired/cancelled: keep it on record so it gets refunded.
      if (p.status === 'EXPIRED' || p.status === 'CANCELLED') {
        p.status = 'REFUND_PENDING'; p.paidAt = this.now(); p.transactionId = transactionId;
        this.#log(p, 'PAID_AFTER_CLOSE', { source }); this.#log(p, 'REFUND_PENDING');
        return { payment: p, changed: true, late: true };
      }
      throw new PaymentError(409, `payment is ${p.status}`);
    }
    p.status = 'PAID'; p.paidAt = this.now(); p.transactionId = transactionId; p.paidVia = source;
    this.#log(p, 'PAID', { source, transactionId });
    return { payment: p, changed: true };
  }

  /** The order closed (cancelled, no rider, expired). Decide what happens to the money. */
  orderClosed(orderId, reason) {
    const p = this.byOrder.get(orderId);
    if (!p) return null;
    if (p.status === 'PENDING') { p.status = reason === 'payment_expired' ? 'EXPIRED' : 'CANCELLED'; this.#log(p, p.status, { reason }); }
    else if (p.status === 'PAID' && p.method === 'wallet') {
      // Paid from the wallet: give it straight back to the wallet.
      this.wallets.credit(p.customerId, toSatang(p.amount), 'refund', p.id, `คืนเงินออเดอร์ #${p.orderId}`);
      p.status = 'REFUNDED'; p.refundReason = reason; p.refundedAt = this.now(); p.refundedTo = 'wallet';
      this.#log(p, 'REFUNDED', { reason, to: 'wallet' });
    } else if (p.status === 'PAID' && p.method === 'promo') { p.status = 'CANCELLED'; this.#log(p, 'CANCELLED', { reason }); // ฿0: nothing to give back
    } else if (p.status === 'PAID') { p.status = 'REFUND_PENDING'; p.refundReason = reason; this.#log(p, 'REFUND_PENDING', { reason }); }
    else if (p.status === 'COLLECT_ON_DELIVERY') { p.status = 'CANCELLED'; this.#log(p, 'CANCELLED', { reason }); }
    return p;
  }

  orderDelivered(orderId) {
    const p = this.byOrder.get(orderId);
    if (p?.status === 'COLLECT_ON_DELIVERY') { p.status = 'COLLECTED'; this.#log(p, 'COLLECTED'); }
    return p;
  }

  markRefunded(id, note = '') {
    const p = this.byId.get(id);
    if (!p) throw new PaymentError(404, 'payment not found');
    if (p.status !== 'REFUND_PENDING') throw new PaymentError(409, `payment is ${p.status}`);
    p.status = 'REFUNDED'; p.refundedAt = this.now(); p.refundNote = String(note).slice(0, 200);
    this.#log(p, 'REFUNDED');
    return p;
  }

  /** Check a gateway webhook: header `x-signature: sha256=<hex HMAC of the raw body>`. */
  verifyWebhook(rawBody, header) {
    if (!this.webhookSecret) return false;
    const m = /^sha256=([0-9a-f]{64})$/.exec(String(header ?? ''));
    if (!m) return false;
    const want = createHmac('sha256', this.webhookSecret).update(rawBody).digest();
    const got = Buffer.from(m[1], 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  }

  findByRef(ref) { for (const p of this.byId.values()) if (p.ref === ref) return p; return null; }
  list(status) { return [...this.byId.values()].filter((p) => !status || p.status === status).sort((a, b) => b.createdAt - a.createdAt); }

  /** What the customer (and the restaurant, for status) may see. */
  publicView(p) {
    if (!p) return null;
    this.#expireTopup(p);
    const { id, ref, method, status, amount, expiresAt, paidAt, refundedAt, createdAt, kind = 'order', refundedTo = null } = p;
    return { id, ref, method, status, amount, expiresAt, paidAt, refundedAt, createdAt, kind, refundedTo,
             ...(method === 'promptpay' ? { qrPayload: p.qrPayload, payee: { name: this.accountName, id: maskTarget(this.promptPayId), demo: this.isDemoAccount } } : {}),
             canSimulate: this.allowSimulate && status === 'PENDING' };
  }

  #log(p, event, extra = {}) { p.history.push({ event, at: this.now(), ...extra }); }
}
