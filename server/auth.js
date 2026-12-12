// Authentication: Google OpenID Connect (authorization code + PKCE + nonce,
// ID token verified against Google's JWKS) or single-user local mode.
import crypto from 'node:crypto';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export const SESSION_COOKIE = 'lp_session';
const FLOW_COOKIE = 'lp_oauth';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name, value, { maxAgeSec, secure, sameSite = 'Lax', path = '/' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=${sameSite}`;
  if (maxAgeSec !== undefined) c += `; Max-Age=${maxAgeSec}`;
  if (secure) c += '; Secure';
  return c;
}

/** HMAC-signed, short-lived value for the OAuth round trip. */
function sign(secret, obj) {
  const body = b64url(JSON.stringify(obj));
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function unsign(secret, token) {
  if (!token || typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}

let jwksCache = { keys: null, until: 0 };
async function googleKeys(fetchImpl) {
  if (jwksCache.keys && Date.now() < jwksCache.until) return jwksCache.keys;
  const res = await fetchImpl(GOOGLE_JWKS);
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const data = await res.json();
  const maxAge = Number((res.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  jwksCache = { keys: data.keys || [], until: Date.now() + Math.min(maxAge, 86400) * 1000 };
  return jwksCache.keys;
}

export async function verifyGoogleIdToken(idToken, { clientId, nonce, fetchImpl = fetch, now = Date.now() }) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');
  let keys = await googleKeys(fetchImpl);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { jwksCache.until = 0; keys = await googleKeys(fetchImpl); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new Error('Signing key not found');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Invalid token signature');
  if (!GOOGLE_ISSUERS.has(payload.iss)) throw new Error('Invalid issuer');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error('Token audience mismatch');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < now - 60_000) throw new Error('Token expired');
  if (typeof payload.iat === 'number' && payload.iat * 1000 > now + 300_000) throw new Error('Token issued in the future');
  if (nonce && payload.nonce !== nonce) throw new Error('Nonce mismatch');
  if (payload.email_verified !== true && payload.email_verified !== 'true') throw new Error('Google account email is not verified');
  return payload;
}

export function isAllowed(config, email, hd) {
  const e = String(email || '').toLowerCase();
  if (!config.allowedEmails.length && !config.allowedDomains.length) return true;
  if (config.allowedEmails.includes(e)) return true;
  const domain = e.split('@')[1];
  return config.allowedDomains.includes(domain) || (hd && config.allowedDomains.includes(String(hd).toLowerCase()));
}

/** `fetchImpl` is the HTTP client for Google's token and key endpoints (the tests pass a stand-in for Google). */
export function authRoutes(app, { config, db, rateLimit, fetchImpl = fetch }) {
  const startSession = (req, res, user) => {
    const s = db.createSession(user.id, req.headers['user-agent'], config.sessionTtlMs);
    res.append('Set-Cookie', cookie(SESSION_COOKIE, s.token, { maxAgeSec: Math.floor(config.sessionTtlMs / 1000), secure: config.secureCookies }));
    db.audit(user.id, null, 'login', { provider: user.provider });
  };

  app.get('/auth/google', rateLimit('auth'), (req, res) => {
    if (config.authMode !== 'google') return res.redirect('/');
    const state = b64url(crypto.randomBytes(24));
    const nonce = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const flow = sign(config.sessionSecret, { state, nonce, verifier, exp: Date.now() + 10 * 60_000 });
    res.append('Set-Cookie', cookie(FLOW_COOKIE, flow, { maxAgeSec: 600, secure: config.secureCookies, path: '/auth' }));
    const url = new URL(GOOGLE_AUTH);
    url.search = new URLSearchParams({
      client_id: config.google.clientId, redirect_uri: config.google.redirectUri, response_type: 'code',
      scope: 'openid email profile', state, nonce, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
    }).toString();
    res.redirect(url.toString());
  });

  app.get('/auth/google/callback', rateLimit('auth'), async (req, res) => {
    const fail = (reason) => res.redirect(`/?auth_error=${encodeURIComponent(reason)}`);
    try {
      if (config.authMode !== 'google') return res.redirect('/');
      const flow = unsign(config.sessionSecret, parseCookies(req.headers.cookie)[FLOW_COOKIE]);
      res.append('Set-Cookie', cookie(FLOW_COOKIE, '', { maxAgeSec: 0, secure: config.secureCookies, path: '/auth' }));
      if (req.query.error) return fail('Sign-in was cancelled');
      const { code, state } = req.query;
      if (!flow || flow.exp < Date.now() || typeof state !== 'string' || state !== flow.state || typeof code !== 'string') return fail('The sign-in request expired. Please try again.');
      const tokenRes = await fetchImpl(GOOGLE_TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: config.google.clientId, client_secret: config.google.clientSecret, redirect_uri: config.google.redirectUri, grant_type: 'authorization_code', code_verifier: flow.verifier }),
      });
      if (!tokenRes.ok) return fail('Google rejected the sign-in code');
      const tokens = await tokenRes.json();
      const claims = await verifyGoogleIdToken(tokens.id_token, { clientId: config.google.clientId, nonce: flow.nonce, fetchImpl });
      if (!isAllowed(config, claims.email, claims.hd)) { db.audit(null, null, 'login_denied', { domain: String(claims.email).split('@')[1] }); return fail('This Google account is not allowed to use this workspace'); }
      const user = db.upsertUser({ email: String(claims.email).toLowerCase(), name: claims.name || claims.email, picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : null, provider: 'google' });
      startSession(req, res, user);
      res.redirect('/');
    } catch (e) {
      console.error('[auth] Google callback failed:', e.message);
      fail('Sign-in could not be verified');
    }
  });

  app.post('/auth/local', rateLimit('auth'), (req, res) => {
    if (config.authMode !== 'local') return res.status(404).json({ error: 'Not found' });
    const user = db.upsertUser({ email: 'local@localhost', name: 'Local developer', picture: null, provider: 'local' });
    startSession(req, res, user);
    res.json({ ok: true });
  });

  app.post('/auth/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    db.deleteSession(token);
    res.append('Set-Cookie', cookie(SESSION_COOKIE, '', { maxAgeSec: 0, secure: config.secureCookies }));
    res.json({ ok: true });
  });
}

/** Attaches req.user and req.session when a valid session cookie is present. */
export function sessionMiddleware(db) {
  return (req, _res, next) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const s = token ? db.getSession(token) : null;
    if (s) {
      req.session = s;
      req.user = db.getUser(s.user_id);
    }
    next();
  };
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Sign in required' });
  next();
}
