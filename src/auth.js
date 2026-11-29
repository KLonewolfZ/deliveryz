// Accounts, passwords and sessions for the four roles: customer, rider, merchant, admin.
//
// - Login with phone number + password (admin logs in with the username "admin").
//   Passwords are hashed with scrypt + per-user salt; compared in constant time.
// - Sessions: random 256-bit token in an HttpOnly, SameSite=Lax cookie named per role
//   (sid_customer, sid_rider, ...), so one browser can be a customer and a rider at once.
//   Only a SHA-256 of the token is stored server-side.
// - Riders sign up and wait for admin approval. Merchant accounts are created by an admin
//   (or seeded in demo mode) and are tied to one restaurant.
// - Failed logins are rate limited per account and per IP.
// - Users and sessions are saved in the database (src/store.js) as they change; without a
//   store everything stays in memory (tests).

import { randomBytes, scryptSync, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';

export const ROLES = ['customer', 'rider', 'merchant', 'admin'];
const SESSION_TTL_MS = 30 * 24 * 3600_000;
const MAX_FAILS = 5;
const LOCK_MS = 10 * 60_000;

export class AuthError extends Error {
  constructor(code, message, detail) { super(message); this.code = code; this.detail = detail; }
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Thai mobile numbers: 10 digits starting 06/08/09; accepts +66 and separators. */
export function normalizePhone(input) {
  const raw = String(input ?? '').trim();
  if (raw.toLowerCase() === 'admin') return 'admin';
  let d = raw.replace(/[\s-]/g, '');
  if (d.startsWith('+66')) d = '0' + d.slice(3);
  return /^0\d{9}$/.test(d) ? d : null;
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(password, salt, 64).toString('hex') };
}
const validPassword = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 200;
function checkPassword(password, salt, hash) {
  const a = scryptSync(String(password), salt, 64);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class Auth {
  constructor({ store = null, now = Date.now } = {}) {
    this.store = store;
    this.now = now;
    this.users = new Map(); // id -> user
    this.sessions = new Map(); // sha256(token) -> { userId, role, expiresAt }
    this.fails = new Map(); // key -> { count, until }
    if (store) {
      const { users, sessions } = store.loadAuth(this.now());
      for (const u of users) this.users.set(u.id, u);
      for (const [k, s] of sessions) this.sessions.set(k, s);
    }
  }

  /**
   * One-time import of the accounts file used before the database existed (data/users.json).
   * Existing accounts win; the file is renamed so it is not imported twice.
   */
  importLegacyFile(path) {
    let data;
    try { data = JSON.parse(readFileSync(path, 'utf8')); } catch (err) { if (err.code === 'ENOENT') return 0; throw err; }
    let n = 0;
    const run = () => {
      for (const u of data.users ?? []) {
        if (this.users.has(u.id) || this.find(u.role, u.phone)) continue;
        this.users.set(u.id, u); this.store?.saveUser(u); n += 1;
      }
      for (const [k, s] of data.sessions ?? []) {
        if (s.expiresAt > this.now() && this.users.has(s.userId) && !this.sessions.has(k)) { this.sessions.set(k, s); this.store?.saveSession(k, s); }
      }
    };
    this.store ? this.store.transaction(run) : run();
    renameSync(path, `${path}.imported`);
    return n;
  }

  find(role, phone) {
    for (const u of this.users.values()) if (u.role === role && u.phone === phone) return u;
    return null;
  }
  get(id) { return this.users.get(id) ?? null; }
  byRiderCode(code) { for (const u of this.users.values()) if (u.role === 'rider' && u.riderCode === code) return u; return null; }

  publicUser(u) {
    if (!u) return null;
    const { id, role, phone, name, status, riderCode, vehiclePlate, restaurantId, createdAt } = u;
    return { id, role, phone, name, status, riderCode, vehiclePlate, restaurantId, createdAt, hasPassword: !!u.hash };
  }

  /** Create an account. Validates everything; used by signup, admin and demo seeding. */
  createUser({ role, phone, password, name, status = 'active', riderCode, vehiclePlate, restaurantId, passwordless = false }) {
    if (!ROLES.includes(role)) throw new AuthError(400, 'unknown role');
    const p = normalizePhone(phone);
    if (!p || (p === 'admin' && role !== 'admin')) throw new AuthError(400, 'invalid phone', 'phone');
    // Social-login customers may start without a password (they set one before sending money).
    if (passwordless ? role !== 'customer' : !validPassword(password)) throw new AuthError(400, 'password must be at least 8 characters', 'password');
    const cleanName = String(name ?? '').trim().slice(0, 60);
    if (!cleanName) throw new AuthError(400, 'name required', 'name');
    if (this.find(role, p)) throw new AuthError(409, 'phone already registered', 'phone');
    if (role === 'merchant' && !restaurantId) throw new AuthError(400, 'merchant needs a restaurant');
    let code = riderCode;
    if (role === 'rider') {
      if (code && this.byRiderCode(code)) throw new AuthError(409, 'rider code taken');
      while (!code || this.byRiderCode(code)) code = `RD${String(Math.floor(1000 + Math.random() * 9000))}`;
    }
    const { salt, hash } = passwordless ? { salt: null, hash: null } : hashPassword(password);
    const user = { id: randomUUID(), role, phone: p, name: cleanName, salt, hash, status, createdAt: this.now(),
                   ...(role === 'rider' ? { riderCode: code, vehiclePlate: String(vehiclePlate ?? '').trim().slice(0, 20) } : {}),
                   ...(role === 'merchant' ? { restaurantId } : {}) };
    this.users.set(user.id, user);
    this.store?.saveUser(user);
    return user;
  }

  /** Self-service sign-up: customers are active at once, riders wait for approval. */
  signup({ role, phone, password, name, vehiclePlate }) {
    if (role !== 'customer' && role !== 'rider') throw new AuthError(403, 'sign-up is only for customers and riders');
    if (role === 'rider' && !String(vehiclePlate ?? '').trim()) throw new AuthError(400, 'vehicle plate required', 'vehiclePlate');
    return this.createUser({ role, phone, password, name, vehiclePlate, status: role === 'rider' ? 'pending' : 'active' });
  }

  #failKey(kind, v) { return `${kind}:${v}`; }
  #locked(key) { const f = this.fails.get(key); return f && f.until > this.now(); }
  #fail(key) {
    const f = this.fails.get(key) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= MAX_FAILS) { f.until = this.now() + LOCK_MS; f.count = 0; }
    this.fails.set(key, f);
  }

  /** Check credentials and return { token, user }. Same error for unknown phone and wrong password. */
  login({ role, phone, password }, ip = 'unknown') {
    if (!ROLES.includes(role)) throw new AuthError(400, 'unknown role');
    const p = normalizePhone(phone);
    const accKey = this.#failKey('acct', `${role}:${p}`), ipKey = this.#failKey('ip', ip);
    if (this.#locked(accKey) || this.#locked(ipKey)) throw new AuthError(429, 'too many attempts, try again later');
    const u = p ? this.find(role, p) : null;
    // Always run scrypt so response time does not reveal whether the phone exists.
    const ok = checkPassword(password ?? '', u?.salt ?? '00', u?.hash ?? '00'.repeat(64));
    if (!u || !ok) { this.#fail(accKey); this.#fail(ipKey); throw new AuthError(401, 'wrong phone or password'); }
    this.fails.delete(accKey);
    if (u.status === 'pending') throw new AuthError(403, 'account waiting for approval', 'pending');
    if (u.status !== 'active') throw new AuthError(403, 'account disabled', 'disabled');
    return { token: this.issueSession(u), user: u };
  }

  /**
   * Re-check the password of an already signed-in user before a sensitive action (sending money).
   * Shares the login lockout: 5 wrong passwords lock the account for 10 minutes everywhere.
   */
  confirmPassword(user, password) {
    if (!user.hash) throw new AuthError(409, 'set a password first', 'no_password');
    const key = this.#failKey('acct', `${user.role}:${user.phone}`);
    if (this.#locked(key)) throw new AuthError(429, 'too many attempts, try again later');
    if (!checkPassword(String(password ?? ''), user.salt, user.hash)) { this.#fail(key); throw new AuthError(401, 'wrong password', 'password'); }
    this.fails.delete(key);
  }

  /** Set a first password (social-login accounts) or change it (needs the current one). */
  setPassword(user, password, current) {
    if (user.hash) this.confirmPassword(user, current);
    if (!validPassword(password)) throw new AuthError(400, 'password must be at least 8 characters', 'password');
    Object.assign(user, hashPassword(password));
    this.store?.saveUser(user);
  }

  /** Simple sliding-window counter for things like recipient lookups. True when over the limit. */
  rateLimited(key, max, windowMs) {
    const now = this.now(), k = `rl:${key}`;
    const hits = (this.fails.get(k)?.hits ?? []).filter((t) => now - t < windowMs);
    hits.push(now);
    this.fails.set(k, { hits });
    return hits.length > max;
  }

  issueSession(user) {
    const token = randomBytes(32).toString('base64url');
    const s = { userId: user.id, role: user.role, expiresAt: this.now() + SESSION_TTL_MS };
    this.sessions.set(sha256(token), s);
    this.store?.saveSession(sha256(token), s);
    return token;
  }

  /** The active user behind a token for this role, or null. */
  verify(token, role) {
    if (!token) return null;
    const s = this.sessions.get(sha256(token));
    if (!s || s.role !== role) return null;
    if (s.expiresAt <= this.now()) { this.sessions.delete(sha256(token)); this.store?.deleteSession(sha256(token)); return null; }
    const u = this.users.get(s.userId);
    return u && u.status === 'active' ? u : null;
  }

  logout(token) { if (token && this.sessions.delete(sha256(token))) this.store?.deleteSession(sha256(token)); }

  setStatus(userId, status) {
    const u = this.users.get(userId);
    if (!u) return null;
    u.status = status;
    this.store?.saveUser(u);
    if (status !== 'active') {
      for (const [k, s] of this.sessions) if (s.userId === userId) this.sessions.delete(k);
      this.store?.deleteUserSessions(userId);
    }
    return u;
  }

  list(role, status) { return [...this.users.values()].filter((u) => u.role === role && (!status || u.status === status)); }

  /**
   * Demo accounts so the system can be tried at once. Never run with DEMO=0.
   * Returns the admin password if it had to be generated (printed once at startup).
   */
  seedDemo({ demo = true, restaurants = [], simRiders = 0, simPassword = 'sim-pass-1234', adminPassword } = {}) {
    let generated = null;
    if (!this.find('admin', 'admin')) {
      generated = adminPassword || randomBytes(9).toString('base64url');
      this.createUser({ role: 'admin', phone: 'admin', password: generated, name: 'ผู้ดูแลระบบ' });
      if (adminPassword) generated = null;
    }
    if (!demo) return generated;
    const ensure = (spec) => { if (!this.find(spec.role, normalizePhone(spec.phone))) this.createUser(spec); };
    ensure({ role: 'customer', phone: '0812345678', password: 'demo1234', name: 'ลูกค้าทดลอง' });
    ensure({ role: 'rider', phone: '0899999999', password: 'demo1234', name: 'ไรเดอร์ทดลอง', riderCode: 'RD0001', vehiclePlate: '1กข 1234' });
    restaurants.forEach((r, i) => ensure({ role: 'merchant', phone: `021000${String(i + 1).padStart(4, '0')}`, password: 'shop1234', name: r.name, restaurantId: r.id }));
    ensure({ role: 'customer', phone: '0900000000', password: simPassword, name: 'ลูกค้าจำลอง (simulator)' });
    for (let i = 1; i <= simRiders; i++) {
      ensure({ role: 'rider', phone: `09100${String(i).padStart(5, '0')}`, password: simPassword, name: `ไรเดอร์จำลอง ${i}`,
               riderCode: `SIM${String(i).padStart(2, '0')}`, vehiclePlate: 'SIM' });
    }
    return generated;
  }
}

// ---------- HTTP helpers ----------

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const cookieName = (role) => `sid_${role}`;

export function sessionCookie(role, token, { secure = false, clear = false } = {}) {
  return [`${cookieName(role)}=${clear ? '' : token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${clear ? 0 : Math.floor(SESSION_TTL_MS / 1000)}`, ...(secure ? ['Secure'] : [])].join('; ');
}
