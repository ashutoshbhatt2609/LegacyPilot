// Test helpers: start the app on a free port with a throw-away data dir.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SAMPLE = path.join(ROOT, 'samples', 'bank-legacy');

/** A throw-away copy of the sample project, without saved suites. */
export function copySample(prefix = 'lp-sample-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(SAMPLE, dir, { recursive: true, filter: (src) => !src.split(path.sep).includes('.legacypilot') });
  return dir;
}

/**
 * Run the CLI in a child process. Claude is off unless env turns it on, and no
 * ANTHROPIC_*, GEMINI_* or model variables or plugins are inherited, so a test can only ever reach
 * the mock server it configures.
 */
export function runCli(args, { env = {}, input = '', timeoutMs = 90_000 } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANTHROPIC_') && !k.startsWith('GEMINI_') && !['LP_PLUGINS', 'FORCE_COLOR', 'LP_AI', 'LP_AI_PROVIDER', 'LP_MODEL', 'LP_COMPLETION_MODEL'].includes(k)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'bin', 'legacypilot.js'), ...args], {
      env: { ...inherited, NO_COLOR: '1', LP_AI: 'off', ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('legacypilot ' + args.join(' ') + ' timed out\n' + stderr)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

/** A port the OS reports free on the loopback interface. */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

export async function startApp({ provider, fetchImpl, env = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-test-'));
  const port = await freePort();
  Object.assign(process.env, { DATA_DIR: dataDir, PORT: String(port), AUTH_MODE: 'local', PUBLIC_URL: '', HOST: '127.0.0.1', ...env });
  delete process.env.PUBLIC_URL;
  const { loadConfig } = await import('../server/config.js');
  const { openDb } = await import('../server/db.js');
  const { createApp } = await import('../server/app.js');
  const config = loadConfig();
  const db = openDb(config.dataDir);
  const { app } = createApp({ config, db, ...(provider ? { provider } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
  const server = await new Promise((resolve, reject) => { const s = app.listen(port, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
  // Longer than fetch's own keep-alive, so a pooled connection is never reused
  // just as the server closes it (a "fetch failed" race on a busy machine).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const base = `http://localhost:${port}`;
  let cookie = '';
  let csrf = '';
  const request = async (method, url, { body, headers = {}, raw = false } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { origin: base, ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie?.() || [];
    for (const c of set) if (c.startsWith('lp_session=')) cookie = c.split(';')[0];
    if (raw) return res;
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* SSE or text */ }
    return { status: res.status, data, text, headers: res.headers };
  };
  const signIn = async () => {
    await request('POST', '/auth/local');
    const s = await request('GET', '/api/session');
    csrf = s.data.csrf;
    return s.data;
  };
  const close = async () => {
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { base, port, request, signIn, close, config, db, setCsrf: (v) => { csrf = v; }, setCookie: (v) => { cookie = v; } };
}

export function parseSSE(text) {
  return text.split('\n\n').filter((b) => b.trim() && !b.startsWith(':')).map((b) => {
    const ev = b.match(/^event: (.*)$/m)?.[1];
    const data = b.match(/^data: (.*)$/m)?.[1];
    return { event: ev, data: data ? JSON.parse(data) : null };
  });
}

export const offlineProvider = {
  available: () => false,
  status: () => ({ connected: false, model: 'claude-opus-5-5', fallbacks: true }),
  run: async () => { throw new Error('offline'); },
};
