// SQLite storage (Node's built-in node:sqlite, no extra packages).
//
// Every change is written through as it happens (synchronously, so a payment is on disk
// before the HTTP response that confirmed it). Rows keep a few indexed columns for lookups
// plus the full record as JSON, so the record shape can grow without schema churn.
//
//   const store = new Store('data/delivery.db');   // or ':memory:' in tests
//   store.saveOrder(order); store.load(); store.backup('backup.db');

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

// Each entry runs once, in order; the applied version is stored in the database.
const MIGRATIONS = [
  `CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT NOT NULL, phone TEXT NOT NULL, data TEXT NOT NULL);
   CREATE UNIQUE INDEX users_role_phone ON users(role, phone);
   CREATE TABLE sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL);
   CREATE INDEX sessions_user ON sessions(user_id);
   CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT, restaurant_key TEXT NOT NULL, status TEXT NOT NULL,
                        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX orders_customer ON orders(customer_id, created_at);
   CREATE INDEX orders_restaurant ON orders(restaurant_key, created_at);
   CREATE INDEX orders_status ON orders(status);
   CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, rider_id TEXT, data TEXT NOT NULL);
   CREATE INDEX jobs_status ON jobs(status);
   CREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE, ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
                          method TEXT NOT NULL, amount REAL NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX payments_status ON payments(status);
   CREATE TABLE ratings (order_id TEXT PRIMARY KEY, rider_id TEXT, restaurant_key TEXT, at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX ratings_rider ON ratings(rider_id);
   CREATE INDEX ratings_restaurant ON ratings(restaurant_key);
   CREATE TABLE merchants (key TEXT PRIMARY KEY, data TEXT NOT NULL);
   CREATE TABLE riders (id TEXT PRIMARY KEY, data TEXT NOT NULL);
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // v2: customer wallet. Amounts are integer satang. The CHECK makes a negative balance impossible
  // even if application code had a bug; UNIQUE(user, type, ref) makes every credit/debit idempotent.
  `CREATE TABLE wallets (user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0), updated_at INTEGER NOT NULL);
   CREATE TABLE wallet_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, type TEXT NOT NULL, amount INTEGER NOT NULL,
                                balance_after INTEGER NOT NULL, ref TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL,
                                UNIQUE (user_id, type, ref));
   CREATE INDEX wallet_entries_user ON wallet_entries(user_id, id);
   CREATE TABLE topups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
                        amount REAL NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX topups_user ON topups(user_id, created_at);`,
  // v3: wallet-to-wallet transfers. UNIQUE(from_user, idem_key) makes a retried send a no-op.
  `CREATE TABLE transfers (id TEXT PRIMARY KEY, from_user TEXT NOT NULL, to_user TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
                           note TEXT, idem_key TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (from_user, idem_key));
   CREATE INDEX transfers_from ON transfers(from_user, created_at);
   CREATE INDEX transfers_to ON transfers(to_user, created_at);`,
  // v4: notifications inbox and Web Push subscriptions. UNIQUE(user, dedupe) means a retried
  // event (gateway webhook sent twice, etc.) notifies once.
  `CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
                               body TEXT NOT NULL, url TEXT, data TEXT, dedupe TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER,
                               UNIQUE (user_id, dedupe));
   CREATE INDEX notifications_user ON notifications(user_id, id);
   CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
                                    created_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);`,
  // v5: help-chat tickets for staff (opened by the AI assistant when a person has to step in)
  `CREATE TABLE support_tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL,
                                 order_id TEXT, transcript TEXT, status TEXT NOT NULL DEFAULT 'OPEN', created_at INTEGER NOT NULL, closed_at INTEGER);
   CREATE INDEX support_tickets_status ON support_tickets(status, id);`,
  // v6: promotions and discount codes. A use is one row per (promotion, order); cancelling the order
  // voids it. UNIQUE(code) keeps codes unambiguous across restaurants and the platform.
  `CREATE TABLE promotions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, code TEXT UNIQUE, created_at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX promotions_owner ON promotions(owner);
   CREATE TABLE promo_redemptions (id INTEGER PRIMARY KEY AUTOINCREMENT, promo_id TEXT NOT NULL, order_id TEXT NOT NULL, customer_id TEXT,
                                   amount INTEGER NOT NULL CHECK (amount >= 0), status TEXT NOT NULL DEFAULT 'ACTIVE',
                                   created_at INTEGER NOT NULL, voided_at INTEGER, UNIQUE (promo_id, order_id));
   CREATE INDEX promo_redemptions_promo ON promo_redemptions(promo_id, status);
   CREATE INDEX promo_redemptions_order ON promo_redemptions(order_id);`,
  // v7: social logins. One provider account belongs to one of our users; a user can link several.
  `CREATE TABLE social_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT,
                                   created_at INTEGER NOT NULL, last_login_at INTEGER, PRIMARY KEY (provider, subject));
   CREATE INDEX social_identities_user ON social_identities(user_id);`,
];

const FINAL = ['DELIVERED', 'NO_RIDER', 'CANCELLED'];

// Sets do not survive JSON; store them as arrays.
const toJson = (obj) => JSON.stringify(obj, (k, v) => (v instanceof Set ? [...v] : v));

export class Store {
  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.path = path;
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600); // accounts and payments: owner only
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.#migrate();
    const q = (sql) => this.db.prepare(sql);
    this.st = {
      user: q('INSERT INTO users (id, role, phone, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET role = excluded.role, phone = excluded.phone, data = excluded.data'),
      session: q('INSERT OR REPLACE INTO sessions (hash, user_id, role, expires_at) VALUES (?, ?, ?, ?)'),
      delSession: q('DELETE FROM sessions WHERE hash = ?'),
      delUserSessions: q('DELETE FROM sessions WHERE user_id = ?'),
      purgeSessions: q('DELETE FROM sessions WHERE expires_at <= ?'),
      order: q(`INSERT INTO orders (id, customer_id, restaurant_key, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, data = excluded.data`),
      delJob: q('DELETE FROM jobs WHERE id = ?'),
      job: q('INSERT INTO jobs (id, status, rider_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, rider_id = excluded.rider_id, data = excluded.data'),
      payment: q(`INSERT INTO payments (id, order_id, ref, status, method, amount, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data`),
      rating: q('INSERT OR REPLACE INTO ratings (order_id, rider_id, restaurant_key, at, data) VALUES (?, ?, ?, ?, ?)'),
      merchant: q('INSERT OR REPLACE INTO merchants (key, data) VALUES (?, ?)'),
      rider: q('INSERT OR REPLACE INTO riders (id, data) VALUES (?, ?)'),
      setting: q('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
      walletGet: q('SELECT balance FROM wallets WHERE user_id = ?'),
      walletSet: q('INSERT INTO wallets (user_id, balance, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at'),
      entryFind: q('SELECT * FROM wallet_entries WHERE user_id = ? AND type = ? AND ref = ?'),
      entryAdd: q('INSERT INTO wallet_entries (user_id, type, amount, balance_after, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      entries: q('SELECT id, type, amount, balance_after, ref, note, created_at FROM wallet_entries WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
      transferAdd: q('INSERT INTO transfers (id, from_user, to_user, amount, note, idem_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      transferByKey: q('SELECT * FROM transfers WHERE from_user = ? AND idem_key = ?'),
      transferGet: q('SELECT * FROM transfers WHERE id = ?'),
      sentSince: q('SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n FROM transfers WHERE from_user = ? AND created_at >= ?'),
      transfersRecent: q('SELECT * FROM transfers ORDER BY created_at DESC LIMIT ?'),
      noteAdd: q('INSERT OR IGNORE INTO notifications (user_id, type, title, body, url, data, dedupe, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      noteByDedupe: q('SELECT * FROM notifications WHERE user_id = ? AND dedupe = ?'),
      notes: q('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
      unread: q('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL'),
      readAll: q('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL'),
      readOne: q('UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL'),
      subAdd: q(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, failures = 0`),
      subsOf: q('SELECT * FROM push_subscriptions WHERE user_id = ?'),
      subDel: q('DELETE FROM push_subscriptions WHERE endpoint = ?'),
      subDelUser: q('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?'),
      subFail: q('UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = ?'),
      subOk: q('UPDATE push_subscriptions SET failures = 0 WHERE endpoint = ?'),
      promoSave: q(`INSERT INTO promotions (id, owner, code, created_at, data) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET data = excluded.data`),
      promoGet: q('SELECT data FROM promotions WHERE id = ?'),
      promoByCode: q('SELECT data FROM promotions WHERE code = ?'),
      promosAll: q('SELECT data FROM promotions ORDER BY created_at DESC'),
      promosOf: q('SELECT data FROM promotions WHERE owner = ? ORDER BY created_at DESC'),
      promoStats: q(`SELECT COUNT(*) AS uses, COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(customer_id = ?), 0) AS mine
                     FROM promo_redemptions WHERE promo_id = ? AND status = 'ACTIVE'`),
      redeemAdd: q('INSERT INTO promo_redemptions (promo_id, order_id, customer_id, amount, created_at) VALUES (?, ?, ?, ?, ?)'),
      redeemVoid: q("UPDATE promo_redemptions SET status = 'VOID', voided_at = ? WHERE order_id = ? AND status = 'ACTIVE'"),
      ordersByCustomer: q("SELECT COUNT(*) AS n FROM orders WHERE customer_id = ? AND status NOT IN ('CANCELLED', 'NO_RIDER')"),
      socialGet: q('SELECT * FROM social_identities WHERE provider = ? AND subject = ?'),
      socialOf: q('SELECT provider, name, created_at, last_login_at FROM social_identities WHERE user_id = ? ORDER BY provider'),
      socialAdd: q('INSERT INTO social_identities (provider, subject, user_id, name, created_at) VALUES (?, ?, ?, ?, ?)'),
      socialSeen: q('UPDATE social_identities SET last_login_at = ?, name = COALESCE(?, name) WHERE provider = ? AND subject = ?'),
      socialDel: q('DELETE FROM social_identities WHERE user_id = ? AND provider = ?'),
      ticketAdd: q('INSERT INTO support_tickets (user_id, topic, summary, order_id, transcript, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      tickets: q('SELECT * FROM support_tickets WHERE (? IS NULL OR status = ?) ORDER BY id DESC LIMIT ?'),
      ticketOpenFor: q("SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND status = 'OPEN'"),
      ticketClose: q("UPDATE support_tickets SET status = 'CLOSED', closed_at = ? WHERE id = ? AND status = 'OPEN'"),
      topup: q(`INSERT INTO topups (id, user_id, ref, status, amount, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data`),
    };
  }

  #migrate() {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.db.prepare('SELECT version FROM schema_version').get();
    let v = row ? row.version : 0;
    if (!row) this.db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
    while (v < MIGRATIONS.length) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[v]);
        this.db.prepare('UPDATE schema_version SET version = ?').run(v + 1);
      });
      v += 1;
    }
    this.version = v;
  }

  /** Run fn inside one transaction (all or nothing). Nested calls join the outer one. */
  transaction(fn) {
    if (this.inTx) return fn();
    this.inTx = true;
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
    finally { this.inTx = false; }
  }

  // ---------- writes ----------
  saveUser(u) { this.st.user.run(u.id, u.role, u.phone, toJson(u)); }
  saveSession(hash, s) { this.st.session.run(hash, s.userId, s.role, s.expiresAt); }
  deleteSession(hash) { this.st.delSession.run(hash); }
  deleteUserSessions(userId) { this.st.delUserSessions.run(userId); }
  saveOrder(o) { this.st.order.run(o.id, o.customerId ?? null, o.restaurantKey, o.status, o.createdAt, Date.now(), toJson(o)); }
  saveJob(j) { this.st.job.run(j.id, j.status, j.riderId ?? null, toJson(j)); }
  deleteJob(id) { this.st.delJob.run(id); }
  savePayment(p) { this.st.payment.run(p.id, p.orderId, p.ref, p.status, p.method, p.amount, p.createdAt, toJson(p)); }
  saveRating(r) { this.st.rating.run(r.orderId, r.riderId ?? null, r.restaurantKey ?? null, r.at, toJson(r)); }
  saveMerchant(m) { this.st.merchant.run(m.key, toJson(m)); }
  saveRider(r) { this.st.rider.run(r.id, toJson(r)); }
  saveSetting(key, value) { this.st.setting.run(key, toJson(value)); }
  addTransfer(t) { this.st.transferAdd.run(t.id, t.fromUser, t.toUser, t.amount, t.note ?? null, t.idemKey, t.createdAt); }
  transferByKey(fromUser, key) { return this.#transferRow(this.st.transferByKey.get(fromUser, key)); }
  transfer(id) { return this.#transferRow(this.st.transferGet.get(id)); }
  sentSince(fromUser, since) { const r = this.st.sentSince.get(fromUser, since); return { total: r.total, count: r.n }; }
  recentTransfers(limit = 50) { return this.st.transfersRecent.all(limit).map((r) => this.#transferRow(r)); }
  #transferRow(r) { return r ? { id: r.id, fromUser: r.from_user, toUser: r.to_user, amount: r.amount, note: r.note, idemKey: r.idem_key, createdAt: r.created_at } : null; }
  // ---------- notifications ----------
  /** Returns the stored row, or null when this (user, dedupe) was already notified. */
  addNotification(n) {
    const r = this.st.noteAdd.run(n.userId, n.type, n.title, n.body, n.url ?? null, n.data ? toJson(n.data) : null, n.dedupe, n.createdAt);
    return r.changes ? this.#noteRow(this.st.noteByDedupe.get(n.userId, n.dedupe)) : null;
  }
  notifications(userId, limit = 50) { return this.st.notes.all(userId, limit).map((r) => this.#noteRow(r)); }
  unreadCount(userId) { return this.st.unread.get(userId).n; }
  markRead(userId, id, now) { return (id == null ? this.st.readAll.run(now, userId) : this.st.readOne.run(now, userId, id)).changes; }
  #noteRow(r) { return { id: r.id, type: r.type, title: r.title, body: r.body, url: r.url, data: r.data ? JSON.parse(r.data) : null, createdAt: r.created_at, readAt: r.read_at }; }
  savePushSubscription(userId, sub, now) { this.st.subAdd.run(sub.endpoint, userId, sub.keys.p256dh, sub.keys.auth, now); }
  pushSubscriptions(userId) { return this.st.subsOf.all(userId).map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth }, failures: r.failures })); }
  deletePushSubscription(endpoint, userId) { return (userId ? this.st.subDelUser.run(endpoint, userId) : this.st.subDel.run(endpoint)).changes; }
  pushFailed(endpoint) { this.st.subFail.run(endpoint); }
  pushOk(endpoint) { this.st.subOk.run(endpoint); }
  setting(key) { const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? JSON.parse(r.value) : null; }

  // ---------- promotions (amounts in satang) ----------
  savePromo(p) { this.st.promoSave.run(p.id, p.owner, p.code ?? null, p.createdAt, toJson(p)); }
  promo(id) { const r = this.st.promoGet.get(id); return r ? JSON.parse(r.data) : null; }
  promoByCode(code) { const r = this.st.promoByCode.get(code); return r ? JSON.parse(r.data) : null; }
  promos(owner = null) { return (owner ? this.st.promosOf.all(owner) : this.st.promosAll.all()).map((r) => JSON.parse(r.data)); }
  promoStats(id, customerId = null) { const r = this.st.promoStats.get(customerId, id); return { uses: r.uses, amount: r.amount, mine: r.mine }; }
  addRedemption(x) { this.st.redeemAdd.run(x.promoId, x.orderId, x.customerId ?? null, x.amount, x.createdAt); }
  voidRedemptions(orderId, now) { return this.st.redeemVoid.run(now, orderId).changes; }
  customerOrderCount(customerId) { return this.st.ordersByCustomer.get(customerId).n; }

  // ---------- social logins ----------
  socialIdentity(provider, subject) { return this.st.socialGet.get(provider, subject) ?? null; }
  socialOf(userId) { return this.st.socialOf.all(userId).map((r) => ({ provider: r.provider, name: r.name, linkedAt: r.created_at, lastLoginAt: r.last_login_at })); }
  linkSocial(provider, subject, userId, name, now) { this.st.socialAdd.run(provider, subject, userId, name ?? null, now); }
  socialSeen(provider, subject, name, now) { this.st.socialSeen.run(now, name ?? null, provider, subject); }
  unlinkSocial(userId, provider) { return this.st.socialDel.run(userId, provider).changes > 0; }

  addTicket(t) {
    const r = this.st.ticketAdd.run(t.userId, t.topic, t.summary, t.orderId || null, t.transcript ? toJson(t.transcript) : null, t.createdAt);
    return Number(r.lastInsertRowid);
  }
  tickets(status = null, limit = 50) {
    return this.st.tickets.all(status, status, limit).map((r) => ({ id: r.id, userId: r.user_id, topic: r.topic, summary: r.summary, orderId: r.order_id,
      transcript: r.transcript ? JSON.parse(r.transcript) : [], status: r.status, createdAt: r.created_at, closedAt: r.closed_at }));
  }
  openTicketCount(userId) { return this.st.ticketOpenFor.get(userId).n; }
  closeTicket(id, now) { return this.st.ticketClose.run(now, id).changes > 0; }

  saveTopup(t) { this.st.topup.run(t.id, t.customerId, t.ref, t.status, t.amount, t.createdAt, toJson(t)); }

  // ---------- wallet (amounts in satang) ----------
  walletBalance(userId) { return this.st.walletGet.get(userId)?.balance ?? 0; }
  walletEntry(userId, type, ref) { return this.st.entryFind.get(userId, type, ref) ?? null; }
  walletEntries(userId, limit = 50) { return this.st.entries.all(userId, limit); }
  /** Apply one signed amount and record it. Caller runs this inside a transaction. */
  walletApply(userId, amount, type, ref, note, now) {
    const balance = this.walletBalance(userId) + amount;
    this.st.walletSet.run(userId, balance, now); // CHECK (balance >= 0) rejects overdrafts
    this.st.entryAdd.run(userId, type, amount, balance, ref, note ?? null, now);
    return balance;
  }

  // ---------- reads ----------
  #all(sql, ...args) { return this.db.prepare(sql).all(...args).map((r) => JSON.parse(r.data)); }

  loadAuth(now = Date.now()) {
    this.st.purgeSessions.run(now);
    return {
      users: this.#all('SELECT data FROM users'),
      sessions: this.db.prepare('SELECT hash, user_id, role, expires_at FROM sessions').all()
        .map((s) => [s.hash, { userId: s.user_id, role: s.role, expiresAt: s.expires_at }]),
    };
  }

  /**
   * What the running system needs in memory: every unfinished order, finished orders of the last
   * `keepDays` (history screens, today's stats), their jobs and payments, all ratings (scores),
   * merchants, rider stats and settings. Older finished orders stay in the database only.
   */
  loadState({ keepDays = 7, now = Date.now() } = {}) {
    const since = now - keepDays * 24 * 3600_000;
    const orders = this.#all(`SELECT data FROM orders WHERE status NOT IN (${FINAL.map(() => '?').join(',')}) OR created_at >= ? ORDER BY created_at`, ...FINAL, since);
    const ids = new Set(orders.map((o) => o.id));
    const payments = this.#all('SELECT data FROM payments WHERE status IN (\'PENDING\', \'REFUND_PENDING\') OR created_at >= ?', since)
      .filter((p) => ids.has(p.orderId) || p.status === 'REFUND_PENDING');
    const jobs = this.#all(`SELECT data FROM jobs WHERE status IN ('SEARCHING', 'OFFERED', 'ACTIVE')`);
    const topups = this.#all('SELECT data FROM topups WHERE status = \'PENDING\' OR created_at >= ?', since);
    const settings = Object.fromEntries(this.db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, JSON.parse(r.value)]));
    return {
      orders, jobs, payments, settings, topups,
      ratings: this.#all('SELECT data FROM ratings ORDER BY at'),
      merchants: this.#all('SELECT data FROM merchants'),
      riders: this.#all('SELECT data FROM riders'),
    };
  }

  counts() {
    const c = (t) => this.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
    return { users: c('users'), orders: c('orders'), payments: c('payments'), ratings: c('ratings'), jobs: c('jobs'), wallets: c('wallets'), topups: c('topups'), transfers: c('transfers') };
  }

  /** Consistent copy of the live database to `path` (safe while the server runs). */
  backup(path) {
    mkdirSync(dirname(path), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close() { if (!this.closed) { this.closed = true; this.db.close(); } }
}
