import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { as, wsAs, http, next, sleep } from './helpers.js';

const HOME = { lat: 13.73, lng: 100.54 };

test('end to end over HTTP + WebSocket: order, offer, accept, live tracking, delivery', async () => {
  const app = createServer({ batchWindowMs: 0 });
  const port = await app.listen(0);
  const base = `http://localhost:${port}`;
  try {
    const R = as(app, 'rider', { riderCode: 'R1' }), C = as(app, 'customer'), A = as(app, 'admin');
    const rider = wsAs(port, 'role=rider', R.cookie);
    await next(rider, 'rider:state');
    rider.send(JSON.stringify({ type: 'location', lat: 13.7282, lng: 100.5312 }));
    await sleep(50);

    const offerP = next(rider, 'offer');
    const order = await (await http(base, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: HOME, items: [{ id: 'st1', qty: 1 }] })).json();
    const offer = await offerP;
    assert.deepEqual(offer.job.orderIds, [order.id]);

    const customer = wsAs(port, `role=customer&orderId=${order.id}`, C.cookie);
    await next(customer, 'order:update'); // initial state on connect

    const assigned = next(customer, 'order:update');
    rider.send(JSON.stringify({ type: 'accept', jobId: offer.job.id }));
    assert.equal((await assigned).status, 'ASSIGNED');

    const tracking = next(customer, 'tracking');
    rider.send(JSON.stringify({ type: 'location', lat: 13.7281, lng: 100.5311 }));
    const t = await tracking;
    assert.equal(t.riderId, 'R1');
    assert.ok(t.etaMin > 0);

    rider.send(JSON.stringify({ type: 'status', orderId: order.id, status: 'PICKED_UP' }));
    const delivered = new Promise((resolve) => customer.on('message', (raw) => {
      const m = JSON.parse(raw); if (m.data?.status === 'DELIVERED') resolve(m.data);
    }));
    rider.send(JSON.stringify({ type: 'status', orderId: order.id, status: 'DELIVERED' }));
    assert.equal((await delivered).riderId, 'R1');

    const state = await (await http(base, A.cookie).get('/api/state')).json();
    assert.equal(state.riders.find((r) => r.id === 'R1').status, 'AVAILABLE');
    rider.close(); customer.close();
  } finally {
    await app.close();
  }
});

test('rejects invalid orders with 400', async () => {
  const app = createServer();
  const port = await app.listen(0);
  try {
    const C = as(app, 'customer');
    const res = await http(`http://localhost:${port}`, C.cookie).post('/api/orders', { restaurantId: 'somtam-silom', dropoff: {} });
    assert.equal(res.status, 400);
  } finally { await app.close(); }
});
