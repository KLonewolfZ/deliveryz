// Simulates rider apps (WebSocket clients sending GPS) and customers placing orders.
//
//   node src/simulator.js            (server must be running on :3000)
//   RIDERS=30 ORDER_EVERY_MS=3000 SPEEDUP=10 ACCEPT_RATE=0.8 node src/simulator.js
//   RUSH_EVERY_MS=20000 RUSH_SIZE=8   one restaurant gets a burst of orders (0 disables)

import WebSocket from 'ws';
import { stepToward, haversineKm } from './geo.js';
import { RESTAURANTS } from './restaurants.js';

const BASE = process.env.SERVER ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 20);
const ORDER_EVERY_MS = Number(process.env.ORDER_EVERY_MS ?? 4000);
const SPEEDUP = Number(process.env.SPEEDUP ?? 8); // simulated time runs this many times faster
const ACCEPT_RATE = Number(process.env.ACCEPT_RATE ?? 0.8);
const RUSH_EVERY_MS = Number(process.env.RUSH_EVERY_MS ?? 20000);
const RUSH_SIZE = Number(process.env.RUSH_SIZE ?? 8);
const TICK_MS = 1000;
const SPEED_KMH = 25;

// Central Bangkok, ~5 km around Siam.
const CENTER = { lat: 13.7466, lng: 100.5347 };

const rand = (a, b) => a + Math.random() * (b - a);
const randomPoint = (radiusDeg = 0.045) => ({ lat: CENTER.lat + rand(-radiusDeg, radiusDeg), lng: CENTER.lng + rand(-radiusDeg, radiusDeg) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SimRider {
  constructor(id, cookie) {
    this.id = id;
    this.pos = randomPoint();
    this.wander = randomPoint();
    this.job = null; // { id, pickup, orders:[{id,dropoff}], phase, waitTicks }
    this.ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws?role=rider`, { headers: { cookie } });
    this.ws.on('open', () => this.ping());
    this.ws.on('message', (raw) => this.onMessage(JSON.parse(raw)));
    this.ws.on('error', (e) => console.error(`[${id}] ${e.message}`));
  }

  send(msg) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(msg)); }
  ping() { this.send({ type: 'location', ...this.pos }); }

  async onMessage({ type, data }) {
    if (type === 'offer') {
      await sleep(rand(500, 2500)); // human reaction time
      const { job } = data;
      if (Math.random() < ACCEPT_RATE) {
        this.send({ type: 'accept', jobId: job.id });
        // Drop-offs arrive already in the planned order.
        this.job = { id: job.id, pickup: job.pickup, orders: job.orders.map((o) => ({ ...o })), phase: 'TO_PICKUP', waitTicks: 0 };
        console.log(`[${this.id}] accepted job ${job.id}: ${job.orders.length} order(s) from ${job.restaurant} (pickup in ~${data.etaToPickupMin} min)`);
      } else {
        this.send({ type: 'decline', jobId: job.id });
        console.log(`[${this.id}] declined job ${job.id}`);
      }
    } else if (type === 'order:update' && data.status === 'CANCELLED' && this.job) {
      this.job.orders = this.job.orders.filter((o) => o.id !== data.id);
      if (this.job.orders.length === 0) this.job = null;
    } else if (type === 'error' && this.job && data.request === 'accept') {
      this.job = null; // offer had already expired
    }
  }

  tick() {
    const step = (SPEED_KMH * SPEEDUP * TICK_MS) / 3_600_000;
    if (!this.job) {
      if (haversineKm(this.pos, this.wander) < 0.05) this.wander = randomPoint();
      this.pos = stepToward(this.pos, this.wander, step * 0.4); // cruising slowly
    } else {
      const job = this.job;
      if (job.phase === 'TO_PICKUP') {
        this.pos = stepToward(this.pos, job.pickup, step);
        if (haversineKm(this.pos, job.pickup) < 0.01) job.phase = 'WAITING';
      } else if (job.phase === 'WAITING') {
        if (++job.waitTicks >= 3) { // collect every bag in the job
          for (const o of job.orders) this.send({ type: 'status', orderId: o.id, status: 'PICKED_UP' });
          job.phase = 'TO_DROPOFF';
        }
      } else {
        const next = job.orders[0];
        this.pos = stepToward(this.pos, next.dropoff, step);
        if (haversineKm(this.pos, next.dropoff) < 0.01) {
          this.send({ type: 'status', orderId: next.id, status: 'DELIVERED' });
          rateLater(next.id);
          console.log(`[${this.id}] delivered ${next.id} (${job.orders.length - 1} left in job)`);
          job.orders.shift();
          if (job.orders.length === 0) this.job = null;
        }
      }
    }
    this.ping();
  }
}

function randomItems(r) {
  const n = 1 + Math.floor(Math.random() * 3);
  return Array.from({ length: n }, () => ({ id: r.menu[Math.floor(Math.random() * r.menu.length)].id, qty: 1 + (Math.random() < 0.3 ? 1 : 0) }));
}

// ---- simulated customers rate ~60% of deliveries a few seconds after the food arrives ----
const customers = new Set(); // orders placed by the simulator customer
const RATE_SHARE = Number(process.env.RATE_SHARE ?? 0.6);
const pickStars = () => { const x = Math.random(); return x < 0.62 ? 5 : x < 0.85 ? 4 : x < 0.93 ? 3 : x < 0.97 ? 2 : 1; };
const pickTags = (stars, good, bad) => { const pool = stars >= 4 ? good : bad; return pool.filter(() => Math.random() < 0.35); };
// Restaurant review comments only talk about the food (rider feedback is separate).
const COMMENTS = { 5: ['อร่อยมาก จะสั่งอีก', 'ให้เยอะ คุ้มมาก', ''], 4: ['อร่อยดี', ''], 3: ['รสชาติกลาง ๆ', ''], 2: ['อาหารเย็นแล้ว', ''], 1: ['ไม่อร่อยเลย', ''] };
function rateLater(orderId) {
  if (!customers.has(orderId) || Math.random() > RATE_SHARE) return;
  setTimeout(async () => {
    const rs = pickStars(), fs = pickStars();
    const body = {
      rider: { stars: rs, tags: pickTags(rs, ['fast', 'polite', 'careful', 'followed_note'], ['late', 'rude', 'damaged', 'lost']) },
      restaurant: { stars: fs, tags: pickTags(fs, ['tasty', 'worth', 'packed_well', 'accurate'], ['not_tasty', 'missing_items', 'bad_packing', 'slow']),
                    comment: COMMENTS[fs][Math.floor(Math.random() * COMMENTS[fs].length)] } };
    const res = await fetch(`${BASE}/api/orders/${orderId}/rating`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: customerCookie }, body: JSON.stringify(body) }).catch(() => null);
    if (res?.ok) console.log(`[customer] rated ${orderId}: rider ${rs}★ restaurant ${fs}★`);
  }, 2000 + Math.random() * 4000);
}

async function placeOrder(r = RESTAURANTS[Math.floor(Math.random() * RESTAURANTS.length)]) {
  const res = await fetch(`${BASE}/api/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: customerCookie },
    body: JSON.stringify({ restaurantId: r.id, dropoff: randomPoint(0.035), items: randomItems(r),
                           note: Math.random() < 0.2 ? 'ไม่เผ็ด ไม่ใส่ผัก' : undefined }),
  });
  const order = await res.json();
  if (res.ok) customers.add(order.id);
  if (!res.ok) { console.log(`[customer] ${r.name}: ${order.error}`); return; }
  console.log(`[customer] order ${order.id} from ${r.name}: ฿${order.price?.fee} (×${order.price?.multiplier})`);
}

// Lunch rush: one restaurant receives many orders within a couple of seconds.
async function rush() {
  const r = RESTAURANTS[Math.floor(Math.random() * RESTAURANTS.length)];
  console.log(`[rush] ${RUSH_SIZE} orders at ${r.name}`);
  for (let i = 0; i < RUSH_SIZE; i++) { await placeOrder(r); await sleep(rand(50, 250)); }
}

// ---- log in with the demo accounts the server seeds (DEMO mode) ----
const SIM_PASSWORD = process.env.SIM_PASSWORD ?? 'sim-pass-1234';
async function login(role, phone) {
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role, phone, password: SIM_PASSWORD }) });
  if (!res.ok) throw new Error(`${role} ${phone}: ${(await res.json()).error} (is the server running with DEMO accounts and the same SIM_PASSWORD?)`);
  return { cookie: res.headers.get('set-cookie').split(';')[0], user: (await res.json()).user };
}
const MAX_SIM_RIDERS = 40;
if (RIDERS > MAX_SIM_RIDERS) console.warn(`only ${MAX_SIM_RIDERS} simulator rider accounts exist; using ${MAX_SIM_RIDERS}`);
let customerCookie;
const riders = [];
try {
  customerCookie = (await login('customer', '0900000000')).cookie;
  for (let i = 1; i <= Math.min(RIDERS, MAX_SIM_RIDERS); i++) {
    const { cookie, user } = await login('rider', `09100${String(i).padStart(5, '0')}`);
    riders.push(new SimRider(user.riderCode, cookie));
  }
} catch (err) { console.error(`simulator login failed: ${err.message}`); process.exit(1); }
setInterval(() => riders.forEach((r) => r.tick()), TICK_MS);
setInterval(() => placeOrder().catch((e) => console.error('order failed:', e.message)), ORDER_EVERY_MS);
if (RUSH_EVERY_MS > 0) {
  setTimeout(() => rush().catch((e) => console.error('rush failed:', e.message)), 5000);
  setInterval(() => rush().catch((e) => console.error('rush failed:', e.message)), RUSH_EVERY_MS);
}
console.log(`simulating ${RIDERS} riders against ${BASE}, new order every ${ORDER_EVERY_MS} ms, ${SPEEDUP}x speed`);
