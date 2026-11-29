// HTTP + WebSocket server around the Dispatcher.
//
// Pages (static)
//   /            landing page          /customer  customer app       /rider  rider app
//   /merchant    restaurant app        /ops       operations dashboard (admin)
//
// Who is calling is decided ONLY by the session cookie of the role the endpoint is for
// (sid_customer, sid_rider, sid_merchant, sid_admin). IDs sent by the client (customerId,
// rider id, restaurant id) are never trusted.
//
// Auth
//   POST /api/auth/signup           { role: customer|rider, phone, password, name, vehiclePlate? }
//   POST /api/auth/login            { role, phone, password }      -> sets sid_<role> cookie
//   POST /api/auth/logout           { role }
//   GET  /api/auth/me?role=         current user for that role, or { user: null }
// Public
//   GET  /api/restaurants · /api/restaurants/:id/reviews · /api/rating-tags · /api/pricing
//   POST /api/quote                 { restaurantId | pickup, dropoff }
// Customer (sid_customer)
//   POST /api/orders                { restaurantId, dropoff, items:[{id,qty}], note?, quoteId?, paymentMethod?: cash|promptpay|wallet, idempotencyKey? }
//   GET  /api/wallet                balance, limits, last 50 entries
//   POST /api/wallet/topups         { amount } -> PromptPay QR that credits the wallet once paid
//   GET  /api/wallet/topups/:id[/qr.png] · POST /api/wallet/topups/:id/simulate-paid (demo)
//   POST /api/wallet/recipient      { phone } -> masked name, to confirm before sending (rate limited)
//   POST /api/wallet/transfers      { phone, amount, note?, password, idempotencyKey } -> receipt
//   GET  /api/wallet/transfers/:id  receipt (sender or receiver only)
//   GET  /api/notifications · POST /api/notifications/read { id? }   inbox (money in: transfers, top-ups, refunds)
//   GET  /api/push/key · POST /api/push/subscriptions { subscription } · POST /api/push/unsubscribe { endpoint }
//   GET  /api/payments/:id[/qr.svg] owner or admin       POST /api/payments/:id/simulate-paid  (demo mode only)
// Payment gateway
//   POST /api/payments/webhook      { ref, amount, status: "paid", transactionId }  header x-signature: sha256=<HMAC>
//   GET  /api/ai/status · POST /api/ai/recommend { request, dropoff? } · POST /api/ai/support { message, history }
//   GET  /api/restaurants/:id/review-summary   AI summary of reviews (public)  · GET /api/merchant/review-summary (+ tips)
//   GET  /api/restaurants/:id/promos · POST /api/promotions/preview { restaurantId, items, dropoff, quoteId?, code? }
//   POST /api/orders accepts promoCode; GET/POST /api/merchant/promotions[/:id] (own shop) · /api/admin/promotions[/:id] (platform, all)
//   GET  /api/auth/social/providers · /api/auth/social/:provider/start?next=&link=1 · /api/auth/social/:provider/callback
//   GET  /api/auth/social/pending · POST /api/auth/social/complete { phone, name, password? }   (first social login: add a phone)
//   GET  /api/me/social · POST /api/me/social/:provider/unlink · POST /api/me/password { password, current? }
//   GET  /api/me/orders             my orders, newest first
//   GET  /api/orders/:id            owner, the restaurant, the assigned rider, or admin
//   POST /api/orders/:id/cancel     owner, before a rider accepts
//   POST /api/orders/:id/rating     owner, after delivery, once
//   GET  /api/orders/:id/rating     owner
// Rider (sid_rider)
//   GET  /api/riders/me · /api/riders/me/ratings   (admin may use /api/riders/:code[/ratings])
// Admin (sid_admin)
//   GET  /api/state · POST /api/pricing · POST /api/flush
//   GET  /api/admin/riders?status=pending · POST /api/admin/riders/:userId/(approve|reject)
//   POST /api/admin/orders          { pickup, dropoff } test order from the ops map
//   GET  /api/admin/payments?status= · POST /api/admin/payments/:id/(confirm|refunded|refund-to-wallet)
//   GET  /api/admin/transfers       recent wallet transfers with both parties
//   GET  /api/admin/tickets?status= · POST /api/admin/tickets/:id/close   help-chat tickets for staff
//
// WebSocket /ws?role=rider | merchant | customer (inbox) | customer&orderId=X | ops    (cookie of that role required)
//   rider  -> server: location, accept, decline, status, offline      server -> rider: rider:state, offer, ...
//   merchant -> server: accept, reject, ready, settings, sync         server -> merchant: merchant:state, ...
//   server -> customer: order:update, tracking (own order only)       server -> ops: everything

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Dispatcher } from './dispatcher.js';
import { RESTAURANTS, restaurantById, priceItems } from './restaurants.js';
import { TAGS, RatingError } from './ratings.js';
import { Auth, AuthError, parseCookies, cookieName, sessionCookie, ROLES, normalizePhone } from './auth.js';
import { Payments, PaymentError } from './payments.js';
import { Wallets, WalletError } from './wallets.js';
import { Store } from './store.js';
import { attachStore } from './persistence.js';
import { Notifier } from './notify.js';
import { AI, AIError } from './ai.js';
import { Promotions, PromoError } from './promotions.js';
import { SocialAuth, SocialError, socialConfigFromEnv } from './social.js';
import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

export function createServer(dispatcherOptions = {}, { auth = new Auth(), secureCookies = false, payments: paymentConfig = {}, store = null, notify: notifyConfig = {}, ai = new AI(), social = new SocialAuth() } = {}) {
  // The wallet ledger lives in the main database so a wallet debit commits together with its order.
  const ledger = store ?? new Store(':memory:');
  const wallets = new Wallets({ store: ledger, now: dispatcherOptions.now, ...(paymentConfig.walletLimits ?? {}) });
  const payments = new Payments({ now: dispatcherOptions.now, ...paymentConfig, wallets });
  const notifier = new Notifier({ store: ledger, now: dispatcherOptions.now, ...notifyConfig });
  const dispatcher = new Dispatcher({ ...dispatcherOptions, payments });
  const promotions = new Promotions({ store: ledger, now: () => dispatcher.now() });
  const pendingSocial = new Map(); // ticket -> first social login waiting for a phone number (15 minutes)
  // "First order" promotions: no earlier order that went ahead (cancelled ones do not count).
  const isFirstOrder = (uid) => ![...dispatcher.orders.values()].some((o) => o.customerId === uid && !['CANCELLED', 'NO_RIDER'].includes(o.status))
    && ledger.customerOrderCount(uid) === 0;
  // Promotion uses come back when an order is cancelled or finds no rider.
  dispatcher.on('order:update', (o) => { if (o.discount && ['CANCELLED', 'NO_RIDER'].includes(o.status) && !ledger.closed) promotions.release(o.id); });
  // Restore first (no events), then start writing every change through to the database.
  const restored = store ? dispatcher.restore(store.loadState({ now: dispatcher.now() })) : null;
  if (store) attachStore(dispatcher, store);
  const riders = new Map(); // riderCode -> ws
  const customers = new Map(); // orderId -> Set<ws>
  const merchants = new Map(); // restaurantId -> Set<ws> (several tablets per kitchen is normal)
  const ops = new Set();
  const inboxes = new Map(); // customer userId -> Set<ws>: every open app of that customer, on any screen

  const send = (ws, type, data) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ type, data })); };
  const toOps = (type, data) => { for (const ws of ops) send(ws, type, data); };
  const toMerchant = (key, type, data) => { for (const ws of merchants.get(key) ?? []) send(ws, type, data); };
  const toCustomers = (orderId, type, data) => { for (const ws of customers.get(orderId) ?? []) send(ws, type, data); };

  const pushRiderState = (riderId) => send(riders.get(riderId), 'rider:state', dispatcher.riderState(riderId));
  dispatcher.on('offer', (offer) => { send(riders.get(offer.riderId), 'offer', offer); toOps('offer', offer); });
  dispatcher.on('offer:closed', (e) => { send(riders.get(e.riderId), 'offer:closed', e); toOps('offer:closed', e); });
  dispatcher.on('order:update', (order) => {
    toCustomers(order.id, 'order:update', order);
    if (order.releasedAt) toMerchant(order.restaurantKey, 'order:update', order); // unpaid orders stay invisible to the kitchen
    if (order.riderId) send(riders.get(order.riderId), 'order:update', order);
    toOps('order:update', order);
  });
  dispatcher.on('tracking', (t) => {
    toCustomers(t.orderId, 'tracking', t); toOps('tracking', t);
    if (t.etaToPickupMin != null) toMerchant(t.restaurantKey, 'rider:eta', { orderId: t.orderId, riderId: t.riderId, etaToPickupMin: t.etaToPickupMin });
  });
  dispatcher.on('order:new', (o) => toMerchant(o.restaurantKey, 'order:new', o));
  dispatcher.on('rating', (r) => {
    if (r.rider) { send(riders.get(r.riderId), 'rating:new', { stars: r.rider.stars, excused: r.rider.excused, summary: r.riderSummary }); pushRiderState(r.riderId); }
    if (r.restaurant) toMerchant(r.restaurantKey, 'rating:new', { review: dispatcher.ratings.restaurantReviews(r.restaurantKey, 1)[0], summary: r.restaurantSummary });
    toOps('rating', { orderId: r.orderId, riderId: r.riderId, restaurantKey: r.restaurantKey, rider: r.rider?.stars ?? null,
                      restaurant: r.restaurant?.stars ?? null, excused: r.rider?.excused ?? false });
  });
  dispatcher.on('payment:update', (p) => {
    const v = payments.publicView(p); toCustomers(p.orderId, 'payment', v); toOps('payment', v);
    // money into a wallet -> tell the customer (dedupe: a repeated event notifies once)
    try {
      if (p.kind === 'topup' && p.status === 'PAID') {
        notifier.notify(p.customerId, { type: 'topup', title: `เติมเงินสำเร็จ ${thb(p.amount)}`, body: 'เงินเข้ากระเป๋าเงินแล้ว พร้อมใช้จ่าย', url: '/customer/#/wallet', data: { amount: p.amount }, dedupe: `topup:${p.id}` });
      } else if (p.status === 'REFUNDED' && p.refundedTo === 'wallet') {
        notifier.notify(p.customerId, { type: 'refund', title: `ได้รับเงินคืน ${thb(p.amount)}`, body: `คืนเข้ากระเป๋าเงิน · ออเดอร์ #${p.orderId}`, url: `/customer/#/o/${p.orderId}`, data: { amount: p.amount, orderId: p.orderId }, dedupe: `refund:${p.id}` });
      }
    } catch (err) { console.error('notify failed:', err.message); }
  });
  notifier.on('notification', ({ userId, notification, unread }) => { for (const ws of inboxes.get(userId) ?? []) send(ws, 'notification', { notification, unread }); });
  dispatcher.on('merchant:update', (m) => { toMerchant(m.key, 'merchant:update', m); toOps('merchant:update', m); });
  dispatcher.on('rider:update', (r) => toOps('rider:update', r));
  dispatcher.on('job:update', (j) => { toOps('job:update', j); if (j.riderId) pushRiderState(j.riderId); });

  // ---------- helpers ----------
  const json = (res, code, body, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const readRaw = (req) => new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 1e5) req.destroy(); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  const readBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
  const tokenFor = (req, role) => parseCookies(req.headers.cookie)[cookieName(role)];
  /** The signed-in user of `role` for this request, or null. */
  const userOf = (req, role) => auth.verify(tokenFor(req, role), role);
  const isSecure = (req) => secureCookies || req.headers['x-forwarded-proto'] === 'https';
  /** Browsers always send Origin on cross-site POSTs; refuse those (CSRF). Non-browser clients send none. */
  const sameOrigin = (req) => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };
  const clientIp = (req) => req.socket.remoteAddress ?? 'unknown';
  const merchantRestaurant = (u) => (u ? restaurantById(u.restaurantId) : null);

  // ----- wallet transfer helpers -----
  /** Only active customer accounts can receive money. */
  const findRecipient = (phone) => { const p = normalizePhone(phone); const u = p && p !== 'admin' ? auth.find('customer', p) : null; return u?.status === 'active' ? u : null; };
  /** "สมชาย ใจดี" -> "สม*** ใจ***": enough to confirm the right person, not enough to read the full name. */
  const maskName = (name) => String(name ?? '').trim().split(/\s+/).map((w) => [...w].slice(0, 2).join('') + '***').join(' ');
  const maskPhone = (ph) => `${ph.slice(0, 3)}-xxx-${ph.slice(6)}`;
  const receipt = (t, viewerId) => {
    const sent = t.fromUser === viewerId, other = auth.get(sent ? t.toUser : t.fromUser);
    return { id: t.id, direction: sent ? 'out' : 'in', amount: t.amount / 100, note: t.note, createdAt: t.createdAt,
             counterparty: other ? { name: maskName(other.name), phone: maskPhone(other.phone) } : null };
  };

  const thb = (n) => `฿${Number(n).toLocaleString('th-TH', { minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2, maximumFractionDigits: 2 })}`;

  /** Who may read an order: its customer, its restaurant, its rider, or an admin. */
  function canSeeOrder(req, o) {
    if (userOf(req, 'admin')) return true;
    const c = userOf(req, 'customer'); if (c && o.customerId === c.id) return true;
    const m = userOf(req, 'merchant'); if (m && m.restaurantId === o.restaurantKey) return true;
    const r = userOf(req, 'rider'); if (r && o.riderId === r.riderCode) return true;
    return false;
  }

  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png' };
  const APP_ROOTS = ['rider', 'merchant', 'customer', 'ops'];
  async function serveStatic(pathname, res) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/') rel = '/index.html';
    for (const a of APP_ROOTS) if (rel === `/${a}` || rel === `/${a}/`) rel = `/${a}/index.html`;
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'forbidden' });
    try {
      const body = await readFile(file);
      const headers = { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
                        'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' };
      if (path.extname(file) === '.html') headers['x-frame-options'] = 'DENY';
      if (rel.endsWith('/sw.js')) headers['service-worker-allowed'] = `${path.posix.dirname(rel)}/`; // each app's worker owns its own folder
      res.writeHead(200, headers);
      res.end(body);
    } catch {
      json(res, 404, { error: 'not found' });
    }
  }

  // ---------- HTTP ----------
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const need = (role) => { const u = userOf(req, role); if (!u) json(res, 401, { error: 'login required', role }); return u; };
    try {
      if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(p, res);
      if (req.method !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'cross-site request refused' });

      // ----- auth -----
      if (req.method === 'POST' && p === '/api/auth/signup') {
        const u = auth.signup(await readBody(req));
        if (u.status !== 'active') return json(res, 201, { user: auth.publicUser(u), pending: true });
        const token = auth.issueSession(u);
        return json(res, 201, { user: auth.publicUser(u) }, { 'set-cookie': sessionCookie(u.role, token, { secure: isSecure(req) }) });
      }
      if (req.method === 'POST' && p === '/api/auth/login') {
        const body = await readBody(req);
        const { token, user } = auth.login(body, clientIp(req));
        return json(res, 200, { user: auth.publicUser(user) }, { 'set-cookie': sessionCookie(user.role, token, { secure: isSecure(req) }) });
      }
      if (req.method === 'POST' && p === '/api/auth/logout') {
        const { role } = await readBody(req);
        if (!ROLES.includes(role)) return json(res, 400, { error: 'unknown role' });
        auth.logout(tokenFor(req, role));
        return json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(role, '', { clear: true, secure: isSecure(req) }) });
      }
      if (req.method === 'GET' && p === '/api/auth/me') {
        const role = url.searchParams.get('role');
        if (!ROLES.includes(role)) return json(res, 400, { error: 'unknown role' });
        const u = userOf(req, role);
        if (!u) return json(res, 200, { user: null }); // not an error: the page just shows the login sheet
        return json(res, 200, { user: auth.publicUser(u), restaurant: role === 'merchant' ? merchantRestaurant(u) : undefined });
      }

      // ----- social login (customers) -----
      if (p.startsWith('/api/auth/social/') || p === '/api/me/social' || p.startsWith('/api/me/social/') || p === '/api/me/password') {
        const cookies = parseCookies(req.headers.cookie);
        const secure = isSecure(req);
        const flowCookie = (name, value, maxAge) => [`${name}=${value}`, 'Path=/api/auth/social', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secure ? ['Secure'] : [])].join('; ');
        // only ever send people back into the customer app
        const safeNext = (n) => (typeof n === 'string' && /^\/customer\/[^\s\\]*$/.test(n) ? n.slice(0, 300) : '/customer/');
        const withParam = (next, k, v) => { const [path, hash] = next.split('#'); return `${path}${path.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}${hash !== undefined ? `#${hash}` : ''}`; };
        const redirect = (location, cookiesToSet = []) => { res.writeHead(302, { location, 'cache-control': 'no-store', 'set-cookie': cookiesToSet }); res.end(); };
        const sm = p.match(/^\/api\/auth\/social\/(line|google|facebook|tiktok)\/(start|callback)$/);

        if (req.method === 'GET' && p === '/api/auth/social/providers') return json(res, 200, { providers: social.list() });
        if (sm && req.method === 'GET' && sm[2] === 'start') {
          if (!social.has(sm[1])) return json(res, 404, { error: 'provider not configured' });
          if (auth.rateLimited(`social:${clientIp(req)}`, 30, 10 * 60_000)) return json(res, 429, { error: 'too many attempts, try again later' });
          const next = safeNext(url.searchParams.get('next'));
          let linkUserId = null;
          if (url.searchParams.get('link') === '1') { const me = need('customer'); if (!me) return; linkUserId = me.id; }
          const { url: to, state } = social.start(sm[1], { origin: `${secure ? 'https' : 'http'}://${req.headers.host}`, next, linkUserId });
          return redirect(to, [flowCookie('soc_state', state, 600)]);
        }
        if (sm && req.method === 'GET' && sm[2] === 'callback') {
          const clear = flowCookie('soc_state', '', 0);
          let who;
          try { who = await social.callback(sm[1], url.searchParams, cookies.soc_state); }
          catch (err) {
            if (!(err instanceof SocialError)) throw err;
            return redirect(withParam('/customer/', 'social_error', err.message === 'cancelled' ? 'cancelled' : 'failed'), [clear]);
          }
          const now = dispatcher.now();
          const known = ledger.socialIdentity(who.provider, who.subject);
          if (who.linkUserId) { // "connect LINE to my account" from the account page
            const u = auth.get(who.linkUserId);
            if (!u || u.status !== 'active') return redirect(withParam(who.next, 'social_error', 'failed'), [clear]);
            if (known && known.user_id !== u.id) return redirect(withParam(who.next, 'social_error', 'taken'), [clear]);
            if (!known) ledger.linkSocial(who.provider, who.subject, u.id, who.name, now);
            return redirect(withParam(who.next, 'social', 'linked'), [clear]);
          }
          if (known) {
            const u = auth.get(known.user_id);
            if (!u || u.role !== 'customer' || u.status !== 'active') return redirect(withParam(who.next, 'social_error', 'disabled'), [clear]);
            ledger.socialSeen(who.provider, who.subject, who.name, now);
            return redirect(who.next, [clear, sessionCookie('customer', auth.issueSession(u), { secure })]);
          }
          // First time with this provider account: the customer adds a phone number (riders call it) next.
          const ticket = randomBytes(24).toString('base64url');
          for (const [k, v] of pendingSocial) if (v.expiresAt < now) pendingSocial.delete(k);
          pendingSocial.set(ticket, { provider: who.provider, subject: who.subject, name: who.name, next: who.next, expiresAt: now + 15 * 60_000 });
          return redirect('/customer/#/social-signup', [clear, flowCookie('soc_pending', ticket, 900)]);
        }
        if (p === '/api/auth/social/pending' || p === '/api/auth/social/complete') {
          const pend = pendingSocial.get(cookies.soc_pending ?? '');
          if (!pend || pend.expiresAt < dispatcher.now()) return json(res, 404, { error: 'no pending social login' });
          if (req.method === 'GET') return json(res, 200, { provider: pend.provider, providerName: social.list().find((x) => x.id === pend.provider)?.name, name: pend.name });
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
          if (auth.rateLimited(`socialdone:${clientIp(req)}`, 20, 10 * 60_000)) return json(res, 429, { error: 'too many attempts, try again later' });
          const body = await readBody(req);
          const phone = normalizePhone(body.phone);
          if (!phone || phone === 'admin') return json(res, 400, { error: 'invalid phone', field: 'phone' });
          let u = auth.find('customer', phone);
          const existed = !!u;
          if (u) {
            // The number already has an account: only its owner (who knows the password) may attach this login.
            if (!u.hash) return json(res, 409, { error: 'phone already linked to another sign-in', field: 'phone' });
            if (!body.password) return json(res, 409, { error: 'phone already registered', field: 'password' }); // the app then asks for it
            auth.confirmPassword(u, body.password);
            if (u.status !== 'active') return json(res, 403, { error: 'account disabled' });
          } else {
            u = auth.createUser({ role: 'customer', phone, name: body.name || pend.name, passwordless: true });
          }
          if (ledger.socialIdentity(pend.provider, pend.subject)) return json(res, 409, { error: 'this social account is already linked' });
          ledger.linkSocial(pend.provider, pend.subject, u.id, pend.name, dispatcher.now());
          pendingSocial.delete(cookies.soc_pending);
          res.setHeader('set-cookie', [flowCookie('soc_pending', '', 0), sessionCookie('customer', auth.issueSession(u), { secure })]);
          return json(res, 200, { user: auth.publicUser(u), next: pend.next, linkedExisting: existed });
        }
        const me = need('customer'); if (!me) return;
        if (req.method === 'GET' && p === '/api/me/social') return json(res, 200, { linked: ledger.socialOf(me.id), available: social.list(), hasPassword: !!me.hash });
        const um = p.match(/^\/api\/me\/social\/(line|google|facebook|tiktok)\/unlink$/);
        if (um && req.method === 'POST') {
          // never leave an account with no way to sign in
          if (!me.hash && ledger.socialOf(me.id).length <= 1) return json(res, 409, { error: 'set a password before removing your only sign-in' });
          return json(res, ledger.unlinkSocial(me.id, um[1]) ? 200 : 404, { linked: ledger.socialOf(me.id) });
        }
        if (req.method === 'POST' && p === '/api/me/password') {
          const body = await readBody(req);
          auth.setPassword(me, body.password, body.current);
          return json(res, 200, { ok: true, user: auth.publicUser(me) });
        }
        return json(res, 404, { error: 'not found' });
      }
      // ----- public -----
      if (req.method === 'GET' && p === '/api/restaurants') {
        return json(res, 200, RESTAURANTS.map((r) => {
          const m = dispatcher.merchants.get(r.id);
          return { ...r, open: m ? m.open : true, usesApp: !!m, rating: dispatcher.ratings.restaurantSummary(r.id), promos: promotions.visibleFor(r.id) };
        }));
      }
      if (req.method === 'GET' && p === '/api/rating-tags') return json(res, 200, TAGS);
      const rv = p.match(/^\/api\/restaurants\/([\w-]+)\/reviews$/);
      if (rv && req.method === 'GET') {
        if (!restaurantById(rv[1])) return json(res, 404, { error: 'unknown restaurant' });
        return json(res, 200, { rating: dispatcher.ratings.restaurantSummary(rv[1]), reviews: dispatcher.ratings.restaurantReviews(rv[1]) });
      }
      // ----- promotions -----
      const rp = p.match(/^\/api\/restaurants\/([\w-]+)\/promos$/);
      if (rp && req.method === 'GET') {
        if (!restaurantById(rp[1])) return json(res, 404, { error: 'unknown restaurant' });
        return json(res, 200, promotions.visibleFor(rp[1]));
      }
      if (req.method === 'POST' && p === '/api/promotions/preview') {
        const me = need('customer'); if (!me) return;
        const body = await readBody(req);
        const r = restaurantById(body.restaurantId);
        if (!r) return json(res, 404, { error: 'unknown restaurant' });
        // trying codes is limited, so codes cannot be guessed by brute force
        if (body.code && auth.rateLimited(`promo:${me.id}`, 30, 10 * 60_000)) return json(res, 429, { error: 'ลองโค้ดบ่อยเกินไป รอสักครู่' });
        const items = priceItems(r, Array.isArray(body.items) ? body.items.slice(0, 30) : []);
        const d = body.dropoff;
        if (!d || !Number.isFinite(d.lat) || !Number.isFinite(d.lng)) return json(res, 400, { error: 'dropoff needs lat/lng' });
        const pickup = { lat: r.lat, lng: r.lng };
        const q = (body.quoteId && dispatcher.pricing.peek(String(body.quoteId), pickup, d)) || dispatcher.quote({ pickup, dropoff: d });
        const subtotal = items.reduce((s2, i) => s2 + i.price * i.qty, 0);
        const ev = promotions.evaluate({ customerId: me.id, restaurantId: r.id, subtotal, fee: q.fee, code: body.code, firstOrder: isFirstOrder(me.id) });
        return json(res, 200, { subtotal, fee: q.fee, quoteId: q.id, discount: ev, total: Math.max(0, Math.round((subtotal + q.fee - ev.total) * 100) / 100),
          available: promotions.visibleFor(r.id) });
      }
      const mp = p.match(/^\/api\/(merchant|admin)\/promotions(?:\/(pro_[\w-]+))?$/);
      if (mp) {
        const me = need(mp[1] === 'merchant' ? 'merchant' : 'admin'); if (!me) return;
        const owner = mp[1] === 'merchant' ? merchantRestaurant(me)?.id : 'platform';
        if (!owner) return json(res, 404, { error: 'unknown restaurant' });
        try {
          if (req.method === 'GET' && !mp[2]) return json(res, 200, promotions.list(mp[1] === 'admin' ? '*' : owner));
          if (req.method === 'POST' && !mp[2]) return json(res, 201, promotions.create(owner, await readBody(req), me.id));
          // admins may pause any promotion (e.g. one being abused); restaurants only their own
          if (req.method === 'POST' && mp[2]) return json(res, 200, promotions.update(mp[2], mp[1] === 'admin' ? '*' : owner, await readBody(req)));
        } catch (err) {
          if (err instanceof PromoError) return json(res, err.code, { error: err.message });
          throw err;
        }
        return json(res, 405, { error: 'method not allowed' });
      }
      // ----- AI (Claude) -----
      if (req.method === 'GET' && p === '/api/ai/status') return json(res, 200, { enabled: ai.enabled });
      const rs = p.match(/^\/api\/restaurants\/([\w-]+)\/review-summary$/);
      if ((rs && req.method === 'GET') || (req.method === 'GET' && p === '/api/merchant/review-summary')) {
        let r, forMerchant = false;
        if (rs) r = restaurantById(rs[1]);
        else { const me = need('merchant'); if (!me) return; r = merchantRestaurant(me); forMerchant = true; }
        if (!r) return json(res, 404, { error: 'unknown restaurant' });
        if (!ai.enabled) return json(res, 200, { enabled: false, summary: null });
        const reviews = dispatcher.ratings.restaurantReviews(r.id, 60);
        try {
          const s = await ai.reviewSummary(ledger, r, reviews, { wait: true });
          const pub = { summary: s.summary, highlights: s.highlights ?? [], complaints: s.complaints ?? [], reviewCount: s.reviewCount, generatedAt: s.generatedAt };
          return json(res, 200, { enabled: true, ...pub, ...(forMerchant ? { tips: s.tips ?? [] } : {}) }); // tips: restaurant only
        } catch (err) {
          if (err instanceof AIError) return json(res, 200, { enabled: true, summary: null, error: err.message });
          throw err;
        }
      }
      if (req.method === 'POST' && (p === '/api/ai/recommend' || p === '/api/ai/support')) {
        const me = need('customer'); if (!me) return;
        if (!ai.enabled) return json(res, 503, { error: 'ยังไม่ได้เปิดใช้ AI' });
        if (auth.rateLimited(`ai:${me.id}`, 20, 10 * 60_000)) return json(res, 429, { error: 'ถาม AI บ่อยเกินไป รอสักครู่แล้วลองใหม่' });
        const body = await readBody(req);
        const mine = [...dispatcher.orders.values()].filter((o) => o.customerId === me.id).sort((a, b) => b.createdAt - a.createdAt);
        try {
          if (p === '/api/ai/recommend') {
            const d = body.dropoff;
            const dropoff = d && Number.isFinite(d.lat) && Number.isFinite(d.lng) && Math.abs(d.lat) <= 90 && Math.abs(d.lng) <= 180 ? { lat: d.lat, lng: d.lng } : null;
            const restaurants = RESTAURANTS.map((r) => {
              const m = dispatcher.merchants.get(r.id);
              const q = dropoff ? dispatcher.quote({ pickup: { lat: r.lat, lng: r.lng }, dropoff }) : null;
              return { ...r, open: m ? m.open : true, rating: dispatcher.ratings.restaurantSummary(r.id),
                fee: q?.fee ?? null, etaMin: q ? Math.round(15 + q.roadKm * 3) : null };
            });
            const recent = [...new Set(mine.slice(0, 5).flatMap((o) => o.items.map((i) => i.name)))];
            return json(res, 200, await ai.recommend({ request: body.request, restaurants, recent }));
          }
          // help chat: every tool is bound to this customer, so the model cannot read anyone else's data
          const bkk = (t) => (t ? new Date(t).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' }) : null);
          const brief = (o) => { const v = dispatcher.publicOrder(o); return { id: v.id, restaurant: v.restaurant, status: v.status, placedAt: bkk(v.createdAt),
            total: (v.subtotal ?? 0) + (v.price?.fee ?? 0), payment: v.payment && { method: v.payment.method, status: v.payment.status, refundedTo: v.payment.refundedTo },
            cancelReason: v.cancelReason ?? null, rated: v.rated }; };
          const transcript = [...(Array.isArray(body.history) ? body.history.slice(-12) : []), { role: 'user', text: body.message }]
            .map((h) => ({ role: h?.role === 'assistant' ? 'assistant' : 'user', text: String(h?.text ?? '').slice(0, 1500) }));
          const tools = {
            list_my_orders: () => mine.slice(0, 10).map(brief),
            get_order: ({ order_id }) => {
              const o = dispatcher.orders.get(String(order_id));
              if (!o || o.customerId !== me.id) throw new Error('ไม่พบออเดอร์นี้ในบัญชีของลูกค้า');
              const v = dispatcher.publicOrder(o);
              return { ...brief(o), items: v.items.map((i) => ({ name: i.name, qty: i.qty, price: i.price })), note: v.note, deliveryFee: v.price?.fee,
                etaMin: v.etaMin, riderAssigned: !!v.riderId, restaurantLateMin: v.restaurantLateMin,
                timeline: v.history.map((h) => ({ event: h.event, at: bkk(h.at) })) };
            },
            get_wallet: () => {
              const w = wallets.summary(me.id);
              return { ...w, recent: wallets.history(me.id, 10).map((e) => ({ type: e.type, amount: e.amount, at: bkk(e.at ?? e.createdAt), note: e.note })),
                pendingTopups: payments.topupsOf(me.id, 5).filter((t) => t.status === 'PENDING').map((t) => ({ amount: t.amount, createdAt: bkk(t.createdAt) })) };
            },
            create_ticket: ({ topic, summary, order_id }) => {
              if (ledger.openTicketCount(me.id) >= 3) throw new Error('ลูกค้ามีเรื่องที่รอทีมงานอยู่แล้ว 3 เรื่อง ให้แจ้งลูกค้าว่าทีมงานกำลังดำเนินการ');
              const orderId = order_id && dispatcher.orders.get(String(order_id))?.customerId === me.id ? String(order_id) : null;
              const id = ledger.addTicket({ userId: me.id, topic: String(topic).slice(0, 30), summary: String(summary).slice(0, 600), orderId, transcript, createdAt: dispatcher.now() });
              toOps('ticket', { id });
              return { id, status: 'OPEN', message: 'ส่งเรื่องให้ทีมงานแล้ว' };
            },
          };
          return json(res, 200, await ai.support({ history: body.history, message: body.message, customerName: me.name, tools }));
        } catch (err) {
          if (err instanceof AIError) return json(res, err.status, { error: err.message });
          throw err;
        }
      }
      if (req.method === 'POST' && p === '/api/quote') {
        const body = await readBody(req);
        const r = body.restaurantId ? restaurantById(body.restaurantId) : null;
        if (body.restaurantId && !r) return json(res, 404, { error: 'unknown restaurant' });
        return json(res, 200, dispatcher.quote({ pickup: r ? { lat: r.lat, lng: r.lng } : body.pickup, dropoff: body.dropoff }));
      }
      if (req.method === 'GET' && p === '/api/pricing') return json(res, 200, dispatcher.pricing.status());

      // ----- customer -----
      if (req.method === 'POST' && p === '/api/orders') {
        const me = need('customer'); if (!me) return;
        const body = await readBody(req);
        const r = restaurantById(body.restaurantId);
        if (!r) return json(res, 404, { error: 'unknown restaurant' });
        const items = priceItems(r, Array.isArray(body.items) ? body.items.slice(0, 30) : []);
        if (!items.length) return json(res, 400, { error: 'order needs at least one menu item' });
        // A double tap or a retried request with the same key returns the first order instead of charging twice.
        const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.slice(0, 64) : null;
        if (key) {
          const dup = [...dispatcher.orders.values()].find((o) => o.customerId === me.id && o.idempotencyKey === key);
          if (dup) return json(res, 200, dispatcher.publicOrder(dup));
        }
        // One transaction: the wallet debit and the order are saved together or not at all.
        const order = ledger.transaction(() => {
          const code = typeof body.promoCode === 'string' ? body.promoCode.slice(0, 32) : null;
          const firstOrder = isFirstOrder(me.id);
          const o = dispatcher.createOrder({ dropoff: body.dropoff, note: body.note, quoteId: body.quoteId, paymentMethod: body.paymentMethod ?? 'cash',
            customerId: me.id, restaurantId: r.id, pickup: { lat: r.lat, lng: r.lng }, restaurant: r.name, items,
            applyDiscount: (order) => {
              const ev = promotions.evaluate({ customerId: me.id, restaurantId: r.id, subtotal: order.subtotal, fee: order.price.fee, code, firstOrder });
              // a code the customer typed that no longer works stops the order: never charge more than they were shown
              if (ev.code && !ev.code.ok && !ev.code.better) throw new PromoError(409, `โค้ด ${ev.code.code}: ${ev.code.message}`);
              if (!ev.lines.length) return null;
              promotions.redeem(order.id, me.id, ev);
              return { total: ev.total, lines: ev.lines };
            } });
          if (key) dispatcher.orders.get(o.id).idempotencyKey = key;
          return o;
        });
        if (key && store) store.saveOrder(dispatcher.orders.get(order.id));
        return json(res, 201, order);
      }
      if (req.method === 'GET' && p === '/api/me/orders') {
        const me = need('customer'); if (!me) return;
        return json(res, 200, [...dispatcher.orders.values()].filter((o) => o.customerId === me.id)
          .sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map((o) => dispatcher.publicOrder(o)));
      }
      const ro = p.match(/^\/api\/orders\/([\w-]+)\/rating$/);
      if (ro) {
        const me = need('customer'); if (!me) return;
        const o = dispatcher.orders.get(ro[1]);
        if (!o || o.customerId !== me.id) return json(res, 404, { error: 'not found' });
        if (req.method === 'POST') {
          try { return json(res, 201, dispatcher.rateOrder(o.id, me.id, await readBody(req))); }
          catch (err) { if (err instanceof RatingError) return json(res, err.code, { error: err.message }); throw err; }
        }
        return json(res, 200, { rating: dispatcher.ratings.get(o.id), restaurantLateMin: dispatcher.restaurantLateMin(o) });
      }
      const oc = p.match(/^\/api\/orders\/([\w-]+)\/cancel$/);
      if (oc && req.method === 'POST') {
        const me = need('customer'); if (!me) return;
        const result = dispatcher.customerCancel(oc[1], me.id);
        return json(res, result.ok ? 200 : result.code === 403 ? 404 : result.code, result.ok ? { cancelled: true } : { error: result.code === 403 ? 'not found' : result.error });
      }
      const og = p.match(/^\/api\/orders\/([\w-]+)$/);
      if (og && req.method === 'GET') {
        const o = dispatcher.orders.get(og[1]);
        // 404 for "not yours" too, so order ids cannot be probed
        return o && canSeeOrder(req, o) ? json(res, 200, dispatcher.publicOrder(o)) : json(res, 404, { error: 'not found' });
      }

      // ----- notifications (customer) -----
      if (p === '/api/notifications' || p === '/api/notifications/read' || p.startsWith('/api/push/')) {
        if (req.method === 'GET' && p === '/api/push/key') return json(res, 200, { publicKey: notifier.publicKey });
        const me = need('customer'); if (!me) return;
        if (req.method === 'GET' && p === '/api/notifications') return json(res, 200, notifier.list(me.id, 50));
        if (req.method === 'POST' && p === '/api/notifications/read') {
          const { id } = await readBody(req);
          return json(res, 200, { unread: notifier.markRead(me.id, Number.isInteger(id) ? id : null) });
        }
        if (req.method === 'POST' && p === '/api/push/subscriptions') {
          return notifier.subscribe(me.id, (await readBody(req)).subscription) ? json(res, 201, { ok: true }) : json(res, 400, { error: 'invalid push subscription' });
        }
        if (req.method === 'POST' && p === '/api/push/unsubscribe') return json(res, 200, { removed: notifier.unsubscribe(me.id, (await readBody(req)).endpoint) });
        return json(res, 404, { error: 'not found' });
      }

      // ----- wallet (customer) -----
      if (p === '/api/wallet' || p.startsWith('/api/wallet/')) {
        const me = need('customer'); if (!me) return;
        if (req.method === 'GET' && p === '/api/wallet') {
          return json(res, 200, { ...wallets.summary(me.id), entries: wallets.history(me.id, 50),
            pendingTopups: payments.topupsOf(me.id, 5).filter((t) => t.status === 'PENDING').map((t) => payments.publicView(t)) });
        }
        if (req.method === 'POST' && p === '/api/wallet/topups') {
          const t = payments.createTopup(me.id, Number((await readBody(req)).amount));
          dispatcher.emit('payment:update', t); // saved like any payment
          return json(res, 201, payments.publicView(t));
        }
        // ----- transfers between wallets -----
        if (req.method === 'POST' && p === '/api/wallet/recipient') {
          // Limited so nobody can walk through phone numbers to find out who uses the app.
          if (auth.rateLimited(`lookup:${me.id}`, 20, 10 * 60_000)) return json(res, 429, { error: 'too many lookups, try again later' });
          const to = findRecipient((await readBody(req)).phone);
          if (to?.id === me.id) return json(res, 400, { error: 'cannot transfer to yourself' });
          if (!to) return json(res, 404, { error: 'no customer with this phone number' });
          return json(res, 200, { name: maskName(to.name), phone: maskPhone(to.phone) });
        }
        if (req.method === 'POST' && p === '/api/wallet/transfers') {
          const body = await readBody(req);
          auth.confirmPassword(me, body.password); // asked every time: an unlocked phone alone cannot send money
          const to = findRecipient(body.phone);
          if (!to) return json(res, 404, { error: 'no customer with this phone number' });
          const r = wallets.transfer(me.id, to.id, Math.round(Number(body.amount) * 100), {
            key: body.idempotencyKey, note: body.note, fromLabel: `${maskName(me.name)} (${maskPhone(me.phone)})`, toLabel: `${maskName(to.name)} (${maskPhone(to.phone)})` });
          if (!r.duplicate) {
            const memo = r.transfer.note ? ` · ${r.transfer.note}` : '';
            notifier.notify(to.id, { type: 'transfer_in', title: `ได้รับเงินโอน ${thb(r.transfer.amount / 100)}`,
              body: `จาก ${maskName(me.name)} (${maskPhone(me.phone)})${memo}`, url: `/customer/#/wallet/transfer/${r.transfer.id}`,
              data: { transferId: r.transfer.id, amount: r.transfer.amount / 100 }, dedupe: `transfer_in:${r.transfer.id}` });
          }
          return json(res, r.duplicate ? 200 : 201, { ...receipt(r.transfer, me.id), balance: r.balance / 100 });
        }
        const tr = p.match(/^\/api\/wallet\/transfers\/(trf_[\w-]+)$/);
        if (tr && req.method === 'GET') {
          const t = wallets.getTransfer(tr[1]);
          if (!t || (t.fromUser !== me.id && t.toUser !== me.id)) return json(res, 404, { error: 'not found' });
          return json(res, 200, receipt(t, me.id));
        }

        const tm = p.match(/^\/api\/wallet\/topups\/(top_[\w-]+)(\/qr\.png|\/simulate-paid)?$/);
        const t = tm && payments.get(tm[1]);
        if (!t || t.kind !== 'topup' || t.customerId !== me.id) return json(res, 404, { error: 'not found' });
        if (req.method === 'GET' && !tm[2]) return json(res, 200, { ...payments.publicView(t), balance: wallets.summary(me.id).balance });
        if (req.method === 'GET' && tm[2] === '/qr.png') {
          const png = await QRCode.toBuffer(t.qrPayload, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0b1d3a', light: '#ffffff' } });
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=900', 'x-content-type-options': 'nosniff' });
          return res.end(png);
        }
        if (req.method === 'POST' && tm[2] === '/simulate-paid') {
          if (!payments.allowSimulate) return json(res, 403, { error: 'simulation is only available in demo mode' });
          const r = dispatcher.confirmPayment(t.id, { source: 'demo-simulation', amount: t.amount });
          return json(res, 200, { ...payments.publicView(r.payment), balance: wallets.summary(me.id).balance });
        }
        return json(res, 404, { error: 'not found' });
      }

      // ----- payments -----
      if (req.method === 'POST' && p === '/api/payments/webhook') {
        // Called by the payment gateway, not a browser: authenticated by HMAC signature, not cookies.
        const raw = await readRaw(req);
        if (!payments.verifyWebhook(raw, req.headers['x-signature'])) return json(res, 401, { error: 'bad signature' });
        const ev = JSON.parse(raw.toString('utf8'));
        if (ev.status !== 'paid') return json(res, 200, { ok: true, ignored: true });
        const pay = payments.findByRef(ev.ref);
        if (!pay) return json(res, 404, { error: 'unknown reference' });
        const r = dispatcher.confirmPayment(pay.id, { source: 'gateway', amount: ev.amount, transactionId: ev.transactionId ?? null });
        return json(res, 200, { ok: true, status: r.payment.status });
      }
      const pm = p.match(/^\/api\/payments\/(pay_[\w-]+)(\/qr\.svg|\/qr\.png|\/simulate-paid)?$/);
      if (pm) {
        const pay = payments.get(pm[1]);
        const me = userOf(req, 'customer');
        const mine = pay && me && pay.customerId === me.id;
        if (!pay || !(mine || userOf(req, 'admin'))) return json(res, 404, { error: 'not found' });
        if (req.method === 'GET' && !pm[2]) return json(res, 200, payments.publicView(pay));
        if (req.method === 'GET' && pm[2] === '/qr.svg') {
          if (pay.method !== 'promptpay') return json(res, 404, { error: 'not found' });
          const svg = await QRCode.toString(pay.qrPayload, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#0b1d3a', light: '#ffffff' } });
          res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=900', 'x-content-type-options': 'nosniff' });
          return res.end(svg);
        }
        if (req.method === 'GET' && pm[2] === '/qr.png') { // PNG so phones can save it to the photo gallery
          if (pay.method !== 'promptpay') return json(res, 404, { error: 'not found' });
          const png = await QRCode.toBuffer(pay.qrPayload, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0b1d3a', light: '#ffffff' } });
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=900', 'x-content-type-options': 'nosniff',
                               'content-disposition': `inline; filename="promptpay-${pay.ref}.png"` });
          return res.end(png);
        }
        if (req.method === 'POST' && pm[2] === '/simulate-paid') {
          if (!payments.allowSimulate || !mine) return json(res, 403, { error: 'simulation is only available in demo mode' });
          const r = dispatcher.confirmPayment(pay.id, { source: 'demo-simulation', amount: pay.amount });
          return json(res, 200, payments.publicView(r.payment));
        }
      }

      // ----- rider -----
      const rm = p.match(/^\/api\/riders\/([\w-]+)(\/ratings)?$/);
      if (rm && req.method === 'GET') {
        let code = rm[1];
        if (code === 'me') { const me = need('rider'); if (!me) return; code = me.riderCode; }
        else if (!userOf(req, 'admin') && userOf(req, 'rider')?.riderCode !== code) return json(res, 404, { error: 'not found' });
        return json(res, 200, rm[2] ? { rating: dispatcher.ratings.riderSummary(code), feedback: dispatcher.ratings.riderFeedback(code) }
                                    : dispatcher.riderState(code));
      }

      // ----- admin -----
      if (p === '/api/state' || p === '/api/flush' || (p === '/api/pricing' && req.method === 'POST') || p.startsWith('/api/admin/')) {
        if (!need('admin')) return;
        if (req.method === 'GET' && p === '/api/state') return json(res, 200, dispatcher.snapshot());
        if (req.method === 'POST' && p === '/api/flush') return json(res, 200, dispatcher.flush());
        if (req.method === 'POST' && p === '/api/pricing') {
          const body = await readBody(req);
          if (body.weather !== undefined) dispatcher.pricing.setWeather(body.weather);
          if (body.period !== undefined) dispatcher.pricing.setPeriodOverride(body.period);
          const st = dispatcher.pricing.status();
          store?.saveSetting('pricing', { weather: dispatcher.pricing.weather, periodOverride: dispatcher.pricing.periodOverride });
          toOps('pricing', st);
          for (const ws of riders.values()) send(ws, 'pricing', st); // riders see rain/rush bonuses right away
          return json(res, 200, st);
        }
        if (req.method === 'POST' && p === '/api/admin/orders') { // test order placed from the ops map
          const body = await readBody(req);
          const at = body.pickup && Number.isFinite(body.pickup.lat) ? `${body.pickup.lat.toFixed(4)},${body.pickup.lng.toFixed(4)}` : 'x';
          return json(res, 201, dispatcher.createOrder({ pickup: body.pickup, dropoff: body.dropoff, customerId: 'ops-test',
            restaurant: 'ทดสอบจากหน้า Ops', restaurantId: `ops-test@${at}` })); // each map pickup point is its own "restaurant"
        }
        if (req.method === 'GET' && p === '/api/admin/payments') {
          return json(res, 200, payments.list(url.searchParams.get('status') || undefined).slice(0, 200).map((x) => ({ ...payments.publicView(x), orderId: x.orderId, history: x.history, refundReason: x.refundReason ?? null, paidVia: x.paidVia ?? null })));
        }
        const ap = p.match(/^\/api\/admin\/payments\/((?:pay|top)_[\w-]+)\/(confirm|refunded|refund-to-wallet)$/);
        if (ap && req.method === 'POST') {
          const body = await readBody(req);
          if (ap[2] === 'confirm') {
            const r = dispatcher.confirmPayment(ap[1], { source: 'admin', amount: body.amount, transactionId: body.transactionId ?? null });
            return json(res, 200, payments.publicView(r.payment));
          }
          const x = ap[2] === 'refund-to-wallet' ? payments.refundToWallet(ap[1]) : payments.markRefunded(ap[1], body.note);
          dispatcher.emit('payment:update', x);
          return json(res, 200, payments.publicView(x));
        }
        if (req.method === 'GET' && p === '/api/admin/tickets') {
          const status = url.searchParams.get('status');
          return json(res, 200, ledger.tickets(['OPEN', 'CLOSED'].includes(status) ? status : null, 100).map((t) => ({ ...t, customer: auth.publicUser(auth.get(t.userId)) })));
        }
        const tc = p.match(/^\/api\/admin\/tickets\/(\d+)\/close$/);
        if (tc && req.method === 'POST') return ledger.closeTicket(Number(tc[1]), dispatcher.now()) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no open ticket with that id' });
        if (req.method === 'GET' && p === '/api/admin/transfers') { // for spotting scams and mule accounts
          return json(res, 200, ledger.recentTransfers(100).map((t) => ({ ...t, amount: t.amount / 100,
            from: auth.publicUser(auth.get(t.fromUser)), to: auth.publicUser(auth.get(t.toUser)) })));
        }
        if (req.method === 'GET' && p === '/api/admin/riders') {
          return json(res, 200, auth.list('rider', url.searchParams.get('status') || undefined).map((u) => auth.publicUser(u)));
        }
        const ar = p.match(/^\/api\/admin\/riders\/([\w-]+)\/(approve|reject)$/);
        if (ar && req.method === 'POST') {
          const u = auth.get(ar[1]);
          if (!u || u.role !== 'rider') return json(res, 404, { error: 'not found' });
          auth.setStatus(u.id, ar[2] === 'approve' ? 'active' : 'rejected');
          if (ar[2] === 'reject') riders.get(u.riderCode)?.close(4003, 'account disabled');
          toOps('rider:account', auth.publicUser(u));
          return json(res, 200, { user: auth.publicUser(u) });
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof AuthError) return json(res, err.code, { error: err.message, field: err.detail });
      if (err instanceof PaymentError || err instanceof WalletError || err instanceof PromoError) return json(res, err.code, { error: err.message });
      json(res, 400, { error: err.message });
    }
  });

  // ---------- WebSocket ----------
  const wss = new WebSocketServer({
    server, path: '/ws',
    // Refuse cross-site WebSocket hijacking: a browser always sends Origin.
    verifyClient: ({ req }) => sameOrigin(req),
  });
  wss.on('connection', (ws, req) => {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const role = q.get('role');

    if (role === 'ops') {
      if (!userOf(req, 'admin')) return ws.close(4401, 'login required');
      ops.add(ws);
      send(ws, 'snapshot', dispatcher.snapshot());
      ws.on('close', () => ops.delete(ws));
      return;
    }

    if (role === 'merchant') {
      const me = userOf(req, 'merchant');
      if (!me) return ws.close(4401, 'login required');
      const r = merchantRestaurant(me);
      if (!r) return ws.close(4004, 'unknown restaurant');
      dispatcher.registerMerchant(r.id, { name: r.name });
      if (!merchants.has(r.id)) merchants.set(r.id, new Set());
      merchants.get(r.id).add(ws);
      send(ws, 'merchant:state', { ...dispatcher.merchantState(r.id), restaurant: r });
      ws.on('message', (raw) => {
        if (!auth.verify(tokenFor(req, 'merchant'), 'merchant')) return ws.close(4401, 'session ended');
        let msg;
        try { msg = JSON.parse(raw); } catch { return send(ws, 'error', { error: 'bad json' }); }
        let ok = true;
        switch (msg.type) {
          case 'accept': ok = dispatcher.merchantAccept(r.id, msg.orderId, msg.prepMin); break;
          case 'reject': ok = dispatcher.merchantReject(r.id, msg.orderId, String(msg.reason ?? 'restaurant_rejected').slice(0, 40)); break;
          case 'ready': ok = dispatcher.merchantReady(r.id, msg.orderId); break;
          case 'settings': ok = !!dispatcher.updateMerchant(r.id, msg); break;
          case 'sync': send(ws, 'merchant:state', { ...dispatcher.merchantState(r.id), restaurant: r }); break;
          default: ok = false;
        }
        if (!ok) send(ws, 'error', { error: 'rejected', request: msg.type, orderId: msg.orderId });
      });
      ws.on('close', () => merchants.get(r.id)?.delete(ws));
      return;
    }

    if (role === 'customer' && !q.get('orderId')) { // inbox: notifications for this customer on any screen
      const me = userOf(req, 'customer');
      if (!me) return ws.close(4401, 'login required');
      if (!inboxes.has(me.id)) inboxes.set(me.id, new Set());
      inboxes.get(me.id).add(ws);
      send(ws, 'inbox', { unread: notifier.list(me.id, 0).unread });
      ws.on('close', () => { inboxes.get(me.id)?.delete(ws); if (!inboxes.get(me.id)?.size) inboxes.delete(me.id); });
      return;
    }

    if (role === 'customer') {
      const me = userOf(req, 'customer');
      if (!me) return ws.close(4401, 'login required');
      const orderId = q.get('orderId');
      const order = dispatcher.orders.get(orderId);
      if (!order || order.customerId !== me.id) return ws.close(4004, 'unknown order');
      if (!customers.has(orderId)) customers.set(orderId, new Set());
      customers.get(orderId).add(ws);
      send(ws, 'order:update', dispatcher.publicOrder(order));
      ws.on('close', () => customers.get(orderId)?.delete(ws));
      return;
    }

    if (role === 'rider') {
      const me = userOf(req, 'rider');
      if (!me) return ws.close(4401, 'login required');
      const riderId = me.riderCode; // never the id the client claims
      riders.get(riderId)?.close(4001, 'replaced by new connection');
      riders.set(riderId, ws);
      send(ws, 'rider:state', dispatcher.riderState(riderId));
      ws.on('message', (raw) => {
        if (!auth.verify(tokenFor(req, 'rider'), 'rider')) return ws.close(4401, 'session ended');
        let msg;
        try { msg = JSON.parse(raw); } catch { return send(ws, 'error', { error: 'bad json' }); }
        let ok = true;
        try {
          switch (msg.type) {
            case 'location': dispatcher.updateRiderLocation(riderId, msg.lat, msg.lng); break;
            case 'accept': ok = dispatcher.acceptOffer(riderId, msg.jobId); break;
            case 'decline': ok = dispatcher.declineOffer(riderId, msg.jobId, 'declined'); break;
            case 'status': ok = dispatcher.advanceOrder(riderId, msg.orderId, msg.status); break;
            case 'offline': dispatcher.setRiderOffline(riderId); pushRiderState(riderId); break;
            default: ok = false;
          }
        } catch (err) { return send(ws, 'error', { error: err.message, request: msg.type }); }
        if (!ok) send(ws, 'error', { error: 'rejected', request: msg.type, jobId: msg.jobId, orderId: msg.orderId });
      });
      ws.on('close', () => {
        if (riders.get(riderId) === ws) { riders.delete(riderId); dispatcher.setRiderOffline(riderId); }
      });
      return;
    }

    ws.close(4000, 'unknown role');
  });

  return {
    server, dispatcher, auth, payments, wallets, notifier, store, restored, ai, ledger, promotions, social,
    listen: (port = 3000) => new Promise((r) => server.listen(port, () => r(server.address().port))),
    close: () => new Promise((r) => {
      dispatcher.shutdown();
      notifier.removeAllListeners();
      for (const c of wss.clients) c.terminate();
      wss.close(() => server.close(() => r()));
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = process.env.DEMO !== '0';
  const dataDir = fileURLToPath(new URL('../data/', import.meta.url));
  const store = new Store(process.env.DB_PATH ?? path.join(dataDir, 'delivery.db'));
  const auth = new Auth({ store });
  const imported = auth.importLegacyFile(process.env.AUTH_DB ?? path.join(dataDir, 'users.json'));
  if (imported) console.log(`  imported ${imported} accounts from the old users.json`);
  const generated = auth.seedDemo(demo
    ? { restaurants: RESTAURANTS, simRiders: 40, simPassword: process.env.SIM_PASSWORD, adminPassword: process.env.ADMIN_PASSWORD }
    : { demo: false, adminPassword: process.env.ADMIN_PASSWORD });
  const app = createServer({ timeScale: Number(process.env.TIME_SCALE) || 1 }, { auth, store, secureCookies: process.env.COOKIE_SECURE === '1',
    notify: { subject: process.env.VAPID_SUBJECT || undefined }, ai: AI.fromEnv(), social: new SocialAuth(socialConfigFromEnv()),
    payments: { promptPayId: process.env.PROMPTPAY_ID || undefined, accountName: process.env.PROMPTPAY_NAME || undefined,
                webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || null, allowSimulate: demo } });
  // Demo promotions, created once on an empty database so the apps have something to show.
  if (demo && !store.promos().length) {
    app.promotions.create('platform', { name: 'ส่งฟรีออเดอร์แรก', kind: 'free_delivery', firstOrderOnly: true }, 'demo');
    app.promotions.create('platform', { name: 'อิ่มไวลด 40', kind: 'amount', value: 40, minSubtotal: 200, code: 'IMWAI40', public: true, perCustomer: 1 }, 'demo');
    app.promotions.create('somtam-silom', { name: 'ส้มตำลด 10%', kind: 'percent', value: 10, maxDiscount: 30, minSubtotal: 100 }, 'demo');
    app.promotions.create('padthai-banthat', { name: 'ผัดไทยลด 25', kind: 'amount', value: 25, code: 'PADTHAI25', public: true, perCustomer: 2 }, 'demo');
  }
  const port = await app.listen(Number(process.env.PORT) || 3000);
  console.log(`database ${store.path} (schema v${store.version}): ${Object.entries(store.counts()).map(([k, v]) => `${v} ${k}`).join(', ')}; resumed ${app.restored.resumed} unfinished orders`);
  const stop = async (sig) => { console.log(`${sig}: closing`); await app.close(); store.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  console.log(`server on http://localhost:${port}   landing /   customer /customer   rider /rider   restaurant /merchant   ops /ops`);
  if (generated) console.log(`\n  admin login: username "admin", password "${generated}"  (shown once; set ADMIN_PASSWORD to choose your own)\n`);
  if (demo) console.log('  demo accounts enabled (DEMO=0 to disable): see README "Demo accounts"');
  if (app.payments.isDemoAccount) console.log('  PromptPay: demo QR to 000-000-0000 (no real money can move). Set PROMPTPAY_ID to receive payments.');
  if (!process.env.PAYMENT_WEBHOOK_SECRET) console.log('  PromptPay: no PAYMENT_WEBHOOK_SECRET, so payments are confirmed by an admin in /ops' + (demo ? ' or simulated in demo mode' : ''));
}
