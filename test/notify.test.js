import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import webpush from 'web-push';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { Notifier } from '../src/notify.js';
import { createServer } from '../src/server.js';
import { as, wsAs, http as client, next, sleep } from './helpers.js';

const ece = createRequire(import.meta.url)('http_ece'); // what the browser does: decrypt the push message

/** A fake browser push service on localhost that records what it receives. */
async function fakePushService(status = 201) {
  const received = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(srv.status ?? status); res.end(); });
  });
  await new Promise((r) => srv.listen(0, r));
  srv.status = status;
  return { srv, received, origin: `http://localhost:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
}
/** A "phone": its push keys and a subscription pointing at the fake service. */
function device(origin, id = crypto.randomUUID()) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, subscription: { endpoint: `${origin}/push/${id}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
           decrypt: (body) => JSON.parse(ece.decrypt(body, { version: 'aes128gcm', privateKey: ecdh, authSecret: auth }).toString()) };
}
/** Same request the web-push library would send over HTTPS, delivered over HTTP to the fake service. */
const sendViaHttp = (notifier) => async (sub, payload) => {
  const d = webpush.generateRequestDetails(sub, payload, { TTL: 60, vapidDetails: { subject: 'mailto:ops@example.com', publicKey: notifier.vapid.publicKey, privateKey: notifier.vapid.privateKey } });
  const res = await fetch(d.endpoint, { method: 'POST', headers: d.headers, body: d.body });
  if (res.status >= 400) throw Object.assign(new Error('push failed'), { statusCode: res.status });
};

test('inbox: saved once per event, unread count, mark read', () => {
  const n = new Notifier({ store: new Store() });
  assert.ok(n.notify('u', { type: 'transfer_in', title: 'a', body: 'b', dedupe: 'transfer_in:t1' }));
  assert.equal(n.notify('u', { type: 'transfer_in', title: 'a', body: 'b', dedupe: 'transfer_in:t1' }), null, 'same event twice: one notification');
  n.notify('u', { type: 'topup', title: 'c', body: 'd', dedupe: 'topup:x' });
  assert.equal(n.list('u').unread, 2);
  assert.equal(n.list('someone-else').items.length, 0);
  const [latest] = n.list('u').items;
  assert.equal(n.markRead('u', latest.id), 1);
  assert.equal(n.markRead('u'), 0);
});

test('push subscriptions: only real push services are accepted (no SSRF)', () => {
  const n = new Notifier({ store: new Store() });
  const keys = { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) };
  assert.equal(n.subscribe('u', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }), true);
  assert.equal(n.subscribe('u', { endpoint: 'https://web.push.apple.com/QGuQ', keys }), true);
  assert.equal(n.subscribe('u', { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/x', keys }), true);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/latest/meta-data', 'http://localhost:3000/api/flush',
                     'https://fcm.googleapis.com.evil.example/x', 'https://internal.service/push', 'not a url']) {
    assert.equal(n.subscribe('u', { endpoint: bad, keys }), false, bad);
  }
});

test('push keys are made once and survive a restart (existing phones keep working)', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'n-')), 'delivery.db');
  const a = new Notifier({ store: new Store(path) });
  const key = a.publicKey; a.store.close();
  assert.equal(new Notifier({ store: new Store(path) }).publicKey, key);
});

test('money in: the receiver gets a live event, a push their phone can decrypt, and an inbox entry; the sender gets nothing', async () => {
  const push = await fakePushService();
  const app = createServer({ batchWindowMs: 0 }, { notify: { extraPushOrigins: [push.origin] } });
  app.notifier.sendPush = sendViaHttp(app.notifier);
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const A = as(app, 'customer', { name: 'สมชาย ใจดี', phone: '0811111111', password: 'alice-pass-1' });
    const B = as(app, 'customer', { name: 'มาลี มีสุข', phone: '0822222222' });
    app.wallets.credit(A.user.id, 1_000_00, 'topup', 'seed');
    const phone = device(push.origin);
    assert.equal((await client(base, B.cookie).post('/api/push/subscriptions', { subscription: phone.subscription })).status, 201);
    const bInbox = wsAs(port, 'role=customer', B.cookie);
    assert.equal((await next(bInbox, 'inbox')).unread, 0);
    const aInbox = wsAs(port, 'role=customer', A.cookie);
    await next(aInbox, 'inbox');
    let senderNotified = false;
    aInbox.on('message', (raw) => { if (JSON.parse(raw).type === 'notification') senderNotified = true; });

    const live = next(bInbox, 'notification');
    const sent = await (await client(base, A.cookie).post('/api/wallet/transfers', { phone: '0822222222', amount: 120.5, note: 'ค่าข้าว', password: 'alice-pass-1', idempotencyKey: 'k1' })).json();
    const ev = await live;
    assert.equal(ev.notification.title, 'ได้รับเงินโอน ฿120.50');
    assert.equal(ev.notification.body, 'จาก สม*** ใจ*** (081-xxx-1111) · ค่าข้าว');
    assert.equal(ev.notification.url, `/customer/#/wallet/transfer/${sent.id}`);
    assert.equal(ev.unread, 1);

    await app.notifier.flush();
    assert.equal(push.received.length, 1, 'one push to the one phone');
    const msg = push.received[0];
    assert.equal(msg.headers['content-encoding'], 'aes128gcm');
    assert.match(msg.headers.authorization, /^vapid t=.+, k=/);
    const shown = phone.decrypt(msg.body);
    assert.equal(shown.title, 'ได้รับเงินโอน ฿120.50');
    assert.equal(shown.url, `/customer/#/wallet/transfer/${sent.id}`);

    // retrying the same transfer (same key) does not notify again
    await client(base, A.cookie).post('/api/wallet/transfers', { phone: '0822222222', amount: 120.5, password: 'alice-pass-1', idempotencyKey: 'k1' });
    await app.notifier.flush(); await sleep(30);
    assert.equal(push.received.length, 1);
    assert.equal(senderNotified, false, 'the sender is not notified');

    const inbox = await (await client(base, B.cookie).get('/api/notifications')).json();
    assert.equal(inbox.items.length, 1);
    assert.equal((await (await client(base, B.cookie).post('/api/notifications/read', {})).json()).unread, 0);
    assert.equal((await (await client(base, A.cookie).get('/api/notifications')).json()).items.length, 0, 'inboxes are private');
    bInbox.close(); aInbox.close();
  } finally { await app.close(); await push.close(); }
});

test('top-ups and wallet refunds notify too; a dead phone subscription is removed', async () => {
  const push = await fakePushService(410); // "this subscription is gone"
  const app = createServer({ batchWindowMs: 0 }, { payments: { allowSimulate: true }, notify: { extraPushOrigins: [push.origin] } });
  app.notifier.sendPush = sendViaHttp(app.notifier);
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const C = as(app, 'customer');
    const me = client(base, C.cookie);
    await me.post('/api/push/subscriptions', { subscription: device(push.origin).subscription });
    const t = await (await me.post('/api/wallet/topups', { amount: 300 })).json();
    await me.post(`/api/wallet/topups/${t.id}/simulate-paid`);
    const o = await (await me.post('/api/orders', { restaurantId: 'somtam-silom', dropoff: { lat: 13.73, lng: 100.54 }, items: [{ id: 'st1', qty: 1 }], paymentMethod: 'wallet' })).json();
    await me.post(`/api/orders/${o.id}/cancel`);
    await app.notifier.flush();
    const titles = (await (await me.get('/api/notifications')).json()).items.map((n) => n.title);
    assert.deepEqual(titles, [`ได้รับเงินคืน ฿${50 + o.price.fee}`, 'เติมเงินสำเร็จ ฿300']);
    assert.equal(app.notifier.store.pushSubscriptions(C.user.id).length, 0, '410 -> subscription deleted');
  } finally { await app.close(); await push.close(); }
});

test('notifications persist across a restart', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'n-')), 'delivery.db');
  let store = new Store(path);
  let app = createServer({}, { auth: new Auth({ store }), store });
  const C = as(app, 'customer');
  app.notifier.notify(C.user.id, { type: 'transfer_in', title: 'ได้รับเงินโอน ฿10', body: 'x', dedupe: 'transfer_in:z' });
  await app.close(); store.close();
  store = new Store(path);
  app = createServer({}, { auth: new Auth({ store }), store });
  try {
    assert.equal(app.notifier.list(C.user.id).unread, 1);
    assert.equal(app.notifier.notify(C.user.id, { type: 'transfer_in', title: 'x', body: 'x', dedupe: 'transfer_in:z' }), null, 'still deduplicated');
  } finally { await app.close(); store.close(); }
});
