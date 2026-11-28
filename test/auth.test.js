import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth, normalizePhone } from '../src/auth.js';
import { Store } from '../src/store.js';
import { createServer } from '../src/server.js';
import { RESTAURANTS } from '../src/restaurants.js';
import { as, wsAs, http, next, closed, sleep } from './helpers.js';

test('phone numbers are normalised; bad ones refused', () => {
  assert.equal(normalizePhone('081-234-5678'), '0812345678');
  assert.equal(normalizePhone('+66 81 234 5678'), '0812345678');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizePhone('Admin'), 'admin');
});

test('passwords are never stored in plain text; users and sessions survive a restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'auth-')), 'delivery.db');
  const store = new Store(path);
  const a = new Auth({ store });
  a.createUser({ role: 'customer', phone: '0811111111', password: 'correct-horse', name: 'ก' });
  const { token } = a.login({ role: 'customer', phone: '0811111111', password: 'correct-horse' });
  store.close();
  const file = readFileSync(path).toString('latin1') + (() => { try { return readFileSync(`${path}-wal`).toString('latin1'); } catch { return ''; } })();
  assert.ok(!file.includes('correct-horse'), 'no plain password on disk');
  assert.ok(!file.includes(token), 'no raw session token on disk');
  assert.equal(statSync(path).mode & 0o077, 0, 'database readable by owner only');
  const b = new Auth({ store: new Store(path) });
  assert.equal(b.verify(token, 'customer')?.phone, '0811111111');
  assert.equal(b.verify(token, 'rider'), null, 'a customer session is not a rider session');
});

test('accounts from the old users.json file are imported once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-'));
  const old = new Auth();
  const u = old.createUser({ role: 'rider', phone: '0822222222', password: 'old-password', name: 'เก่า', riderCode: 'RD7777' });
  writeFileSync(join(dir, 'users.json'), JSON.stringify({ users: [u], sessions: [] }));
  const a = new Auth({ store: new Store(join(dir, 'delivery.db')) });
  assert.equal(a.importLegacyFile(join(dir, 'users.json')), 1);
  assert.equal(a.importLegacyFile(join(dir, 'users.json')), 0, 'file renamed, not imported twice');
  assert.ok(a.login({ role: 'rider', phone: '0822222222', password: 'old-password' }));
  assert.ok(existsSync(join(dir, 'users.json.imported')));
});

test('validation: short password, duplicate phone, merchant without restaurant', () => {
  const a = new Auth();
  assert.throws(() => a.createUser({ role: 'customer', phone: '0811111111', password: 'short', name: 'x' }), { code: 400 });
  a.createUser({ role: 'customer', phone: '0811111111', password: 'long-enough', name: 'x' });
  assert.throws(() => a.createUser({ role: 'customer', phone: '081 111 1111', password: 'long-enough', name: 'y' }), { code: 409 });
  a.createUser({ role: 'rider', phone: '0811111111', password: 'long-enough', name: 'x' }); // same phone, other role: fine
  assert.throws(() => a.createUser({ role: 'merchant', phone: '0822222222', password: 'long-enough', name: 'x' }), { code: 400 });
  assert.throws(() => a.signup({ role: 'admin', phone: '0833333333', password: 'long-enough', name: 'x' }), { code: 403 });
});

test('wrong password and unknown phone look the same; 5 failures lock the account', () => {
  const a = new Auth();
  a.createUser({ role: 'customer', phone: '0811111111', password: 'long-enough', name: 'x' });
  const e1 = (() => { try { a.login({ role: 'customer', phone: '0811111111', password: 'nope' }, 'ip1'); } catch (e) { return e; } })();
  const e2 = (() => { try { a.login({ role: 'customer', phone: '0899999998', password: 'nope' }, 'ip2'); } catch (e) { return e; } })();
  assert.equal(e1.code, 401); assert.equal(e2.code, 401); assert.equal(e1.message, e2.message);
  for (let i = 0; i < 4; i++) assert.throws(() => a.login({ role: 'customer', phone: '0811111111', password: 'nope' }, `ip-${i}`), { code: 401 });
  assert.throws(() => a.login({ role: 'customer', phone: '0811111111', password: 'long-enough' }, 'ip-ok'), { code: 429 }, 'locked even with the right password');
});

test('demo seeding: admin with generated password, one account per restaurant, simulator riders; idempotent', () => {
  const a = new Auth();
  const pw = a.seedDemo({ restaurants: RESTAURANTS, simRiders: 3 });
  assert.ok(pw && pw.length >= 12);
  assert.ok(a.login({ role: 'admin', phone: 'admin', password: pw }));
  assert.equal(a.list('merchant').length, RESTAURANTS.length);
  assert.deepEqual(a.list('rider').map((u) => u.riderCode).sort(), ['RD0001', 'SIM01', 'SIM02', 'SIM03']);
  assert.equal(a.seedDemo({ restaurants: RESTAURANTS, simRiders: 3 }), null, 'second run creates nothing');
  const prod = new Auth();
  prod.seedDemo({ demo: false, adminPassword: 'chosen-admin-pass' });
  assert.equal(prod.users.size, 1, 'DEMO=0: only the admin account');
});

test('HTTP: customer signs up and is logged in; cookie is HttpOnly + SameSite; logout ends the session', async () => {
  const app = createServer();
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const res = await http(base).post('/api/auth/signup', { role: 'customer', phone: '0861234567', password: 'my-password', name: 'สมชาย' });
    assert.equal(res.status, 201);
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /^sid_customer=[\w-]{40,};/);
    assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Lax/);
    const cookie = setCookie.split(';')[0];
    const me = await (await http(base, cookie).get('/api/auth/me?role=customer')).json();
    assert.equal(me.user.name, 'สมชาย');
    assert.equal(me.user.hash, undefined, 'no password hash leaves the server');
    assert.equal((await (await http(base, cookie).get('/api/auth/me?role=rider')).json()).user, null);
    await http(base, cookie).post('/api/auth/logout', { role: 'customer' });
    assert.equal((await (await http(base, cookie).get('/api/auth/me?role=customer')).json()).user, null);
  } finally { await app.close(); }
});

test('HTTP: riders wait for admin approval; a rejected rider is cut off', async () => {
  const app = createServer();
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const sign = await http(base).post('/api/auth/signup', { role: 'rider', phone: '0871234567', password: 'rider-pass', name: 'ไรเดอร์ใหม่', vehiclePlate: '1กข 9999' });
    assert.equal(sign.status, 201);
    assert.equal(sign.headers.get('set-cookie'), null, 'no session before approval');
    const login = () => http(base).post('/api/auth/login', { role: 'rider', phone: '0871234567', password: 'rider-pass' });
    const pending = await login();
    assert.equal(pending.status, 403);
    assert.equal((await pending.json()).field, 'pending');

    const C = as(app, 'customer'), A = as(app, 'admin');
    assert.equal((await http(base, C.cookie).get('/api/admin/riders?status=pending')).status, 401, 'customers are not admins');
    const list = await (await http(base, A.cookie).get('/api/admin/riders?status=pending')).json();
    assert.equal(list.length, 1);
    await http(base, A.cookie).post(`/api/admin/riders/${list[0].id}/approve`);
    const ok = await login();
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const ws = wsAs(port, 'role=rider', cookie);
    const st = await next(ws, 'rider:state');
    assert.equal(st.rider, null); // no activity yet, but connected as this rider
    const gone = closed(ws);
    await http(base, A.cookie).post(`/api/admin/riders/${list[0].id}/reject`);
    assert.equal(await gone, 4003, 'rejecting disconnects the rider');
    assert.equal((await login()).status, 403);
  } finally { await app.close(); }
});

test('HTTP: every protected door is closed without the right session', async () => {
  const app = createServer();
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const C = as(app, 'customer'), R = as(app, 'rider'), M = as(app, 'merchant', { restaurantId: 'somtam-silom' });
    for (const [method, path, who] of [['get', '/api/state', C], ['post', '/api/flush', R], ['post', '/api/pricing', M],
      ['get', '/api/admin/riders', C], ['post', '/api/orders', R], ['get', '/api/me/orders', M], ['get', '/api/riders/me', C]]) {
      assert.equal((await http(base, who.cookie)[method](path, {})).status, 401, `${method} ${path}`);
    }
    for (const [query, cookie] of [['role=ops', C.cookie], ['role=rider', C.cookie], ['role=merchant', R.cookie], ['role=rider', undefined]]) {
      assert.equal(await closed(wsAs(port, query, cookie)), 4401, query);
    }
    // public endpoints stay public
    for (const path of ['/api/restaurants', '/api/pricing', '/api/rating-tags', '/api/restaurants/somtam-silom/reviews']) {
      assert.equal((await http(base).get(path)).status, 200, path);
    }
  } finally { await app.close(); }
});

test('HTTP: cross-site requests are refused (CSRF and WebSocket hijacking)', async () => {
  const app = createServer();
  const port = await app.listen(0);
  try {
    const C = as(app, 'customer');
    const res = await fetch(`http://localhost:${port}/api/orders/x/cancel`, { method: 'POST',
      headers: { cookie: C.cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://localhost:${port}/ws?role=customer&orderId=x`, { headers: { cookie: C.cookie, origin: 'https://evil.example' } });
    const err = await new Promise((r) => ws.once('error', r));
    assert.match(err.message, /401/);
    await sleep(10);
  } finally { await app.close(); }
});
