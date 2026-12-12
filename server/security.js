// HTTP hardening: security headers + CSP, origin/CSRF checks, host checks
// (DNS-rebinding defence in local mode) and in-memory rate limiting.
import crypto from 'node:crypto';

export function securityHeaders(config) {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // Monaco sets inline styles on editor DOM nodes
    "img-src 'self' data: https://lh3.googleusercontent.com",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://accounts.google.com",
    "object-src 'none'",
  ].join('; ');
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.removeHeader('X-Powered-By');
    next();
  };
}

/** Reject requests whose Host header is not ours (blocks DNS rebinding against a local server). */
export function hostCheck(config) {
  const allowed = new Set([new URL(config.publicUrl).host.toLowerCase()]);
  if (config.authMode === 'local') for (const h of ['localhost', '127.0.0.1', '[::1]']) allowed.add(`${h}:${config.port}`);
  return (req, res, next) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (config.authMode === 'local' && !allowed.has(host)) return res.status(421).type('text').send('Misdirected request');
    next();
  };
}

/**
 * State-changing requests must come from our own origin and carry the
 * session's CSRF token (double defence on top of SameSite cookies).
 */
export function csrfCheck(config) {
  const origins = new Set([new URL(config.publicUrl).origin]);
  if (config.authMode === 'local') for (const h of ['localhost', '127.0.0.1', '[::1]']) origins.add(`http://${h}:${config.port}`);
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return res.status(403).json({ error: 'Cross-origin request rejected' });
    if (!origin && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return res.status(403).json({ error: 'Cross-site request rejected' });
    if (req.path.startsWith('/auth/')) return next();
    if (req.session) {
      const sent = String(req.headers['x-csrf-token'] || '');
      const a = Buffer.from(sent);
      const b = Buffer.from(req.session.csrf);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'Missing or invalid CSRF token' });
    }
    next();
  };
}

/** Fixed-window rate limiter keyed by user (or IP when signed out). */
export function createRateLimiter(config) {
  const windows = new Map();
  const limits = { ai: config.rate.aiPerMinute, define: config.rate.definePerMinute || 60, api: config.rate.apiPerMinute, auth: config.rate.authPerMinute };
  setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [k, w] of windows) if (w.start < cutoff) windows.delete(k);
  }, 60_000).unref();
  return (bucket) => (req, res, next) => {
    const who = req.user?.id || req.ip || 'anon';
    const key = `${bucket}:${who}`;
    const now = Date.now();
    let w = windows.get(key);
    if (!w || now - w.start >= 60_000) { w = { start: now, count: 0 }; windows.set(key, w); }
    w.count++;
    const limit = limits[bucket] || 100;
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - w.count)));
    if (w.count > limit) {
      res.setHeader('Retry-After', String(Math.ceil((w.start + 60_000 - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
    }
    next();
  };
}

/** Errors never leak stack traces to clients. */
export function errorHandler() {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(`[error] ${req.method} ${req.path}:`, err.stack || err.message);
    if (res.headersSent) return res.end();
    const message = status >= 500 ? 'Internal server error' : err.expose === false ? 'Request failed' : err.message;
    res.status(status).json({ error: message });
  };
}
