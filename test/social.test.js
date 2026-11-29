import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { SocialAuth, socialConfigFromEnv } from '../src/social.js';
import { createServer } from '../src/server.js';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SECRETS = { line: 'line-channel-secret', google: 'google-secret', facebook: 'fb-secret', tiktok: 'tt-secret' };
const IDS = { line: '1650000000', google: 'g-client.apps.googleusercontent.com', facebook: '987654321', tiktok: 'awtiktokkey' };

/**
 * A fake LINE / Google / Facebook. It checks what the real ones check (client secret, PKCE verifier,
 * redirect URI) and answers like them. `who` decides which person "logs in" next.
 */
async function fakeProviders() {
  const grants = new Map(); // code -> { provider, nonce, challenge, redirectUri, sub, name }
  const f = { who: { sub: 'U1', name: 'สมศรี ไลน์' }, tamper: null, grants, lastMe: null };
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => {
      const u = new URL(req.url, 'http://x'), form = new URLSearchParams(body);
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const [, provider, what] = u.pathname.split('/');
      if (what === 'token') {
        const g = grants.get(form.get('code'));
        if (!g || g.provider !== provider) return send(400, { error: 'invalid_grant' });
        if (form.get('client_secret') !== SECRETS[provider] || form.get(provider === 'tiktok' ? 'client_key' : 'client_id') !== IDS[provider]) return send(401, { error: 'invalid_client' });
        if (form.get('redirect_uri') !== g.redirectUri) return send(400, { error: 'redirect_uri mismatch' });
        if (g.challenge && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== g.challenge) return send(400, { error: 'pkce failed' });
        grants.delete(form.get('code'));
        if (provider === 'facebook') return send(200, { access_token: `fbtoken-${g.sub}`, token_type: 'bearer' });
        if (provider === 'tiktok') return send(200, { access_token: `tttoken-${g.sub}`, open_id: f.tamper?.openId ?? g.sub, scope: 'user.info.basic', token_type: 'Bearer' });
        const claims = { iss: provider === 'line' ? 'https://access.line.me' : 'https://accounts.google.com', aud: IDS[provider], sub: g.sub, name: g.name,
          exp: Math.floor(Date.now() / 1000) + 3600, nonce: g.nonce, ...(f.tamper?.claims ?? {}) };
        const head = b64({ alg: provider === 'line' ? 'HS256' : 'RS256', typ: 'JWT' }), payload = b64(claims);
        const sig = provider === 'line' ? createHmac('sha256', f.tamper?.secret ?? SECRETS.line).update(`${head}.${payload}`).digest('base64url') : 'google-signature';
        return send(200, { access_token: 'at', id_token: `${head}.${payload}.${sig}` });
      }
      if (provider === 'tiktok' && what === 'me') {
        const sub = (req.headers.authorization ?? '').replace('Bearer tttoken-', '');
        if (!req.headers.authorization?.startsWith('Bearer tttoken-')) return send(401, { error: { code: 'access_token_invalid', message: 'bad token' } });
        return send(200, { data: { user: { open_id: sub, display_name: 'ติ๊กต๊อก สายกิน' } }, error: { code: 'ok', message: '' } });
      }
      if (provider === 'facebook' && what === 'me') {
        const token = u.searchParams.get('access_token');
        f.lastMe = u.searchParams;
        if (u.searchParams.get('appsecret_proof') !== createHmac('sha256', SECRETS.facebook).update(token).digest('hex')) return send(400, { error: { message: 'bad proof' } });
        return send(200, { id: token.replace('fbtoken-', ''), name: 'Fah Facebook' });
      }
      send(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://localhost:${srv.address().port}`;
  f.config = Object.fromEntries(['line', 'google', 'facebook', 'tiktok'].map((p) => [p, { clientId: IDS[p], clientSecret: SECRETS[p],
    authUrl: `${base}/${p}/authorize`, tokenUrl: `${base}/${p}/token`, meUrl: `${base}/${p}/me` }]));
  /** The person approves on the provider's page: the provider redirects back with a code. */
  f.approve = (authorizeUrl) => {
    const q = new URL(authorizeUrl).searchParams;
    const code = `code-${Math.random().toString(36).slice(2)}`;
    grants.set(code, { provider: new URL(authorizeUrl).pathname.split('/')[1], nonce: q.get('nonce'), challenge: q.get('code_challenge'),
      redirectUri: q.get('redirect_uri'), sub: f.who.sub, name: f.who.name });
    return `${q.get('redirect_uri')}?code=${code}&state=${q.get('state')}`;
  };
  f.close = () => new Promise((r) => srv.close(r));
  return f;
}

/** A browser: keeps cookies, does not follow redirects (so the test sees each hop). */
function browser(base) {
  const jar = new Map();
  const keep = (res) => { for (const c of res.headers.getSetCookie()) { const [kv, ...attrs] = c.split(';'); const [k, ...v] = kv.split('='); const gone = attrs.some((a) => /max-age=0/i.test(a)); if (gone || !v.join('=')) jar.delete(k.trim()); else jar.set(k.trim(), v.join('=')); } return res; };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    jar,
    get: (pathOrUrl) => fetch(pathOrUrl.startsWith('http') ? pathOrUrl : base + pathOrUrl, { redirect: 'manual', headers: { cookie: cookie() } }).then(keep),
    post: (p, body) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(), 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(keep),
  };
}

async function boot(fake) {
  const store = new Store(':memory:');
  const auth = new Auth({ store });
  const app = createServer({ batchWindowMs: 0 }, { auth, store, social: new SocialAuth({ providers: fake.config }) });
  const port = await app.listen(0);
  return { app, auth, store, base: `http://localhost:${port}`, stop: async () => { await app.close(); store.close(); } };
}

/** Click "log in with X" and approve: returns the response of our callback. */
async function socialLogin(b, fake, provider, next = '/customer/#/checkout', extra = '') {
  const start = await b.get(`/api/auth/social/${provider}/start?next=${encodeURIComponent(next)}${extra}`);
  assert.equal(start.status, 302);
  return b.get(fake.approve(start.headers.get('location')));
}

test('providers come from the environment; only configured ones are offered', () => {
  const c = socialConfigFromEnv({ LINE_CHANNEL_ID: '1', LINE_CHANNEL_SECRET: 's', GOOGLE_CLIENT_ID: 'only-id', TIKTOK_CLIENT_KEY: 'k', TIKTOK_CLIENT_SECRET: 's' });
  assert.deepEqual(Object.keys(c.providers), ['line', 'tiktok']);
  assert.ok(!('instagram' in new SocialAuth({ providers: { instagram: { clientId: 'x', clientSecret: 'y' } } }).providers), 'Instagram is not offered');
  assert.deepEqual(new SocialAuth(c).list(), [{ id: 'line', name: 'LINE' }, { id: 'tiktok', name: 'TikTok' }]);
  assert.deepEqual(new SocialAuth().list(), []);
});

test('LINE: first login asks for a phone, then signs straight in; state, PKCE and nonce are enforced', async () => {
  const fake = await fakeProviders();
  const s = await boot(fake);
  try {
    const b = browser(s.base);
    assert.deepEqual((await (await b.get('/api/auth/social/providers')).json()).providers.map((x) => x.id), ['line', 'google', 'facebook', 'tiktok']);

    const start = await b.get('/api/auth/social/line/start?next=' + encodeURIComponent('/customer/#/checkout'));
    const to = new URL(start.headers.get('location'));
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(to.searchParams.get('nonce') && to.searchParams.get('state'));
    assert.equal(to.searchParams.get('redirect_uri'), `${s.base}/api/auth/social/line/callback`);
    assert.ok(b.jar.get('soc_state'), 'state is also kept in this browser');

    // another browser cannot finish this login (login CSRF / stolen link)
    const other = browser(s.base);
    const back = fake.approve(start.headers.get('location'));
    const stolen = await other.get(back);
    assert.match(stolen.headers.get('location'), /social_error=failed/);

    const first = await b.get(back);
    assert.equal(first.headers.get('location'), '/customer/#/social-signup');
    assert.equal((await b.get(back)).headers.get('location').includes('social_error'), true, 'state works once');
    const pend = await (await b.get('/api/auth/social/pending')).json();
    assert.deepEqual(pend, { provider: 'line', providerName: 'LINE', name: 'สมศรี ไลน์' });
    assert.equal((await b.post('/api/auth/social/complete', { phone: '12345' })).status, 400);
    const done = await (await b.post('/api/auth/social/complete', { phone: '081-777-8888', name: 'สมศรี ใจงาม' })).json();
    assert.equal(done.user.name, 'สมศรี ใจงาม'); assert.equal(done.user.hasPassword, false); assert.equal(done.next, '/customer/#/checkout');
    assert.equal((await (await b.get('/api/auth/me?role=customer')).json()).user.phone, '0817778888');

    // no password yet: money can't be sent until one is set
    const me = s.auth.find('customer', '0817778888');
    s.app.wallets.credit(me.id, 100_00, 'topup', 'seed');
    s.auth.createUser({ role: 'customer', phone: '0822222222', password: 'friend-pass-1', name: 'เพื่อน' });
    const t = await b.post('/api/wallet/transfers', { phone: '0822222222', amount: 10, idempotencyKey: 'k', password: '' });
    assert.equal(t.status, 409); assert.equal((await t.json()).error, 'set a password first');
    assert.equal((await b.post('/api/me/password', { password: 'short' })).status, 400);
    assert.equal((await b.post('/api/me/password', { password: 'my-new-pass-1' })).status, 200);
    assert.equal((await b.post('/api/me/password', { password: 'another-pass-2', current: 'wrong' })).status, 401, 'changing needs the current one');
    assert.equal((await b.post('/api/wallet/transfers', { phone: '0822222222', amount: 10, idempotencyKey: 'k', password: 'my-new-pass-1' })).status, 201);

    // next time: straight in
    const fresh = browser(s.base);
    const again = await socialLogin(fresh, fake, 'line');
    assert.equal(again.headers.get('location'), '/customer/#/checkout');
    assert.equal((await (await fresh.get('/api/auth/me?role=customer')).json()).user.id, me.id);

    // forged or replayed tokens are refused
    fake.tamper = { secret: 'not-the-channel-secret' };
    assert.match((await socialLogin(browser(s.base), fake, 'line')).headers.get('location'), /social_error=failed/);
    fake.tamper = { claims: { nonce: 'someone-elses' } };
    assert.match((await socialLogin(browser(s.base), fake, 'line')).headers.get('location'), /social_error=failed/);
    fake.tamper = { claims: { aud: 'another-channel' } };
    assert.match((await socialLogin(browser(s.base), fake, 'line')).headers.get('location'), /social_error=failed/);
    fake.tamper = null;

    // the provider page said "cancel"
    const st = await b.get('/api/auth/social/line/start');
    const q = new URL(st.headers.get('location')).searchParams;
    assert.match((await b.get(`/api/auth/social/line/callback?error=access_denied&state=${q.get('state')}`)).headers.get('location'), /social_error=cancelled/);
    // only back into our customer app
    const evil = await socialLogin(browser(s.base), fake, 'line', 'https://evil.example/');
    assert.equal(evil.headers.get('location'), '/customer/');
  } finally { await s.stop(); await fake.close(); }
});

test('Google: attaching to a phone that already has an account needs that account\'s password', async () => {
  const fake = await fakeProviders();
  const s = await boot(fake);
  try {
    const owner = s.auth.createUser({ role: 'customer', phone: '0891112222', password: 'owner-pass-1', name: 'เจ้าของ' });
    fake.who = { sub: 'g-123', name: 'Attacker Google' };
    const b = browser(s.base);
    assert.equal((await socialLogin(b, fake, 'google')).headers.get('location'), '/customer/#/social-signup');
    const ask = await b.post('/api/auth/social/complete', { phone: '0891112222' });
    assert.equal(ask.status, 409, 'no password, no takeover'); assert.equal((await ask.json()).field, 'password');
    assert.equal((await b.post('/api/auth/social/complete', { phone: '0891112222', password: 'guess' })).status, 401);
    assert.equal((await (await b.get('/api/auth/me?role=customer')).json()).user, null);
    const ok = await (await b.post('/api/auth/social/complete', { phone: '0891112222', password: 'owner-pass-1' })).json();
    assert.equal(ok.user.id, owner.id); assert.equal(ok.linkedExisting, true);
    assert.deepEqual(s.store.socialOf(owner.id).map((x) => x.provider), ['google']);

    // a social-only account's phone cannot be claimed by another social login
    fake.who = { sub: 'U-line-9', name: 'A' };
    const c = browser(s.base);
    await socialLogin(c, fake, 'line');
    await c.post('/api/auth/social/complete', { phone: '0866666666' });
    fake.who = { sub: 'g-other', name: 'B' };
    const d = browser(s.base);
    await socialLogin(d, fake, 'google');
    const clash = await d.post('/api/auth/social/complete', { phone: '0866666666' });
    assert.equal(clash.status, 409);
  } finally { await s.stop(); await fake.close(); }
});

test('Facebook, linking from the account page, and unlinking never strands an account', async () => {
  const fake = await fakeProviders();
  const s = await boot(fake);
  try {
    fake.who = { sub: 'fb-42', name: 'ignored: Facebook says Fah' };
    const b = browser(s.base);
    assert.equal((await socialLogin(b, fake, 'facebook')).headers.get('location'), '/customer/#/social-signup');
    assert.equal((await (await b.get('/api/auth/social/pending')).json()).name, 'Fah Facebook');
    assert.ok(fake.lastMe.get('appsecret_proof'));
    await b.post('/api/auth/social/complete', { phone: '0855555555' });

    // link LINE too, while signed in
    fake.who = { sub: 'U-fah', name: 'Fah LINE' };
    const linked = await socialLogin(b, fake, 'line', '/customer/#/account', '&link=1');
    assert.equal(linked.headers.get('location'), '/customer/?social=linked#/account');
    const mine = await (await b.get('/api/me/social')).json();
    assert.deepEqual(mine.linked.map((x) => x.provider), ['facebook', 'line']); assert.equal(mine.hasPassword, false);

    // someone else's LINE cannot be attached
    const other = browser(s.base);
    fake.who = { sub: 'U-x', name: 'X' };
    await socialLogin(other, fake, 'line'); await other.post('/api/auth/social/complete', { phone: '0844444444' });
    fake.who = { sub: 'U-x', name: 'X' };
    assert.match((await socialLogin(b, fake, 'line', '/customer/#/account', '&link=1')).headers.get('location'), /social_error=taken/);

    assert.equal((await b.post('/api/me/social/line/unlink')).status, 200);
    assert.equal((await b.post('/api/me/social/facebook/unlink')).status, 409, 'last way in, no password');
    await b.post('/api/me/password', { password: 'fah-password-1' });
    assert.equal((await b.post('/api/me/social/facebook/unlink')).status, 200);
    assert.equal((await b.get('/api/auth/social/line/start?link=1')).status, 302);
    assert.equal((await browser(s.base).get('/api/auth/social/line/start?link=1')).status, 401, 'linking needs a signed-in customer');
  } finally { await s.stop(); await fake.close(); }
});

test('TikTok: client_key, profile from the user info API, open_id must match the token', async () => {
  const fake = await fakeProviders();
  const s = await boot(fake);
  try {
    fake.who = { sub: 'tt-open-1', name: 'x' };
    const b = browser(s.base);
    const start = await b.get('/api/auth/social/tiktok/start');
    const q = new URL(start.headers.get('location')).searchParams;
    assert.equal(q.get('client_key'), IDS.tiktok); assert.equal(q.get('client_id'), null); assert.equal(q.get('scope'), 'user.info.basic');
    assert.equal((await b.get(fake.approve(start.headers.get('location')))).headers.get('location'), '/customer/#/social-signup');
    assert.equal((await (await b.get('/api/auth/social/pending')).json()).name, 'ติ๊กต๊อก สายกิน');
    const done = await (await b.post('/api/auth/social/complete', { phone: '0877777777' })).json();
    assert.deepEqual(s.store.socialOf(done.user.id).map((x) => x.provider), ['tiktok']);
    fake.tamper = { openId: 'someone-else' };
    assert.match((await socialLogin(browser(s.base), fake, 'tiktok')).headers.get('location'), /social_error=failed/);
  } finally { await s.stop(); await fake.close(); }
});
