import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { as, wsAs, next, sleep } from './helpers.js';
import { Dispatcher } from '../src/dispatcher.js';

const SHOP = { lat: 13.7466, lng: 100.5347 };
const N1 = { lat: 13.7560, lng: 100.5350 }, N2 = { lat: 13.7650, lng: 100.5355 };

test('rider earns the sum of delivered orders and gets a history entry', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const a = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'ร้าน' });
  const b = d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'ร้าน' });
  const [job] = d.flush();
  assert.ok(d.riderState('A').offer, 'offer is visible in rider state');
  d.acceptOffer('A', job.id);
  assert.equal(d.riderState('A').job.id, job.id);
  for (const o of [a, b]) { d.advanceOrder('A', o.id, 'PICKED_UP'); d.advanceOrder('A', o.id, 'DELIVERED'); }
  const st = d.riderState('A');
  assert.equal(st.job, null);
  assert.equal(st.rider.earnings, a.price.riderPay + b.price.riderPay);
  assert.deepEqual({ ...st.rider.completed[0], at: 0 }, { jobId: job.id, restaurant: 'ร้าน', orders: 2, pay: st.rider.earnings, at: 0 });
  d.shutdown();
});

test('a cancelled order in a batch is not paid', () => {
  const d = new Dispatcher({ batchWindowMs: 60_000, offerTimeoutMs: 60_000 });
  d.updateRiderLocation('A', 13.7470, 100.5350);
  const a = d.createOrder({ pickup: SHOP, dropoff: N1, restaurant: 'x' });
  const b = d.createOrder({ pickup: SHOP, dropoff: N2, restaurant: 'x' });
  const [job] = d.flush();
  d.acceptOffer('A', job.id);
  d.cancelOrder(a.id);
  d.advanceOrder('A', b.id, 'PICKED_UP'); d.advanceOrder('A', b.id, 'DELIVERED');
  assert.equal(d.riderState('A').rider.earnings, b.price.riderPay);
  d.shutdown();
});

test('reconnecting rider app gets its pending offer back, with remaining time', async () => {
  const app = createServer({ batchWindowMs: 0, offerTimeoutMs: 5_000 });
  const port = await app.listen(0);
  try {
    const R = as(app, 'rider', { riderCode: 'ME' });
    const ws = wsAs(port, 'role=rider', R.cookie);
    await next(ws, 'rider:state');
    ws.send(JSON.stringify({ type: 'location', lat: 13.7470, lng: 100.5350 }));
    await sleep(30);
    const offerP = next(ws, 'offer');
    app.dispatcher.createOrder({ pickup: SHOP, dropoff: N1 });
    const offer = await offerP;
    assert.equal(offer.timeoutMs, 5_000);

    // Signal drops: the old socket is replaced by a new one before the server notices.
    const ws2 = wsAs(port, 'role=rider', R.cookie);
    const st = await next(ws2, 'rider:state');
    assert.equal(st.offer.job.id, offer.job.id);
    assert.ok(st.offer.timeoutMs > 0 && st.offer.timeoutMs <= 5_000);

    const assigned = next(ws2, 'rider:state');
    ws2.send(JSON.stringify({ type: 'accept', jobId: offer.job.id }));
    assert.equal((await assigned).job.id, offer.job.id);
    ws.close(); ws2.close();
  } finally { await app.close(); }
});

test('offline switch takes the rider out of dispatch', async () => {
  const app = createServer({ batchWindowMs: 0 });
  const port = await app.listen(0);
  try {
    const R = as(app, 'rider');
    const ws = wsAs(port, 'role=rider', R.cookie);
    await next(ws, 'rider:state');
    ws.send(JSON.stringify({ type: 'location', lat: 13.7470, lng: 100.5350 }));
    await sleep(30);
    ws.send(JSON.stringify({ type: 'offline' }));
    const st = await next(ws, 'rider:state');
    assert.equal(st.rider.status, 'OFFLINE');
    ws.close();
  } finally { await app.close(); }
});

test('serves the rider app, its manifest and service worker, but nothing outside public/', async () => {
  const app = createServer();
  const port = await app.listen(0);
  try {
    for (const [path, text] of [['/', /อิ่มไว/], ['/rider', /shared\/auth\.js/], ['/merchant', /shared\/auth\.js/],
      ['/customer', /shared\/auth\.js/], ['/ops', /shared\/auth\.js/], ['/shared/auth.js', /AuthUI/]]) {
      const page = await fetch(`http://localhost:${port}${path}`);
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), text, path);
    }
    assert.equal((await fetch(`http://localhost:${port}/`)).headers.get('x-frame-options'), 'DENY', 'pages cannot be framed (clickjacking)');
    const mf = await fetch(`http://localhost:${port}/rider/manifest.webmanifest`);
    assert.equal(mf.headers.get('content-type'), 'application/manifest+json');
    assert.equal((await mf.json()).start_url, '/rider/');
    assert.equal((await fetch(`http://localhost:${port}/rider/sw.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
    for (const app of ['rider', 'merchant', 'customer']) {
      assert.equal((await fetch(`http://localhost:${port}/${app}/sw.js`)).headers.get('service-worker-allowed'), `/${app}/`);
    }
    const evil = await fetch(`http://localhost:${port}/%2e%2e/package.json`);
    assert.notEqual(evil.status, 200);
  } finally { await app.close(); }
});
