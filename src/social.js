// Social login for customers: LINE, Google and Facebook (OAuth 2.0 authorization code flow).
//
//   start()     -> URL of the provider's consent page + a `state` the server keeps (and the browser
//                  keeps in an HttpOnly cookie), a PKCE verifier and an OpenID nonce
//   callback()  -> checks state (same browser, single use, 10 minutes), exchanges the code with the
//                  app secret server-to-server, and returns who the person is at that provider
//
// Who is it?
//   LINE      id_token signed HS256 with the channel secret: signature, issuer, audience, expiry, nonce
//   Google    id_token received directly from Google's token endpoint over TLS (OpenID Connect Core
//             3.1.3.7 allows TLS instead of the signature here): issuer, audience, expiry, nonce
//   Facebook  Graph API /me with appsecret_proof (no id_token in the classic web flow)
//   TikTok    Login Kit for Web: user info API with the access token; the token response's open_id
//             must match the profile's. TikTok names the app id `client_key`.
//
// Instagram is not offered: the Instagram Basic Display API (personal accounts) was shut down by Meta
// in December 2024, and "Instagram API with Instagram Login" only accepts Business/Creator accounts.
// Facebook Login covers Meta accounts.
//
// A provider is only offered when its keys are configured. Endpoint URLs can be overridden for tests.

import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export class SocialError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const FLOW_TTL_MS = 10 * 60_000;

export const PROVIDERS = {
  line: {
    name: 'LINE', scope: 'openid profile', pkce: true, idToken: 'hs256',
    issuer: ['https://access.line.me'],
    authUrl: 'https://access.line.me/oauth2/v2.1/authorize',
    tokenUrl: 'https://api.line.me/oauth2/v2.1/token',
  },
  google: {
    name: 'Google', scope: 'openid profile email', pkce: true, idToken: 'tls',
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
  },
  facebook: {
    name: 'Facebook', scope: 'public_profile', pkce: false, idToken: null,
    authUrl: 'https://www.facebook.com/v19.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v19.0/oauth/access_token',
    meUrl: 'https://graph.facebook.com/v19.0/me',
  },
  tiktok: {
    name: 'TikTok', scope: 'user.info.basic', pkce: false, idToken: null, clientParam: 'client_key',
    authUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    meUrl: 'https://open.tiktokapis.com/v2/user/info/',
  },
};

/** Read provider keys from the environment. Missing keys = provider not offered. */
export function socialConfigFromEnv(env = process.env) {
  const pairs = { line: ['LINE_CHANNEL_ID', 'LINE_CHANNEL_SECRET'], google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'], tiktok: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'] };
  const providers = {};
  for (const [id, [k, s]] of Object.entries(pairs)) if (env[k] && env[s]) providers[id] = { clientId: env[k], clientSecret: env[s] };
  return { providers, publicUrl: env.PUBLIC_URL || null };
}

function decodeJwt(jwt) {
  const parts = String(jwt ?? '').split('.');
  if (parts.length !== 3) throw new SocialError(502, 'bad id_token');
  try {
    return { header: JSON.parse(Buffer.from(parts[0], 'base64url')), payload: JSON.parse(Buffer.from(parts[1], 'base64url')), signed: `${parts[0]}.${parts[1]}`, sig: parts[2] };
  } catch { throw new SocialError(502, 'bad id_token'); }
}

export class SocialAuth {
  /**
   * @param {{providers: Record<string, {clientId: string, clientSecret: string} & Partial<typeof PROVIDERS.line>>, publicUrl?: string|null,
   *          fetch?: typeof fetch, now?: () => number}} o
   */
  constructor({ providers = {}, publicUrl = null, fetch: f = globalThis.fetch, now = Date.now } = {}) {
    this.providers = Object.fromEntries(Object.entries(providers).filter(([id, c]) => PROVIDERS[id] && c?.clientId && c?.clientSecret)
      .map(([id, c]) => [id, { ...PROVIDERS[id], ...c, id }]));
    this.publicUrl = publicUrl ? publicUrl.replace(/\/+$/, '') : null;
    this.fetch = f;
    this.now = now;
    this.flows = new Map(); // state -> { provider, verifier, nonce, next, linkUserId, expiresAt }
  }

  list() { return Object.values(this.providers).map((p) => ({ id: p.id, name: p.name })); }
  has(id) { return !!this.providers[id]; }

  redirectUri(id, origin) { return `${this.publicUrl ?? origin}/api/auth/social/${id}/callback`; }

  /** @returns {{ url: string, state: string }} */
  start(id, { origin, next = '/customer/', linkUserId = null } = {}) {
    const p = this.providers[id];
    if (!p) throw new SocialError(404, 'unknown provider');
    for (const [k, f] of this.flows) if (f.expiresAt < this.now()) this.flows.delete(k);
    if (this.flows.size > 10_000) throw new SocialError(503, 'busy, try again');
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(16));
    const verifier = p.pkce ? b64url(randomBytes(32)) : null;
    this.flows.set(state, { provider: id, verifier, nonce, next, linkUserId, origin, expiresAt: this.now() + FLOW_TTL_MS });
    const q = new URLSearchParams({ response_type: 'code', [p.clientParam ?? 'client_id']: p.clientId, redirect_uri: this.redirectUri(id, origin), scope: p.scope, state });
    if (p.idToken) q.set('nonce', nonce);
    if (verifier) { q.set('code_challenge', b64url(createHash('sha256').update(verifier).digest())); q.set('code_challenge_method', 'S256'); }
    if (id === 'google') q.set('prompt', 'select_account');
    return { url: `${p.authUrl}?${q}`, state };
  }

  /**
   * @param {string} id
   * @param {URLSearchParams} query       what the provider sent back
   * @param {string|undefined} cookieState state from this browser's cookie
   * @returns {Promise<{provider, subject, name, email, picture, next, linkUserId}>}
   */
  async callback(id, query, cookieState) {
    const p = this.providers[id];
    if (!p) throw new SocialError(404, 'unknown provider');
    const state = query.get('state') ?? '';
    const flow = this.flows.get(state);
    // Must be the same browser that started (cookie), not expired, and only once.
    if (!flow || !cookieState || !safeEqual(cookieState, state) || flow.provider !== id) throw new SocialError(400, 'login link expired, try again');
    this.flows.delete(state);
    if (flow.expiresAt < this.now()) throw new SocialError(400, 'login link expired, try again');
    if (query.get('error')) throw new SocialError(400, query.get('error') === 'access_denied' ? 'cancelled' : 'provider error');
    const code = query.get('code');
    if (!code) throw new SocialError(400, 'missing code');

    const redirectUri = this.redirectUri(id, flow.origin);
    const form = { grant_type: 'authorization_code', code, redirect_uri: redirectUri, [p.clientParam ?? 'client_id']: p.clientId, client_secret: p.clientSecret };
    if (flow.verifier) form.code_verifier = flow.verifier;
    let tok;
    try {
      const res = await this.fetch(p.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form) });
      tok = await res.json();
      if (!res.ok || (tok?.error && !tok?.access_token)) throw new Error(tok?.error_description || tok?.error?.message || tok?.error || `HTTP ${res.status}`);
    } catch (err) { throw new SocialError(502, `could not reach ${p.name}: ${err.message}`.slice(0, 200)); }

    let who;
    if (p.idToken) {
      const { header, payload, signed, sig } = decodeJwt(tok.id_token);
      if (p.idToken === 'hs256') {
        if (header.alg !== 'HS256') throw new SocialError(502, 'unexpected id_token algorithm');
        const expect = createHmac('sha256', p.clientSecret).update(signed).digest('base64url');
        if (!safeEqual(expect, sig)) throw new SocialError(502, 'id_token signature does not match');
      }
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!p.issuer.includes(payload.iss)) throw new SocialError(502, 'id_token from the wrong issuer');
      if (!aud.includes(p.clientId)) throw new SocialError(502, 'id_token for another app');
      if (!(payload.exp * 1000 > this.now() - 60_000)) throw new SocialError(502, 'id_token expired');
      if (payload.nonce !== flow.nonce) throw new SocialError(502, 'id_token nonce mismatch');
      if (!payload.sub) throw new SocialError(502, 'id_token without subject');
      who = { subject: String(payload.sub), name: payload.name ?? null, email: payload.email_verified === false ? null : (payload.email ?? null), picture: payload.picture ?? null };
    } else if (id === 'tiktok') {
      try {
        const res = await this.fetch(`${p.meUrl}?fields=open_id,display_name`, { headers: { authorization: `Bearer ${tok.access_token ?? ''}` } });
        const body = await res.json();
        const u = body?.data?.user;
        if (!res.ok || !u?.open_id || (body?.error?.code && body.error.code !== 'ok')) throw new Error(body?.error?.message || `HTTP ${res.status}`);
        if (tok.open_id && tok.open_id !== u.open_id) throw new Error('token and profile disagree');
        who = { subject: String(u.open_id), name: u.display_name ?? null, email: null, picture: null };
      } catch (err) { throw new SocialError(502, `could not reach ${p.name}: ${err.message}`.slice(0, 200)); }
    } else {
      // Facebook: ask Graph who owns this token; appsecret_proof ties the call to our app secret.
      const proof = createHmac('sha256', p.clientSecret).update(tok.access_token ?? '').digest('hex');
      try {
        const res = await this.fetch(`${p.meUrl}?${new URLSearchParams({ fields: 'id,name', access_token: tok.access_token ?? '', appsecret_proof: proof })}`);
        const me = await res.json();
        if (!res.ok || !me.id) throw new Error(me?.error?.message || `HTTP ${res.status}`);
        who = { subject: String(me.id), name: me.name ?? null, email: null, picture: null };
      } catch (err) { throw new SocialError(502, `could not reach ${p.name}: ${err.message}`.slice(0, 200)); }
    }
    return { provider: id, ...who, name: who.name ? String(who.name).slice(0, 60) : null, next: flow.next, linkUserId: flow.linkUserId };
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
