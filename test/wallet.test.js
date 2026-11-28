import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { Wallets } from '../src/wallets.js';
import { promptPayPayload, DEMO_PROMPTPAY_ID } from '../src/payments.js';
import { createServer } from '../src/server.js';
import { as, http, sleep } from './helpers.js';

const HOME = { lat: 13.7300, lng: 100.5400 };
const item = { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }] };

test('ledger: credits, debits, no overdraft, every entry applied once', () => {
  const w = new Wallets();
  assert.equal(w.balance('u').valueOf(), 0);
  w.credit('u', 500_00, 'topup', 't1');
  assert.equal(w.credit('u', 500_00, 'topup', 't1').duplicate, true, 'same top-up confirmed twice: credited once');
  w.debit('u', 120_50, 'order_payment', 'o1');
  assert.equal(w.balance('u'), 379_50);
  assert.throws(() => w.debit('u', 400_00, 'order_payment', 'o2'), { code: 402 });
  assert.equal(w.balance('u'), 379_50, 'refused debit leaves the balance alone');
  assert.throws(() => w.credit('u', 10.5, 'topup', 'x'), { code: 400 }, 'satang must be whole');
  // even a direct write cannot make the balance negative: the database CHECK refuses it
  assert.throws(() => w.store.transaction(() => w.store.walletApply('u', -999_99, 'bug', 'b1', null, Date.now())));
  assert.equal(w.balance('u'), 379_50);
  const h = w.history('u');
  assert.deepEqual(h.map((e) => [e.type, e.amount, e.balanceAfter]), [['order_payment', -120.5, 379.5], ['topup', 500, 500]]);
});

test('top-up limits: minimum, maximum per top-up, maximum balance', () => {
  const w = new Wallets();
  assert.throws(() => w.checkTopup('u', 10_00), { code: 400 });
  assert.throws(() => w.checkTopup('u', 6_000_00), { code: 400 });
  w.credit('u', 9_000_00, 'topup', 't1');
  assert.throws(() => w.checkTopup('u', 2_000_00), { code: 409 }, 'would exceed ฿10,000');
  w.checkTopup('u', 1_000_00);
});

async function boot(path, extra = {}) {
  const store = path ? new Store(path) : null;
  const app = createServer({ batchWindowMs: 0 }, { auth: new Auth({ store }), store, payments: { allowSimulate: true, webhookSecret: 'whsec', ...extra } });
  const port = await app.listen(0);
  return { app, store, base: `http://localhost:${port}`, stop: async () => { await app.close(); store?.close(); } };
}

test('pay an order from the wallet; short balance refused with nothing created; double tap charges once', async () => {
  const s = await boot();
  try {
    const C = as(s.app, 'customer');
    const me = http(s.base, C.cookie);
    const short = await me.post('/api/orders', { ...item, paymentMethod: 'wallet' });
    assert.equal(short.status, 402);
    assert.equal(s.app.dispatcher.orders.size, 0, 'no half-made order');
    s.app.wallets.credit(C.user.id, 500_00, 'topup', 'seed');
    const key = 'checkout-123';
    const first = await (await me.post('/api/orders', { ...item, paymentMethod: 'wallet', idempotencyKey: key })).json();
    const again = await (await me.post('/api/orders', { ...item, paymentMethod: 'wallet', idempotencyKey: key })).json();
    assert.equal(again.id, first.id, 'same key -> same order');
    assert.equal(s.app.dispatcher.orders.size, 1);
    const total = 50 + first.price.fee;
    const w = await (await me.get('/api/wallet')).json();
    assert.equal(w.balance, 500 - total, 'charged exactly once');
    assert.equal(first.payment.status, 'PAID');
    assert.notEqual(first.status, 'AWAITING_PAYMENT', 'released at once: no waiting for a transfer');
    assert.equal(w.entries[0].type, 'order_payment');
    // cancel -> instant refund to the wallet, and cancelling again does not refund twice
    assert.equal((await me.post(`/api/orders/${first.id}/cancel`)).status, 200);
    await me.post(`/api/orders/${first.id}/cancel`);
    const after = await (await me.get('/api/wallet')).json();
    assert.equal(after.balance, 500);
    assert.equal(after.entries.filter((e) => e.type === 'refund').length, 1);
    assert.equal(s.app.payments.forOrder(first.id).refundedTo, 'wallet');
    // another customer cannot read this wallet
    const other = as(s.app, 'customer');
    assert.equal((await (await http(s.base, other.cookie).get('/api/wallet')).json()).balance, 0);
  } finally { await s.stop(); }
});

test('top up by PromptPay: QR for the exact amount, webhook credits once, late money still credited', async () => {
  const s = await boot();
  try {
    const C = as(s.app, 'customer'), other = as(s.app, 'customer');
    const me = http(s.base, C.cookie);
    assert.equal((await me.post('/api/wallet/topups', { amount: 5 })).status, 400, 'below minimum');
    const t = await (await me.post('/api/wallet/topups', { amount: 300 })).json();
    assert.equal(t.kind, 'topup');
    assert.equal(t.qrPayload, promptPayPayload(DEMO_PROMPTPAY_ID, 300));
    assert.equal((await http(s.base, other.cookie).get(`/api/wallet/topups/${t.id}`)).status, 404, 'not visible to others');
    const png = await me.get(`/api/wallet/topups/${t.id}/qr.png`);
    assert.equal(png.headers.get('content-type'), 'image/png');

    const body = JSON.stringify({ ref: t.ref, amount: 300, status: 'paid', transactionId: 'TX9' });
    const sig = 'sha256=' + createHmac('sha256', 'whsec').update(body).digest('hex');
    const hook = () => fetch(`${s.base}/api/payments/webhook`, { method: 'POST', headers: { 'x-signature': sig, 'content-type': 'application/json' }, body });
    assert.equal((await hook()).status, 200);
    assert.equal((await hook()).status, 200, 'gateway retries are harmless');
    assert.equal((await (await me.get('/api/wallet')).json()).balance, 300);

    // a top-up whose QR expired, paid anyway: the money is credited, not lost
    const late = s.app.payments.createTopup(C.user.id, 100);
    late.expiresAt = Date.now() - 1;
    assert.equal((await (await me.get(`/api/wallet/topups/${late.id}`)).json()).status, 'EXPIRED');
    s.app.dispatcher.confirmPayment(late.id, { source: 'admin', amount: 100 });
    assert.equal((await (await me.get('/api/wallet')).json()).balance, 400);
  } finally { await s.stop(); }
});

test('admin can refund a PromptPay payment straight into the wallet', async () => {
  const s = await boot();
  try {
    const C = as(s.app, 'customer'), A = as(s.app, 'admin');
    const me = http(s.base, C.cookie);
    const o = await (await me.post('/api/orders', { ...item, paymentMethod: 'promptpay' })).json();
    await me.post(`/api/payments/${o.payment.id}/simulate-paid`);
    await me.post(`/api/orders/${o.id}/cancel`);
    const r = await (await http(s.base, A.cookie).post(`/api/admin/payments/${o.payment.id}/refund-to-wallet`)).json();
    assert.equal(r.status, 'REFUNDED');
    assert.equal(r.refundedTo, 'wallet');
    assert.equal((await (await me.get('/api/wallet')).json()).balance, o.payment.amount);
    assert.equal((await http(s.base, A.cookie).post(`/api/admin/payments/${o.payment.id}/refund-to-wallet`)).status, 409, 'not twice');
  } finally { await s.stop(); }
});

test('if saving the order fails, the wallet debit is rolled back too', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'w-')), 'delivery.db');
  const s = await boot(path);
  try {
    const C = as(s.app, 'customer');
    s.app.wallets.credit(C.user.id, 500_00, 'topup', 'seed');
    const real = s.store.saveOrder.bind(s.store);
    s.store.saveOrder = () => { throw new Error('disk full'); };
    const res = await http(s.base, C.cookie).post('/api/orders', { ...item, paymentMethod: 'wallet' });
    assert.equal(res.status, 400);
    s.store.saveOrder = real;
    assert.equal(s.app.wallets.balance(C.user.id), 500_00, 'money back in the wallet');
    assert.equal(s.app.dispatcher.orders.size, 0, 'no ghost order in memory');
  } finally { await s.stop(); }
});

test('wallet balance and history survive a restart', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'w-')), 'delivery.db');
  let s = await boot(path);
  const C = as(s.app, 'customer');
  const t = await (await http(s.base, C.cookie).post('/api/wallet/topups', { amount: 250 })).json();
  await http(s.base, C.cookie).post(`/api/wallet/topups/${t.id}/simulate-paid`);
  await http(s.base, C.cookie).post('/api/orders', { ...item, paymentMethod: 'wallet' });
  const before = await (await http(s.base, C.cookie).get('/api/wallet')).json();
  const pending = await (await http(s.base, C.cookie).post('/api/wallet/topups', { amount: 100 })).json();
  await s.stop();
  s = await boot(path);
  try {
    const after = await (await http(s.base, C.cookie).get('/api/wallet')).json();
    assert.equal(after.balance, before.balance);
    assert.deepEqual(after.entries, before.entries);
    // a QR shown before the restart can still be paid after it
    await http(s.base, C.cookie).post(`/api/wallet/topups/${pending.id}/simulate-paid`);
    assert.equal((await (await http(s.base, C.cookie).get('/api/wallet')).json()).balance, before.balance + 100);
  } finally { await s.stop(); await sleep(5); }
});
