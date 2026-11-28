// Customer wallet: a ledger of entries in integer satang (1 baht = 100 satang).
//
// - Every change is one row in wallet_entries with the balance after it; the wallets row holds the
//   current balance. Both are written in the same transaction.
// - The database refuses a negative balance (CHECK), and refuses a second entry with the same
//   (user, type, ref), so a retried top-up confirmation or refund can never be applied twice.
// - Backed by the main SQLite store, so a wallet debit and the order it pays for commit together.
//
// Legal note: holding customer money as stored value is regulated (in Thailand, e-money rules of the
// Bank of Thailand). This is a technical prototype, not a licensed e-money service.

import { Store } from './store.js';

export const WALLET_DEFAULTS = {
  maxBalance: 10_000_00, // ฿10,000
  minTopup: 20_00, // ฿20
  maxTopup: 5_000_00, // ฿5,000 per top-up
};

export class WalletError extends Error { constructor(code, message) { super(message); this.code = code; } }

export const toSatang = (baht) => Math.round(Number(baht) * 100);
export const toBaht = (satang) => satang / 100;

export class Wallets {
  constructor({ store = new Store(':memory:'), now = Date.now, ...limits } = {}) {
    this.store = store;
    this.now = now;
    this.limits = { ...WALLET_DEFAULTS, ...limits };
  }

  balance(userId) { return this.store.walletBalance(userId); }

  /** Add money. Idempotent: the same (type, ref) is applied once; a repeat returns the first entry. */
  credit(userId, satang, type, ref, note) {
    if (!Number.isInteger(satang) || satang <= 0) throw new WalletError(400, 'amount must be a positive number of satang');
    return this.store.transaction(() => {
      const existing = this.store.walletEntry(userId, type, ref);
      if (existing) return { balance: this.balance(userId), duplicate: true };
      return { balance: this.store.walletApply(userId, satang, type, ref, note, this.now()), duplicate: false };
    });
  }

  /** Take money. Refuses (402) when the balance is too low; idempotent like credit. */
  debit(userId, satang, type, ref, note) {
    if (!Number.isInteger(satang) || satang <= 0) throw new WalletError(400, 'amount must be a positive number of satang');
    return this.store.transaction(() => {
      if (this.store.walletEntry(userId, type, ref)) return { balance: this.balance(userId), duplicate: true };
      if (this.balance(userId) < satang) throw new WalletError(402, 'insufficient wallet balance');
      return { balance: this.store.walletApply(userId, -satang, type, ref, note, this.now()), duplicate: false };
    });
  }

  /** Can this user start a top-up of `satang` without going over the balance limit? */
  checkTopup(userId, satang) {
    const { minTopup, maxTopup, maxBalance } = this.limits;
    if (!Number.isInteger(satang) || satang < minTopup || satang > maxTopup) {
      throw new WalletError(400, `top-up must be between ${toBaht(minTopup)} and ${toBaht(maxTopup)} baht`);
    }
    if (this.balance(userId) + satang > maxBalance) throw new WalletError(409, `wallet balance cannot exceed ${toBaht(maxBalance)} baht`);
  }

  history(userId, limit = 50) {
    return this.store.walletEntries(userId, limit).map((e) => ({
      id: e.id, type: e.type, amount: toBaht(e.amount), balanceAfter: toBaht(e.balance_after), ref: e.ref, note: e.note, at: e.created_at,
    }));
  }

  summary(userId) {
    const { maxBalance, minTopup, maxTopup } = this.limits;
    return { balance: toBaht(this.balance(userId)), limits: { maxBalance: toBaht(maxBalance), minTopup: toBaht(minTopup), maxTopup: toBaht(maxTopup) } };
  }
}
