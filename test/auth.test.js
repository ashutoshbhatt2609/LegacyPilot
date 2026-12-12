// Google sign-in, end to end against a stand-in for Google: the app's own
// redirect, the code exchange with PKCE, ID token verification against a key
// set, the allow-list and the rate limit. No request leaves the machine: the
// app gets a fetch that answers Google's token and key URLs itself, and the
// test never follows the redirect to accounts.google.com.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startApp } from './helpers.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-client-secret';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const now = () => Math.floor(Date.now() / 1000);
const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** Google's token and key endpoints, served from memory. */
function fakeGoogle() {
  const keyPair = (kid) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { kid, privateKey, publicKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
  };
  const g = {
    current: keyPair('test-key-1'),
    published: [],
    tokenRequests: [],
    certRequests: 0,
    tokenResponse: null, // set per test: () => Response
    keyPair,
  };
  g.published = [g.current.jwk];
  g.sign = (claims, { key = g.current.privateKey, kid = g.current.kid, alg = 'RS256' } = {}) => {
    const head = `${b64url({ alg, kid, typ: 'JWT' })}.${b64url(claims)}`;
    return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
  };
  g.issue = (idToken) => { g.tokenResponse = () => Response.json({ id_token: idToken, access_token: 'test-access', token_type: 'Bearer', expires_in: 3599 }); };
  g.fetch = async (url, init = {}) => {
    if (String(url) === CERTS_URL) {
      g.certRequests++;
      return Response.json({ keys: g.published }, { headers: { 'cache-control': 'public, max-age=3600' } });
    }
    if (String(url) === TOKEN_URL && init.method === 'POST') {
      g.tokenRequests.push(Object.fromEntries(new URLSearchParams(String(init.body))));
      return g.tokenResponse();
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return g;
}

const google = fakeGoogle();
const googleEnv = (extra = {}) => ({ AUTH_MODE: 'google', GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, RATE_AUTH_PER_MIN: '1000', ALLOWED_DOMAINS: '', ALLOWED_EMAILS: '', ...extra });

/** GET /auth/google without following the redirect to Google. */
async function begin(app) {
  const res = await fetch(`${app.base}/auth/google`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location'));
  const flowCookie = res.headers.getSetCookie().find((c) => c.startsWith('lp_oauth='));
  return { location, params: location.searchParams, flowCookie, cookie: flowCookie?.split(';')[0] };
}

/** Google's redirect back to the app. */
async function finish(app, { cookie, query }) {
  const res = await fetch(`${app.base}/auth/google/callback?${new URLSearchParams(query)}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const setCookies = res.headers.getSetCookie();
  const location = res.headers.get('location');
  return {
    status: res.status,
    location,
    error: new URL(location, app.base).searchParams.get('auth_error'),
    session: setCookies.find((c) => c.startsWith('lp_session=') && !c.startsWith('lp_session=;'))?.split(';')[0],
    setCookies,
  };
}

const claims = (over = {}) => ({
  iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '109876543210', email: 'Dev@Example.com', email_verified: true,
  name: 'Dev Example', picture: 'https://lh3.googleusercontent.com/a/test', iat: now(), exp: now() + 3600, ...over,
});

let app;
before(async () => { app = await startApp({ fetchImpl: google.fetch, env: googleEnv() }); });
after(async () => { await app.close(); });

test('sign-in starts with a redirect carrying state, nonce and a PKCE challenge', async () => {
  const { location, params, flowCookie } = await begin(app);
  assert.equal(`${location.origin}${location.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(params.get('client_id'), CLIENT_ID);
  assert.equal(params.get('redirect_uri'), `${app.base}/auth/google/callback`);
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('scope'), 'openid email profile');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.match(params.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(params.get('state'), /^[A-Za-z0-9_-]{32}$/);
  assert.match(params.get('nonce'), /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(params.get('state'), (await begin(app)).params.get('state'), 'state is fresh for every attempt');
  // the round-trip secrets live in a signed, HttpOnly cookie scoped to /auth
  assert.match(flowCookie, /; Path=\/auth; HttpOnly; SameSite=Lax; Max-Age=600$/);
  assert.ok(!flowCookie.includes(params.get('code_challenge')), 'the cookie holds the verifier, not the challenge');
  // single-user sign-in is switched off in Google mode
  const local = await fetch(`${app.base}/auth/local`, { method: 'POST', headers: { origin: app.base } });
  assert.equal(local.status, 404);
});

test('a valid ID token signs the user in', async () => {
  const flow = await begin(app);
  google.issue(google.sign(claims({ nonce: flow.params.get('nonce') })));
  const before = google.tokenRequests.length;
  const r = await finish(app, { cookie: flow.cookie, query: { code: 'code-ok', state: flow.params.get('state') } });
  assert.equal(r.status, 302);
  assert.equal(r.location, '/');
  assert.ok(r.session, 'a session cookie is set');
  assert.ok(r.setCookies.some((c) => /^lp_oauth=; Path=\/auth;.*Max-Age=0/.test(c)), 'the flow cookie is cleared');

  // the code exchange sends the verifier that matches the challenge
  assert.equal(google.tokenRequests.length, before + 1);
  const sent = google.tokenRequests.at(-1);
  assert.deepEqual({ ...sent, code_verifier: undefined }, {
    code: 'code-ok', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: `${app.base}/auth/google/callback`, grant_type: 'authorization_code', code_verifier: undefined,
  });
  assert.equal(crypto.createHash('sha256').update(sent.code_verifier).digest('base64url'), flow.params.get('code_challenge'));

  const s = await (await fetch(`${app.base}/api/session`, { headers: { cookie: r.session } })).json();
  assert.equal(s.user.email, 'dev@example.com');
  assert.equal(s.user.name, 'Dev Example');
  assert.equal(s.user.provider, 'google');
  assert.equal(s.user.picture, 'https://lh3.googleusercontent.com/a/test');
  assert.ok(s.csrf);
  const projects = await fetch(`${app.base}/api/projects`, { headers: { cookie: r.session } });
  assert.equal(projects.status, 200);
});

test('the callback refuses a wrong state, a missing or forged flow cookie and a cancelled consent', async () => {
  const before = google.tokenRequests.length;
  const flow = await begin(app);
  const state = flow.params.get('state');
  const expired = 'The sign-in request expired. Please try again.';

  assert.equal((await finish(app, { cookie: flow.cookie, query: { code: 'c', state: `${state}x` } })).error, expired);
  assert.equal((await finish(app, { query: { code: 'c', state } })).error, expired);
  const [body, mac] = flow.cookie.slice('lp_oauth='.length).split('.');
  const forgedMac = `${mac.slice(0, -2)}${mac.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal((await finish(app, { cookie: `lp_oauth=${body}.${forgedMac}`, query: { code: 'c', state } })).error, expired);
  // a cookie from a different signing secret (another server) is refused too
  const foreign = `${body}.${crypto.createHmac('sha256', 'x'.repeat(64)).update(body).digest('base64url')}`;
  assert.equal((await finish(app, { cookie: `lp_oauth=${foreign}`, query: { code: 'c', state } })).error, expired);
  const cancelled = await finish(app, { cookie: flow.cookie, query: { error: 'access_denied', state } });
  assert.equal(cancelled.error, 'Sign-in was cancelled');
  assert.equal(cancelled.session, undefined);
  assert.equal(google.tokenRequests.length, before, 'no code is exchanged for a refused callback');
});

test('Google rejecting the code, or answering without an ID token, ends the flow', async (t) => {
  t.mock.method(console, 'error', () => {});
  let flow = await begin(app);
  google.tokenResponse = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  let r = await finish(app, { cookie: flow.cookie, query: { code: 'used-code', state: flow.params.get('state') } });
  assert.equal(r.error, 'Google rejected the sign-in code');
  assert.equal(r.session, undefined);

  flow = await begin(app);
  google.tokenResponse = () => Response.json({ access_token: 'test-access', token_type: 'Bearer' });
  r = await finish(app, { cookie: flow.cookie, query: { code: 'c', state: flow.params.get('state') } });
  assert.equal(r.error, 'Sign-in could not be verified');
  assert.equal(r.session, undefined);
});

test('ID tokens must pass signature, algorithm, issuer, audience, expiry, nonce and email checks', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const attacker = google.keyPair('test-key-1'); // same key id, different key
  const publicPem = google.current.publicKey.export({ format: 'pem', type: 'spki' });
  const cases = [
    ['signed by another key', (nonce) => google.sign(claims({ nonce }), { key: attacker.privateKey }), 'Invalid token signature'],
    ['alg none', (nonce) => `${b64url({ alg: 'none', kid: google.current.kid })}.${b64url(claims({ nonce }))}.`, 'Unexpected token algorithm'],
    ['HS256 keyed with the public key', (nonce) => {
      const head = `${b64url({ alg: 'HS256', kid: google.current.kid })}.${b64url(claims({ nonce }))}`;
      return `${head}.${crypto.createHmac('sha256', publicPem).update(head).digest('base64url')}`;
    }, 'Unexpected token algorithm'],
    ['another issuer', (nonce) => google.sign(claims({ nonce, iss: 'https://accounts.example.com' })), 'Invalid issuer'],
    ['another audience', (nonce) => google.sign(claims({ nonce, aud: 'someone-else.apps.googleusercontent.com' })), 'Token audience mismatch'],
    ['expired', (nonce) => google.sign(claims({ nonce, iat: now() - 7200, exp: now() - 3600 })), 'Token expired'],
    ['issued in the future', (nonce) => google.sign(claims({ nonce, iat: now() + 3600, exp: now() + 7200 })), 'Token issued in the future'],
    ['nonce from another attempt', () => google.sign(claims({ nonce: 'a-nonce-from-another-attempt' })), 'Nonce mismatch'],
    ['unverified email', (nonce) => google.sign(claims({ nonce, email_verified: false })), 'Google account email is not verified'],
    ['unknown key id', (nonce) => google.sign(claims({ nonce }), { key: attacker.privateKey, kid: 'not-published' }), 'Signing key not found'],
  ];
  for (const [name, make, reason] of cases) {
    const flow = await begin(app);
    google.issue(make(flow.params.get('nonce')));
    const r = await finish(app, { cookie: flow.cookie, query: { code: `code-${name}`, state: flow.params.get('state') } });
    assert.equal(r.error, 'Sign-in could not be verified', name);
    assert.equal(r.session, undefined, `${name}: no session`);
    assert.equal(logged.mock.calls.at(-1).arguments[1], reason, name);
  }
});

test('a rotated signing key is fetched when an unknown key id appears', async () => {
  const next = google.keyPair('test-key-2');
  google.published = [google.current.jwk, next.jwk];
  const before = google.certRequests;
  const flow = await begin(app);
  google.issue(google.sign(claims({ nonce: flow.params.get('nonce'), email: 'rotated@example.com', picture: 'http://insecure.example.com/p.png' }), { key: next.privateKey, kid: next.kid }));
  const r = await finish(app, { cookie: flow.cookie, query: { code: 'code-rotated', state: flow.params.get('state') } });
  assert.ok(r.session, r.error || 'signed in');
  assert.equal(google.certRequests, before + 1, 'the key set is fetched once more');
  const s = await (await fetch(`${app.base}/api/session`, { headers: { cookie: r.session } })).json();
  assert.equal(s.user.email, 'rotated@example.com');
  assert.equal(s.user.picture, null, 'a picture not served over https is dropped');
});

test('an allow-list keeps other Google accounts out', async () => {
  const gated = await startApp({ fetchImpl: google.fetch, env: googleEnv({ ALLOWED_DOMAINS: 'example.com', ALLOWED_EMAILS: 'guest@partner.org' }) });
  try {
    const attempt = async (over) => {
      const flow = await begin(gated);
      google.issue(google.sign(claims({ nonce: flow.params.get('nonce'), ...over })));
      return finish(gated, { cookie: flow.cookie, query: { code: 'c', state: flow.params.get('state') } });
    };
    const denied = await attempt({ email: 'mallory@other.org' });
    assert.equal(denied.error, 'This Google account is not allowed to use this workspace');
    assert.equal(denied.session, undefined);
    const rows = gated.db.raw.prepare("SELECT detail FROM audit WHERE action = 'login_denied'").all();
    assert.deepEqual(rows.map((x) => JSON.parse(x.detail)), [{ domain: 'other.org' }], 'only the domain is recorded');

    assert.ok((await attempt({ email: 'ana@example.com' })).session, 'an allowed domain');
    assert.ok((await attempt({ email: 'GUEST@partner.org' })).session, 'an allowed address, any case');
    assert.ok((await attempt({ email: 'ana@alias.example.net', hd: 'example.com' })).session, 'a Workspace account of an allowed domain');
  } finally {
    await gated.close();
  }
});

test('sign-in attempts are rate limited', async () => {
  const limited = await startApp({ fetchImpl: google.fetch, env: googleEnv({ RATE_AUTH_PER_MIN: '3' }) });
  try {
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`${limited.base}/auth/google`, { redirect: 'manual' })).status);
    assert.deepEqual(statuses, [302, 302, 302, 429]);
  } finally {
    await limited.close();
  }
});

test('the Google routes do nothing in single-user mode', async () => {
  const local = await startApp({ fetchImpl: google.fetch, env: { AUTH_MODE: 'local', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', RATE_AUTH_PER_MIN: '1000' } });
  try {
    const before = google.tokenRequests.length;
    for (const path of ['/auth/google', '/auth/google/callback?code=c&state=s']) {
      const res = await fetch(`${local.base}${path}`, { redirect: 'manual' });
      assert.equal(res.status, 302, path);
      assert.equal(res.headers.get('location'), '/', path);
    }
    assert.equal(google.tokenRequests.length, before);
  } finally {
    await local.close();
  }
});
