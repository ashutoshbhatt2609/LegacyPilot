// Configuration from environment variables and an optional .env file.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal .env parser: KEY=VALUE lines, optional quotes, # comments. Never overrides real env. */
export function loadDotEnv(file = path.join(APP_ROOT, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const list = (v) => (v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []);

/**
 * AI settings, shared by the server and the CLI. LP_AI_PROVIDER picks Claude (default) or
 * Gemini; with it unset, a GEMINI_API_KEY and no ANTHROPIC_API_KEY select Gemini.
 */
export function aiConfig(env = process.env) {
  const geminiKey = env.GEMINI_API_KEY || '';
  const provider = (env.LP_AI_PROVIDER || (geminiKey && !env.ANTHROPIC_API_KEY ? 'gemini' : 'claude')).toLowerCase();
  if (!['claude', 'gemini'].includes(provider)) throw new Error('LP_AI_PROVIDER must be "claude" or "gemini"');
  const gemini = provider === 'gemini';
  const model = env.LP_MODEL || (gemini ? 'gemini-4-hydrogen' : 'claude-opus-5-5');
  return {
    enabled: bool(env.LP_AI, true),
    provider,
    model,
    fallbacks: !gemini && bool(env.LP_FALLBACKS, true),
    maxTokens: Number(env.LP_MAX_TOKENS || (gemini ? 32000 : 64000)),
    completionModel: env.LP_COMPLETION_MODEL || (gemini ? 'gemini-3.5-flash-lite' : model),
    // short, latency-sensitive answers (definitions on hover)
    fastModel: env.LP_FAST_MODEL || (gemini ? 'gemini-3.5-flash-lite' : model),
    // reasoning level when the user has not picked one; Gemini answers much sooner on low
    defaultEffort: ['low', 'medium', 'high'].includes(env.LP_EFFORT) ? env.LP_EFFORT : (gemini ? 'low' : 'medium'),
    geminiKey,
    geminiBaseUrl: (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
  };
}

/**
 * The address people open: PUBLIC_URL, else the URL Render gives the service
 * (RENDER_EXTERNAL_URL), else localhost.
 */
export function publicUrlFrom(env, port) {
  return (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, '');
}

export function loadConfig() {
  loadDotEnv();
  const env = process.env;
  const port = Number(env.PORT || 8080);
  const googleConfigured = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  const authMode = (env.AUTH_MODE || (googleConfigured ? 'google' : 'local')).toLowerCase();
  if (!['local', 'google'].includes(authMode)) throw new Error('AUTH_MODE must be "local" or "google"');
  if (authMode === 'google' && !googleConfigured) throw new Error('AUTH_MODE=google needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET');
  const host = env.HOST || (authMode === 'local' ? '127.0.0.1' : '0.0.0.0');
  const publicUrl = publicUrlFrom(env, port);
  const dataDir = path.resolve(APP_ROOT, env.DATA_DIR || 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) {
    const f = path.join(dataDir, '.session-secret');
    if (fs.existsSync(f)) sessionSecret = fs.readFileSync(f, 'utf8').trim();
    else { sessionSecret = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, sessionSecret, { mode: 0o600 }); }
  }
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');

  return Object.freeze({
    port, host, publicUrl, dataDir, authMode,
    secureCookies: publicUrl.startsWith('https://'),
    trustProxy: bool(env.TRUST_PROXY, false),
    sessionSecret,
    sessionTtlMs: Number(env.SESSION_TTL_HOURS || 168) * 3600_000,
    google: { clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '', redirectUri: `${publicUrl}/auth/google/callback` },
    allowedEmails: list(env.ALLOWED_EMAILS),
    allowedDomains: list(env.ALLOWED_DOMAINS),
    ai: aiConfig(env),
    allowNativeExec: bool(env.ALLOW_NATIVE_EXEC, authMode === 'local'),
    gfortranPath: env.GFORTRAN_PATH || null,
    rate: {
      aiPerMinute: Number(env.RATE_AI_PER_MIN || 20),
      definePerMinute: Number(env.RATE_DEFINE_PER_MIN || 60),
      apiPerMinute: Number(env.RATE_API_PER_MIN || 600),
      authPerMinute: Number(env.RATE_AUTH_PER_MIN || 30),
    },
    maxProjectsPerUser: Number(env.MAX_PROJECTS_PER_USER || 20),
  });
}
