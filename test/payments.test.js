import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { crc16, promptPayPayload, Payments, DEMO_PROMPTPAY_ID } from '../src/payments.js';
import { Dispatcher } from '../src/dispatcher.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http, next, sleep } from './helpers.js';

const reference = createRequire(import.meta.url)('promptpay-qr'); // widely used implementation, dev-only

test('CRC-16/CCITT-FALSE matches the standard check value', () => {
  assert.equal(crc16('123456789'), '29B1');
});

test('PromptPay QR payload is identical to the promptpay-qr reference for phones, ids and amounts', () => {
  for (const [id, amount] of [['0812345678', 251], ['0812345678', undefined], ['0899999999', 59.5], ['1234567890123', 1000], ['123456789012345', 12.34], [DEMO_PROMPTPAY_ID, 80]]) {
    assert.equal(promptPayPayload(id, amount), reference(id, amount != null ? { amount } : {}), `${id} ${amount}`);
  }
  assert.throws(() => promptPayPayload('12345', 10));
  assert.throws(() => promptPayPayload('0812345678', -5));
});

const SHOP = { lat: 13.7510, lng: 100.5410 };
const HOME = { lat: 13.7560, lng: 100.5350 };
const items = [{ name: 'ข้าวมันไก่', qty: 2, price: 50 }];

function setup(opts = {}) {
  const clock = { t: 1e12 };
  const d = new Dispatcher({ batchWindowMs: 0, offerTimeoutMs: 60_000, now: () => clock.t, payments: new Payments({ now: () => clock.t }), ...opts });
  d.updateRiderLocation('A', 13.7512, 100.5405);
  return { d, clock };
}

test('a PromptPay order is invisible to riders and kitchen until paid, then flows normally', () => {
  const { d } = setup();
  const offers = [], newOrders = [];
  d.on('offer', (o) => offers.push(o)); d.on('order:new', (o) => newOrders.push(o));
  d.registerMerchant('shop');
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, restaurantId: 'shop', items, customerId: 'c1', paymentMethod: 'promptpay' });
  assert.equal(o.status, 'AWAITING_PAYMENT');
  const pay = d.payments.forOrder(o.id);
  assert.equal(pay.amount, 100 + o.price.fee, 'food + delivery');
  assert.equal(pay.qrPayload, promptPayPayload(DEMO_PROMPTPAY_ID, pay.amount));
  assert.equal(d.merchantState('shop').orders.length, 0);
  assert.equal(newOrders.length + offers.length, 0);

  d.confirmPayment(pay.id, { source: 'test', amount: pay.amount });
  assert.equal(d.orders.get(o.id).status, 'PENDING_RESTAURANT');
  assert.equal(newOrders.length, 1, 'kitchen is told only now');
  assert.equal(d.payments.forOrder(o.id).status, 'PAID');
  assert.equal(d.confirmPayment(pay.id, { source: 'test' }).changed, false, 'idempotent');
  d.shutdown();
});

test('wrong amount is refused', () => {
  const { d } = setup();
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, items, customerId: 'c1', paymentMethod: 'promptpay' });
  const pay = d.payments.forOrder(o.id);
  assert.throws(() => d.confirmPayment(pay.id, { amount: pay.amount - 1 }), { code: 409 });
  assert.equal(pay.status, 'PENDING');
  d.shutdown();
});

test('an unpaid order is cancelled by the timer when the payment window closes', async () => {
  const d = new Dispatcher({ batchWindowMs: 0, payments: new Payments({ ttlMs: 30 }) });
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, items, customerId: 'c1', paymentMethod: 'promptpay' });
  assert.equal(d.orders.get(o.id).status, 'AWAITING_PAYMENT');
  await sleep(60);
  assert.equal(d.orders.get(o.id).status, 'CANCELLED');
  assert.equal(d.orders.get(o.id).cancelReason, 'payment_expired');
  assert.equal(d.payments.forOrder(o.id).status, 'EXPIRED');
  d.shutdown();
});

test('money that arrives after expiry is recorded for refund, not lost', () => {
  const { d } = setup();
  const o = d.createOrder({ pickup: SHOP, dropoff: HOME, items, customerId: 'c1', paymentMethod: 'promptpay' });
  const pay = d.payments.forOrder(o.id);
  d.orders.get(o.id).cancelReason = 'payment_expired'; d.cancelOrder(o.id);
  const r = d.confirmPayment(pay.id, { source: 'gateway', amount: pay.amount });
  assert.equal(r.late, true);
  assert.equal(pay.status, 'REFUND_PENDING');
  assert.equal(d.orders.get(o.id).status, 'CANCELLED', 'the order is not revived');
  d.shutdown();
});

test('cancellations after payment create a refund; cash orders are collected on delivery', () => {
  const { d } = setup();
  d.registerMerchant('shop');
  // customer cancels after paying
  const a = d.createOrder({ pickup: SHOP, dropoff: HOME, restaurantId: 'shop', items, customerId: 'c1', paymentMethod: 'promptpay' });
  d.confirmPayment(d.payments.forOrder(a.id).id, {});
  assert.ok(d.customerCancel(a.id, 'c1').ok);
  assert.equal(d.payments.forOrder(a.id).status, 'REFUND_PENDING');
  assert.equal(d.payments.forOrder(a.id).refundReason, 'customer_cancelled');
  // restaurant rejects after payment
  const b = d.createOrder({ pickup: SHOP, dropoff: HOME, restaurantId: 'shop', items, customerId: 'c1', paymentMethod: 'promptpay' });
  d.confirmPayment(d.payments.forOrder(b.id).id, {});
  d.merchantReject('shop', b.id, 'sold_out');
  assert.equal(d.payments.forOrder(b.id).refundReason, 'sold_out');
  d.payments.markRefunded(d.payments.forOrder(b.id).id, 'โอนคืนแล้ว');
  assert.equal(d.payments.forOrder(b.id).status, 'REFUNDED');
  // cancelling before paying costs nothing
  const c = d.createOrder({ pickup: SHOP, dropoff: HOME, items, customerId: 'c1', paymentMethod: 'promptpay' });
  assert.ok(d.customerCancel(c.id, 'c1').ok);
  assert.equal(d.payments.forOrder(c.id).status, 'CANCELLED');
  // cash
  const cash = d.createOrder({ pickup: SHOP, dropoff: HOME, items, customerId: 'c1' });
  assert.equal(d.payments.forOrder(cash.id).status, 'COLLECT_ON_DELIVERY');
  d.acceptOffer('A', d.orders.get(cash.id).jobId);
  d.advanceOrder('A', cash.id, 'PICKED_UP'); d.advanceOrder('A', cash.id, 'DELIVERED');
  assert.equal(d.payments.forOrder(cash.id).status, 'COLLECTED');
  d.shutdown();
});

test('over HTTP: QR for the owner only, demo simulation only in demo mode, signed webhook, admin refunds', async () => {
  const secret = 'whsec_test_123';
  const app = createServer({ batchWindowMs: 0 }, { payments: { webhookSecret: secret, allowSimulate: true } });
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const me = as(app, 'customer'), other = as(app, 'customer'), A = as(app, 'admin');
    const order = await (await http(base, me.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'promptpay' })).json();
    assert.equal(order.status, 'AWAITING_PAYMENT');
    const pid = order.payment.id;
    const view = await (await http(base, me.cookie).get(`/api/payments/${pid}`)).json();
    assert.equal(view.amount, 50 + order.price.fee);
    assert.equal(view.payee.demo, true);
    assert.equal(view.canSimulate, true);
    const svg = await http(base, me.cookie).get(`/api/payments/${pid}/qr.svg`);
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    assert.match(await svg.text(), /^<svg/);
    const png = await http(base, me.cookie).get(`/api/payments/${pid}/qr.png`);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await http(base, other.cookie).get(`/api/payments/${pid}`)).status, 404, 'another customer cannot see it');
    assert.equal((await http(base, other.cookie).post(`/api/payments/${pid}/simulate-paid`)).status, 404);

    // gateway webhook: wrong signature refused, right one releases the order
    const ws = wsAs(port, `role=customer&orderId=${order.id}`, me.cookie);
    await next(ws, 'order:update');
    const body = JSON.stringify({ ref: view.ref, amount: view.amount, status: 'paid', transactionId: 'TX-1' });
    const hook = (sig) => fetch(`${base}/api/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sig }, body });
    assert.equal((await hook('sha256=' + '0'.repeat(64))).status, 401);
    const paidMsg = next(ws, 'payment');
    assert.equal((await hook('sha256=' + createHmac('sha256', secret).update(body).digest('hex'))).status, 200);
    assert.equal((await paidMsg).status, 'PAID');
    assert.equal((await (await http(base, me.cookie).get(`/api/orders/${order.id}`)).json()).status !== 'AWAITING_PAYMENT', true);

    // customer cancels -> admin sees a refund to make and marks it done
    await http(base, me.cookie).post(`/api/orders/${order.id}/cancel`);
    const refunds = await (await http(base, A.cookie).get('/api/admin/payments?status=REFUND_PENDING')).json();
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].refundReason, 'customer_cancelled');
    assert.equal((await http(base, me.cookie).get('/api/admin/payments')).status, 401);
    assert.equal((await (await http(base, A.cookie).post(`/api/admin/payments/${pid}/refunded`, { note: 'โอนคืน 12:30' })).json()).status, 'REFUNDED');

    // second order: admin confirms by hand
    const o2 = await (await http(base, me.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'promptpay' })).json();
    assert.equal((await (await http(base, A.cookie).post(`/api/admin/payments/${o2.payment.id}/confirm`, {})).json()).status, 'PAID');
    ws.close();
  } finally { await app.close(); }

  // production mode: no simulation
  const prod = createServer({ batchWindowMs: 0 });
  const port2 = await prod.listen(0);
  try {
    const me = as(prod, 'customer');
    const o = await (await http(`http://localhost:${port2}`, me.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'promptpay' })).json();
    assert.equal((await http(`http://localhost:${port2}`, me.cookie).post(`/api/payments/${o.payment.id}/simulate-paid`)).status, 403);
    assert.equal((await fetch(`http://localhost:${port2}/api/payments/webhook`, { method: 'POST', body: '{}', headers: { 'x-signature': 'sha256=' + '0'.repeat(64) } })).status, 401, 'no secret configured: webhook disabled');
  } finally { await prod.close(); await sleep(5); }
});
