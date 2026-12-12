// Native toolchain runner (gfortran, cobc). Child processes get an isolated
// temporary directory, a minimal environment without secrets, a timeout and
// an output cap.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const found = new Map();
let policy = { allowNativeExec: true };

export function setToolchainPolicy(p) { policy = { ...policy, ...p }; found.clear(); }
export function nativeExecAllowed() { return !!policy.allowNativeExec; }

/** Minimal environment: no API keys, tokens or session secrets reach child processes. */
export function safeEnv(extraPathDirs = []) {
  const sys = process.platform === 'win32'
    ? [process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32', process.env.SystemRoot || 'C:\\Windows']
    : ['/usr/local/bin', '/usr/bin', '/bin'];
  const env = { PATH: [...extraPathDirs, ...sys].join(path.delimiter), LANG: 'C', LC_ALL: 'C' };
  if (process.platform === 'win32') {
    for (const k of ['SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'WINDIR']) if (process.env[k]) env[k] = process.env[k];
  } else {
    env.HOME = os.tmpdir();
    env.TMPDIR = os.tmpdir();
  }
  return env;
}

export function run(cmd, args, { cwd, timeoutMs = 10000, maxOutput = 1 << 20, env, input } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: env || safeEnv([path.dirname(cmd)]), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message, timedOut: false, error: e.message });
      return;
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const cap = (cur, chunk) => {
      if (cur.length + chunk.length > maxOutput) { truncated = true; child.kill('SIGKILL'); return cur + chunk.slice(0, Math.max(0, maxOutput - cur.length)); }
      return cur + chunk;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout = cap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr || e.message, timedOut, truncated, error: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut, truncated }); });
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

/** Locate an executable on PATH (or an explicit override) and read its version. */
export async function findTool(name, { override, versionArgs = ['--version'] } = {}) {
  if (!policy.allowNativeExec) return null;
  override = override || policy.paths?.[name] || null;
  const key = `${name}|${override || ''}`;
  if (found.has(key)) return found.get(key);
  const candidates = [];
  if (override) candidates.push(override);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const e of exts) candidates.push(path.join(dir, name + e));
  }
  let result = null;
  for (const c of candidates) {
    try {
      await fs.access(c);
      const r = await run(c, versionArgs, { timeoutMs: 8000, env: safeEnv([path.dirname(c)]) });
      if (r.code === 0) { result = { path: c, version: (r.stdout || r.stderr).split(/\r?\n/)[0].trim() }; break; }
    } catch { /* try next */ }
  }
  found.set(key, result);
  return result;
}

export async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lp-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
