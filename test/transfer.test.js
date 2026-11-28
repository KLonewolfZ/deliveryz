import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallets, bangkokDayStart } from '../src/wallets.js';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { createServer } from '../src/server.js';
import { as, http } from './helpers.js';

const send = (w, from, to, satang, key) => w.transfer(from, to, satang, { key, fromLabel: from, toLabel: to });

test('a transfer moves money and never creates or loses any', () => {
  const w = new Wallets();
  w.credit('a', 1_000_00, 'topup', 't1');
  const r = send(w, 'a', 'b', 250_50, 'k1');
  assert.equal(w.balance('a'), 749_50);
  assert.equal(w.balance('b'), 250_50);
  assert.equal(w.balance('a') + w.balance('b'), 1_000_00, 'total unchanged');
  assert.equal(w.history('a')[0].type, 'transfer_out');
  assert.equal(w.history('b')[0].type, 'transfer_in');
  assert.equal(w.history('a')[0].ref, r.transfer.id);
  // same key again (double tap, retry after a timeout): nothing moves twice
  const again = send(w, 'a', 'b', 250_50, 'k1');
  assert.equal(again.duplicate, true);
  assert.equal(again.transfer.id, r.transfer.id);
  assert.equal(w.balance('b'), 250_50);
});

test('refusals leave both wallets untouched', () => {
  const w = new Wallets({ maxBalance: 1_000_00 });
  w.credit('a', 500_00, 'topup', 't1');
  w.credit('full', 900_00, 'topup', 't2');
  const before = () => [w.balance('a'), w.balance('b'), w.balance('full')];
  const start = before();
  assert.throws(() => send(w, 'a', 'a', 10_00, 'x1'), { code: 400 }, 'to yourself');
  assert.throws(() => send(w, 'a', 'b', 50, 'x2'), { code: 400 }, 'below ฿1');
  assert.throws(() => send(w, 'a', 'b', 600_00, 'x3'), { code: 402 }, 'more than the balance');
  assert.throws(() => send(w, 'a', 'full', 200_00, 'x4'), { code: 409 }, 'receiver would pass the balance limit');
  assert.throws(() => w.transfer('a', 'b', 10_00, {}), { code: 400 }, 'no idempotency key');
  assert.deepEqual(before(), start);
});

test('a failure in the middle of a transfer rolls everything back', () => {
  const w = new Wallets();
  w.credit('a', 500_00, 'topup', 't1');
  const real = w.store.walletApply.bind(w.store);
  let calls = 0;
  w.store.walletApply = (...args) => { if (++calls === 2) throw new Error('disk full'); return real(...args); }; // fail on the credit
  assert.throws(() => send(w, 'a', 'b', 100_00, 'k'), /disk full/);
  w.store.walletApply = real;
  assert.equal(w.balance('a'), 500_00, 'sender not debited');
  assert.equal(w.balance('b'), 0);
  assert.equal(w.getTransfer('k'), null);
  assert.equal(send(w, 'a', 'b', 100_00, 'k').duplicate, false, 'the same key can be retried after a failure');
});

test('daily limits reset at midnight Bangkok time', () => {
  const clock = { t: Date.UTC(2026, 10, 28, 10, 0) }; // 17:00 in Bangkok
  const w = new Wallets({ now: () => clock.t, dailyTransfer: 1_000_00, dailyTransferCount: 3 });
  w.credit('a', 5_000_00, 'topup', 't1');
  send(w, 'a', 'b', 600_00, 'k1');
  assert.throws(() => send(w, 'a', 'b', 500_00, 'k2'), { code: 429 }, '฿1,100 > ฿1,000 today');
  send(w, 'a', 'b', 100_00, 'k3'); send(w, 'a', 'b', 100_00, 'k4');
  assert.throws(() => send(w, 'a', 'b', 1_00, 'k5'), { code: 429 }, 'count limit');
  clock.t = Date.UTC(2026, 10, 28, 17, 1); // 00:01 next day in Bangkok
  assert.equal(bangkokDayStart(clock.t), Date.UTC(2026, 10, 28, 17, 0));
  send(w, 'a', 'b', 500_00, 'k6');
});

async function boot(path) {
  const store = path ? new Store(path) : null;
  const app = createServer({ batchWindowMs: 0 }, { auth: new Auth({ store }), store });
  const port = await app.listen(0);
  return { app, store, base: `http://localhost:${port}`, stop: async () => { await app.close(); store?.close(); } };
}

test('over HTTP: confirm the masked name, password every time, receipts only for the two people', async () => {
  const s = await boot();
  try {
    const A = as(s.app, 'customer', { name: 'สมชาย ใจดี', phone: '0811111111', password: 'alice-pass-1' });
    const B = as(s.app, 'customer', { name: 'มาลี มีสุข', phone: '0822222222' });
    const C = as(s.app, 'customer');
    as(s.app, 'rider', { phone: '0833333333' });
    s.app.wallets.credit(A.user.id, 1_000_00, 'topup', 'seed');
    const a = http(s.base, A.cookie);
    const who = await (await a.post('/api/wallet/recipient', { phone: '082-222-2222' })).json();
    assert.deepEqual(who, { name: 'มา*** มี***', phone: '082-xxx-2222' });
    assert.equal((await a.post('/api/wallet/recipient', { phone: '0899999990' })).status, 404);
    assert.equal((await a.post('/api/wallet/recipient', { phone: '0833333333' })).status, 404, 'riders are not wallet recipients');
    assert.equal((await a.post('/api/wallet/recipient', { phone: '0811111111' })).status, 400, 'not yourself');

    const body = { phone: '0822222222', amount: 120.5, note: 'ค่าข้าวเที่ยง', idempotencyKey: 'send-1' };
    assert.equal((await a.post('/api/wallet/transfers', { ...body, password: 'wrong' })).status, 401);
    const sent = await a.post('/api/wallet/transfers', { ...body, password: 'alice-pass-1' });
    assert.equal(sent.status, 201);
    const rc = await sent.json();
    assert.equal(rc.amount, 120.5);
    assert.equal(rc.balance, 879.5);
    assert.deepEqual(rc.counterparty, { name: 'มา*** มี***', phone: '082-xxx-2222' });
    const retry = await a.post('/api/wallet/transfers', { ...body, password: 'alice-pass-1' });
    assert.equal(retry.status, 200, 'same key: same transfer, no second payment');
    assert.equal((await retry.json()).id, rc.id);

    const bWallet = await (await http(s.base, B.cookie).get('/api/wallet')).json();
    assert.equal(bWallet.balance, 120.5);
    assert.match(bWallet.entries[0].note, /รับโอนจาก สม\*\*\* ใจ\*\*\* \(081-xxx-1111\) · ค่าข้าวเที่ยง/);
    assert.equal((await (await http(s.base, B.cookie).get(`/api/wallet/transfers/${rc.id}`)).json()).direction, 'in');
    assert.equal((await http(s.base, C.cookie).get(`/api/wallet/transfers/${rc.id}`)).status, 404, 'nobody else');
    assert.equal((await (await a.get('/api/wallet')).json()).sentToday.total, 120.5);

    const A2 = as(s.app, 'admin');
    const list = await (await http(s.base, A2.cookie).get('/api/admin/transfers')).json();
    assert.equal(list[0].from.phone, '0811111111', 'admins see both parties in full');
    assert.equal((await a.get('/api/admin/transfers')).status, 401);
  } finally { await s.stop(); }
});

test('over HTTP: recipient lookups are rate limited; 5 wrong passwords lock sending', async () => {
  const s = await boot();
  try {
    const A = as(s.app, 'customer', { password: 'alice-pass-1' });
    as(s.app, 'customer', { phone: '0822222222' });
    s.app.wallets.credit(A.user.id, 500_00, 'topup', 'seed');
    const a = http(s.base, A.cookie);
    let last;
    for (let i = 0; i < 21; i++) last = await a.post('/api/wallet/recipient', { phone: `08${String(10_000_000 + i)}` });
    assert.equal(last.status, 429);
    for (let i = 0; i < 5; i++) await a.post('/api/wallet/transfers', { phone: '0822222222', amount: 10, password: 'guess', idempotencyKey: `g${i}` });
    const locked = await a.post('/api/wallet/transfers', { phone: '0822222222', amount: 10, password: 'alice-pass-1', idempotencyKey: 'ok' });
    assert.equal(locked.status, 429, 'locked even with the right password');
    assert.equal(s.app.wallets.balance(A.user.id), 500_00);
  } finally { await s.stop(); }
});

test('transfers survive a restart', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 't-')), 'delivery.db');
  let s = await boot(path);
  const A = as(s.app, 'customer', { password: 'alice-pass-1' }), B = as(s.app, 'customer', { phone: '0822222222' });
  s.app.wallets.credit(A.user.id, 300_00, 'topup', 'seed');
  const rc = await (await http(s.base, A.cookie).post('/api/wallet/transfers', { phone: '0822222222', amount: 100, password: 'alice-pass-1', idempotencyKey: 'r1' })).json();
  await s.stop();
  s = await boot(path);
  try {
    assert.equal((await (await http(s.base, B.cookie).get('/api/wallet')).json()).balance, 100);
    assert.equal((await (await http(s.base, A.cookie).get(`/api/wallet/transfers/${rc.id}`)).json()).amount, 100);
    // the idempotency key is remembered across the restart too
    const again = await http(s.base, A.cookie).post('/api/wallet/transfers', { phone: '0822222222', amount: 100, password: 'alice-pass-1', idempotencyKey: 'r1' });
    assert.equal(again.status, 200);
    assert.equal(s.app.wallets.balance(A.user.id), 200_00);
  } finally { await s.stop(); }
});
