import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { Promotions, PromoError, promoLabel } from '../src/promotions.js';
import { createServer } from '../src/server.js';
import { as, http } from './helpers.js';

const setup = () => {
  const clock = { t: Date.UTC(2026, 10, 29, 5) };
  const store = new Store(':memory:');
  return { clock, store, promos: new Promotions({ store, now: () => clock.t }) };
};
const order = (o) => ({ customerId: 'c1', restaurantId: 'somtam-silom', subtotal: 200, fee: 40, firstOrder: false, ...o });

test('validation: kinds, values, codes are unique and normalised', () => {
  const { promos, store } = setup();
  assert.throws(() => promos.create('somtam-silom', { name: 'x', kind: 'percent', value: 95 }), { code: 400 });
  assert.throws(() => promos.create('somtam-silom', { name: 'x', kind: 'amount', value: 0 }), { code: 400 });
  assert.throws(() => promos.create('somtam-silom', { name: '', kind: 'amount', value: 10 }), { code: 400 });
  assert.throws(() => promos.create('somtam-silom', { name: 'x', kind: 'amount', value: 10, code: 'ab' }), { code: 400 }, 'too short');
  assert.throws(() => promos.create('somtam-silom', { name: 'x', kind: 'amount', value: 10, endsAt: Date.UTC(2020, 0, 1) }), { code: 400 }, 'already over');
  const p = promos.create('somtam-silom', { name: 'ลดเปิดร้าน', kind: 'amount', value: 20, code: ' hello 20 ' });
  assert.equal(p.code, 'HELLO20'); assert.equal(p.perCustomer, 1, 'codes: once per customer by default');
  assert.throws(() => promos.create('platform', { name: 'y', kind: 'amount', value: 5, code: 'Hello20' }), (e) => e instanceof PromoError && e.code === 409);
  assert.equal(store.promos().length, 1);
  assert.equal(promoLabel({ kind: 'percent', value: 10, maxDiscount: 50, minSubtotal: 150 }), 'ลด 10% สูงสุด ฿50 เมื่อสั่งครบ ฿150');
  assert.equal(promoLabel({ kind: 'free_delivery', value: null }), 'ส่งฟรี');
});

test('stacking: best restaurant discount + best platform discount, codes compete with automatic ones', () => {
  const { promos } = setup();
  promos.create('somtam-silom', { name: 'ลด 10%', kind: 'percent', value: 10, maxDiscount: 15 }); // ฿15 on ฿200 (capped)
  promos.create('somtam-silom', { name: 'ลด 30 ครบ 300', kind: 'amount', value: 30, minSubtotal: 300 });
  promos.create('somtam-silom', { name: 'โค้ดร้าน', kind: 'amount', value: 25, code: 'SHOP25' });
  promos.create('somtam-silom', { name: 'โค้ดเล็ก', kind: 'amount', value: 5, code: 'SHOP5' });
  promos.create('platform', { name: 'ส่งฟรี', kind: 'free_delivery' });
  promos.create('platform', { name: 'ลดค่าส่ง 10', kind: 'free_delivery', value: 10 });
  promos.create('platform', { name: 'แค่ร้านอื่น', kind: 'amount', value: 100, restaurants: ['coffee-asok'] });
  promos.create('dimsum-yaowarat', { name: 'ร้านอื่น', kind: 'amount', value: 100 });

  let ev = promos.evaluate(order());
  assert.deepEqual(ev.lines.map((l) => [l.name, l.funder, l.appliesTo, l.amount]), [['ลด 10%', 'restaurant', 'food', 15], ['ส่งฟรี', 'platform', 'delivery', 40]]);
  assert.equal(ev.total, 55);

  ev = promos.evaluate(order({ code: 'shop25' }));
  assert.equal(ev.lines[0].name, 'โค้ดร้าน'); assert.equal(ev.lines[0].code, 'SHOP25'); assert.deepEqual(ev.code, { code: 'SHOP25', ok: true, message: 'ใช้โค้ด SHOP25 แล้ว' });
  ev = promos.evaluate(order({ code: 'SHOP5' }));
  assert.equal(ev.lines[0].name, 'ลด 10%', 'automatic is bigger'); assert.equal(ev.code.better, true);
  ev = promos.evaluate(order({ subtotal: 300 }));
  assert.equal(ev.lines[0].name, 'ลด 30 ครบ 300');
  assert.match(promos.evaluate(order({ code: 'NOPE99' })).code.message, /ไม่พบโค้ด/);
  assert.equal(promos.evaluate(order({ restaurantId: 'khaoman-pratunam' })).lines.map((l) => l.name).join(), 'ส่งฟรี', 'only platform promos apply elsewhere');
});

test('caps: food discounts never exceed the food, delivery never exceeds the fee', () => {
  const { promos } = setup();
  promos.create('somtam-silom', { name: 'ลด 100', kind: 'amount', value: 100 });
  promos.create('platform', { name: 'ลด 80', kind: 'amount', value: 80 });
  const ev = promos.evaluate(order({ subtotal: 120, fee: 30 }));
  assert.deepEqual(ev.lines.map((l) => l.amount), [100, 20]);
  assert.equal(ev.total, 120);
});

test('conditions: dates, pause, first order, total budget and per-customer limits; cancelled orders give uses back', () => {
  const { promos, clock } = setup();
  const day = 24 * 3600_000;
  const later = promos.create('platform', { name: 'พรุ่งนี้', kind: 'amount', value: 10, startsAt: clock.t + day, endsAt: clock.t + 2 * day });
  promos.create('platform', { name: 'ออเดอร์แรก', kind: 'amount', value: 50, code: 'WELCOME50', firstOrderOnly: true });
  const budget = promos.create('somtam-silom', { name: 'งบจำกัด', kind: 'amount', value: 20, totalLimit: 2, perCustomer: 1 });

  assert.equal(promos.view(later).state, 'SCHEDULED');
  assert.match(promos.evaluate(order({ code: 'WELCOME50' })).code.message, /ออเดอร์แรก/);
  assert.equal(promos.evaluate(order({ code: 'WELCOME50', firstOrder: true })).code.ok, true);

  const ev1 = promos.evaluate(order());
  assert.equal(ev1.lines[0].promoId, budget.id);
  promos.redeem('o1', 'c1', ev1);
  assert.equal(promos.evaluate(order()).lines.length, 0, 'c1 used their one go');
  promos.redeem('o2', 'c2', promos.evaluate(order({ customerId: 'c2' })));
  assert.equal(promos.view(promos.store.promo(budget.id)).state, 'USED_UP');
  assert.equal(promos.evaluate(order({ customerId: 'c3' })).lines.length, 0, 'budget spent');
  // racing for the last use: the check at redeem time refuses
  assert.throws(() => promos.redeem('o3', 'c3', ev1), { code: 409 });

  promos.release('o1');
  assert.equal(promos.evaluate(order({ customerId: 'c3' })).lines[0].promoId, budget.id, 'cancelled order freed a use');
  assert.equal(promos.view(promos.store.promo(budget.id)).uses, 1);

  clock.t += day;
  assert.equal(promos.evaluate(order({ customerId: 'c9', restaurantId: 'khaoman-pratunam' })).lines[0].name, 'พรุ่งนี้');
  promos.update(later.id, 'platform', { active: false });
  assert.equal(promos.evaluate(order({ customerId: 'c9', restaurantId: 'khaoman-pratunam' })).lines.length, 0);
  assert.throws(() => promos.update(later.id, 'somtam-silom', { active: true }), { code: 404 }, 'a restaurant cannot touch platform promotions');
  clock.t += 2 * day;
  assert.equal(promos.view(promos.store.promo(later.id)).state, 'PAUSED');
  assert.equal(promos.update(later.id, '*', { active: true }).state, 'ENDED');
});

async function boot() {
  const store = new Store(':memory:');
  const app = createServer({ batchWindowMs: 0 }, { auth: new Auth({ store }), store, payments: { allowSimulate: true } });
  const port = await app.listen(0);
  return { app, store, base: `http://localhost:${port}`, stop: async () => { await app.close(); store.close(); } };
}
const dropoff = { lat: 13.7400, lng: 100.5300 };
const items = [{ id: 'st1', qty: 2 }, { id: 'st5', qty: 1 }]; // ฿110

test('over HTTP: restaurants and admins manage their own promotions; checkout, order, payment and cancel use them', async () => {
  const s = await boot();
  try {
    const shop = http(s.base, as(s.app, 'merchant', { restaurantId: 'somtam-silom' }).cookie);
    const other = http(s.base, as(s.app, 'merchant', { restaurantId: 'dimsum-yaowarat' }).cookie);
    const admin = http(s.base, as(s.app, 'admin').cookie);
    const me = as(s.app, 'customer');
    const c = http(s.base, me.cookie);

    const p1 = await (await shop.post('/api/merchant/promotions', { name: 'ลด 20 บาท', kind: 'amount', value: 20, code: 'SOMTAM20', public: true })).json();
    assert.equal(p1.owner, 'somtam-silom'); assert.equal(p1.funder, 'restaurant');
    assert.equal((await other.post(`/api/merchant/promotions/${p1.id}`, { active: false })).status, 404, "not another shop's promotion");
    assert.equal((await c.post('/api/merchant/promotions', { name: 'x', kind: 'amount', value: 99 })).status, 401);
    const welcome = await (await admin.post('/api/admin/promotions', { name: 'ส่งฟรีออเดอร์แรก', kind: 'free_delivery', firstOrderOnly: true })).json();
    assert.equal(welcome.owner, 'platform');
    assert.equal((await (await admin.get('/api/admin/promotions')).json()).length, 2, 'admins see every promotion');
    assert.equal((await (await shop.get('/api/merchant/promotions')).json()).length, 1, 'shops see their own');

    const list = await (await fetch(`${s.base}/api/restaurants`)).json();
    assert.deepEqual(list.find((r) => r.id === 'somtam-silom').promos.map((x) => x.label).sort(), ['ลด ฿20', 'ส่งฟรี']);
    assert.deepEqual(list.find((r) => r.id === 'dimsum-yaowarat').promos.map((x) => x.label), ['ส่งฟรี']);

    const pv = await (await c.post('/api/promotions/preview', { restaurantId: 'somtam-silom', items, dropoff, code: 'somtam20' })).json();
    assert.equal(pv.subtotal, 110); assert.equal(pv.discount.code.ok, true);
    assert.deepEqual(pv.discount.lines.map((l) => [l.funder, l.amount]), [['restaurant', 20], ['platform', pv.fee]]);
    assert.equal(pv.total, 90, 'food 110 - 20, delivery free');

    // order with the code, paid from the wallet: charged the discounted total
    s.app.wallets.credit(me.user.id, 500_00, 'topup', 'seed');
    const o = await (await c.post('/api/orders', { restaurantId: 'somtam-silom', items, dropoff, quoteId: pv.quoteId, promoCode: 'SOMTAM20', paymentMethod: 'wallet' })).json();
    assert.equal(o.total, 90); assert.equal(o.payment.amount, 90); assert.equal(o.discount.total, 20 + pv.fee);
    assert.equal((await (await c.get('/api/wallet')).json()).balance, 410);

    // second order: the code was once per customer, the welcome promo was first-order only
    const again = await c.post('/api/orders', { restaurantId: 'somtam-silom', items, dropoff, promoCode: 'SOMTAM20', paymentMethod: 'wallet' });
    assert.equal(again.status, 409); assert.match((await again.json()).error, /SOMTAM20.*ครบ 1 ครั้ง/);
    assert.equal((await (await c.get('/api/wallet')).json()).balance, 410, 'nothing charged for the refused order');

    // cancel the first order: money back to the wallet, both uses back
    assert.equal((await c.post(`/api/orders/${o.id}/cancel`)).status, 200);
    assert.equal((await (await c.get('/api/wallet')).json()).balance, 500);
    assert.equal(s.store.promoStats(p1.id).uses, 0);
    const pv2 = await (await c.post('/api/promotions/preview', { restaurantId: 'somtam-silom', items, dropoff, code: 'SOMTAM20' })).json();
    assert.equal(pv2.discount.code.ok, true); assert.equal(pv2.discount.lines.length, 2, 'first order again: nothing went ahead');

    // a 100% covered order needs no payment
    await shop.post('/api/merchant/promotions', { name: 'ลดเต็ม', kind: 'amount', value: 500, code: 'FREEFOOD' }); // + platform free delivery
    const free = await (await c.post('/api/orders', { restaurantId: 'somtam-silom', items, dropoff, promoCode: 'FREEFOOD', paymentMethod: 'promptpay' })).json();
    assert.equal(free.total, 0); assert.equal(free.payment.method, 'promo'); assert.equal(free.payment.status, 'PAID');
    assert.notEqual(free.status, 'AWAITING_PAYMENT', 'goes straight to the restaurant');

    // admin pauses an abused code
    await admin.post(`/api/admin/promotions/${p1.id}`, { active: false });
    assert.match((await (await c.post('/api/promotions/preview', { restaurantId: 'somtam-silom', items, dropoff, code: 'SOMTAM20' })).json()).discount.code.message, /ปิดอยู่/);
  } finally { await s.stop(); }
});
