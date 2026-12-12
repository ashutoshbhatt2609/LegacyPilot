// Local mode: the web IDE's engines on a folder of sources. Test suites are
// kept in <folder>/.legacypilot/ in the same format the web IDE uses, and
// proposed changes live in memory until the developer accepts or rejects them.
import fs from 'node:fs/promises';
import path from 'node:path';
import { Workspace } from '../server/workspace.js';
import { setToolchainPolicy } from '../server/languages/toolchain.js';
import { loadPlugins } from '../server/languages/index.js';
import { aiConfig, loadDotEnv } from '../server/config.js';
import { createProvider } from '../server/ai/providers.js';
import { Assistant } from '../server/ai/assistant.js';

export class CliError extends Error {
  constructor(message, code = 1) { super(message); this.exitCode = code; }
}

/** Same interface as the server's project store, rooted at one folder. */
export class FolderState {
  constructor(root) { this.root = root; }
  get dir() { return path.join(this.root, '.legacypilot'); }
  async readState(_user, _project, name) {
    try { return JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8')); } catch { return null; }
  }
  async writeState(_user, _project, name, data) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, name), JSON.stringify(data, null, 1));
  }
  async listState(_user, _project, prefix) {
    try { return (await fs.readdir(this.dir)).filter((f) => f.startsWith(prefix)); } catch { return []; }
  }
  async removeState(_user, _project, name) { await fs.rm(path.join(this.dir, name), { force: true }); }
}

/** Proposal store for one CLI session (the server keeps these in SQLite). */
export function memoryDb() {
  const proposals = new Map();
  let n = 0;
  return {
    proposals,
    createProposal(p) {
      const id = `p${++n}`;
      const row = { id, file: p.file, original: p.original, proposed: p.proposed, summary: p.summary, intent: p.intent, validation: p.validation, status: 'pending' };
      proposals.set(id, row);
      return row;
    },
    updateProposal(id, fields) { const p = proposals.get(id); if (p) Object.assign(p, fields); },
    audit() {},
  };
}

const truthy = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

/** Reads .env and loads the language plugins listed in LP_PLUGINS. */
export async function loadEnvironment() {
  loadDotEnv();
  try { await loadPlugins(); } catch (e) { throw new CliError(`Could not load the language plugins in LP_PLUGINS: ${e.message}`, 2); }
}

export async function openFolder(dir, { effort } = {}) {
  await loadEnvironment();
  const root = path.resolve(dir || '.');
  const st = await fs.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new CliError(`Not a folder: ${root}`, 2);
  const allowNative = truthy(process.env.ALLOW_NATIVE_EXEC, true);
  setToolchainPolicy({ allowNativeExec: allowNative, paths: { gfortran: process.env.GFORTRAN_PATH || null } });
  const ws = await new Workspace(root, { compilerChecks: allowNative }).load();
  const config = { ai: aiConfig(process.env) };
  const provider = createProvider(config);
  const db = memoryDb();
  const state = new FolderState(root);
  const assistant = new Assistant({ config, db, provider, projects: state });
  return {
    root, ws, config, provider, db, state, assistant, allowNative,
    project: { id: 'local', name: path.basename(root) },
    // no effort given: the assistant uses the provider's default (low on Gemini, medium on Claude)
    user: { id: 'local', settings: ['low', 'medium', 'high'].includes(effort) ? { effort } : {} },
    sources: () => ws.list().filter((f) => f.language),
  };
}

/** A project file from a path (relative to the working directory or the project), a file name, or a program/unit name. */
export function resolveFile(ctx, arg) {
  if (!arg) throw new CliError('Name a file, for example cobol/src/INTCALC.cbl', 2);
  for (const abs of [path.resolve(arg), path.resolve(ctx.root, arg)]) {
    const rel = path.relative(ctx.root, abs).split(path.sep).join('/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && ctx.ws.has(rel)) return rel;
  }
  const base = path.basename(arg).toLowerCase();
  const byName = [...ctx.ws.files.keys()].filter((r) => path.posix.basename(r).toLowerCase() === base);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new CliError(`${arg} matches several files: ${byName.join(', ')}`, 2);
  const unit = String(arg).toUpperCase();
  const prog = ctx.ws.programFile(unit);
  if (prog) return prog;
  const fu = ctx.ws.fortranUnits().find((u) => u.unit.name === unit);
  if (fu) return fu.rel;
  // other languages: anything a file provides, such as a JCL job
  const sym = ctx.ws.symbols().find((s) => s.name === unit && ['program', 'job', 'proc', 'module', 'subroutine', 'function'].includes(s.kind));
  if (sym) return sym.file;
  throw new CliError(`Not found in ${ctx.root}: ${arg}`, 2);
}

/** "12-30" or "12" -> { start, end } */
export function parseLines(spec) {
  if (spec === undefined) return null;
  const m = String(spec).match(/^(\d+)(?:\s*[-:,]\s*(\d+))?$/);
  if (!m) throw new CliError(`--lines takes a line or a range such as 40-58, not "${spec}"`, 2);
  const start = Number(m[1]);
  const end = Number(m[2] || m[1]);
  if (start < 1 || end < start) throw new CliError(`Invalid line range: ${spec}`, 2);
  return { start, end };
}
