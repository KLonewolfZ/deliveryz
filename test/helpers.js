// Test helpers: real accounts and sessions (no auth bypass anywhere).
import WebSocket from 'ws';

let n = 0;
const phone = () => `08${String(10_000_000 + (++n) * 7919 % 89_999_999).padStart(8, '0')}`;

/** Create an active account of `role` and a session for it. Returns { user, cookie, code }. */
export function as(app, role, extra = {}) {
  const user = app.auth.createUser({ role, phone: role === 'admin' ? 'admin' : phone(), password: 'test-pass-123', name: `test ${role}`, ...extra });
  const token = app.auth.issueSession(user);
  return { user, cookie: `sid_${role}=${token}`, code: user.riderCode };
}

export const wsAs = (port, query, cookie) => new WebSocket(`ws://localhost:${port}/ws?${query}`, { headers: cookie ? { cookie } : {} });

export const http = (base, cookie) => ({
  get: (p) => fetch(base + p, { headers: cookie ? { cookie } : {} }),
  post: (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body ?? {}) }),
});

export const next = (ws, type) => new Promise((resolve) => {
  const h = (raw) => { const m = JSON.parse(raw); if (m.type === type) { ws.off('message', h); resolve(m.data); } };
  ws.on('message', h);
});
export const closed = (ws) => new Promise((resolve) => ws.once('close', (code) => resolve(code)));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
