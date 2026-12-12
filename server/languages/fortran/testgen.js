// FORTRAN test generation: interface inference, boundary cases, a generated
// Fortran 90 driver compiled with gfortran, golden-master capture and
// tolerance-aware comparison.
import fs from 'node:fs/promises';
import path from 'node:path';
import { findTool, run, safeEnv, withTempDir } from '../toolchain.js';
import { implicitTypeOf } from './parser.js';

const MAX_ARRAY = 64;

function symType(u, name) {
  const s = u.symbols.get(name);
  const t = s?.type || s?.implicitType || implicitTypeOf(name);
  let base = t;
  const k = s?.kind ? String(s.kind).toUpperCase() : null;
  if (t === 'REAL' && k && (k === '8' || /DP|DOUBLE|R8|WP/.test(k) || /KIND\(1\.0D0\)/.test(k))) base = 'DOUBLE PRECISION';
  return { base, kind: k, charLen: s?.charLen || null, dims: s?.dims || null, intent: s?.intent || null, attrs: s?.attrs || new Set() };
}

function fortranDecl(t) {
  switch (t.base) {
    case 'DOUBLE PRECISION': return 'double precision';
    case 'REAL': return t.kind && /^\d+$/.test(t.kind) ? `real(kind=${t.kind})` : 'real';
    case 'INTEGER': return t.kind && /^\d+$/.test(t.kind) ? `integer(kind=${t.kind})` : 'integer';
    case 'LOGICAL': return 'logical';
    case 'CHARACTER': return `character(len=${t.charLen && /^\d+$/.test(t.charLen) ? t.charLen : 64})`;
    case 'COMPLEX': return 'complex';
    case 'DOUBLE COMPLEX': return 'complex(kind=8)';
    default: return null;
  }
}

/** Inputs/outputs of a callable procedure. */
export function fortranInterface(u, parsed) {
  if (!['subroutine', 'function'].includes(u.kind)) return { callable: false, reason: `${u.kind} units are run as a whole, not called` };
  if (u.parent) {
    const parent = parsed.units.find((x) => x.name === u.parent);
    if (parent?.kind !== 'module') return { callable: false, reason: `${u.name} is internal to ${u.parent} and cannot be called from a test driver` };
    const vis = parent.visibility?.get(u.name) || parent.defaultVisibility || 'PUBLIC';
    if (vis === 'PRIVATE') return { callable: false, reason: `${u.name} is PRIVATE to module ${u.parent}` };
  }
  // first-appearance order decides input vs output for arguments without INTENT
  const firstRole = new Map();
  for (const r of u.refs) if (!firstRole.has(r.name)) firstRole.set(r.name, r.role);
  const written = new Set(u.refs.filter((r) => r.role === 'write' || r.role === 'arg').map((r) => r.name));
  const args = [];
  for (const a of u.args) {
    const t = symType(u, a.name);
    const decl = fortranDecl(t);
    if (!decl || t.attrs.has('EXTERNAL') || t.attrs.has('POINTER') || t.attrs.has('ALLOCATABLE')) return { callable: false, reason: `Argument ${a.name} (${t.base}) cannot be generated automatically` };
    let dir;
    if (t.intent) dir = t.intent === 'IN' ? 'in' : t.intent === 'OUT' ? 'out' : 'inout';
    else {
      const fr = firstRole.get(a.name);
      dir = fr === 'write' ? 'out' : written.has(a.name) ? 'inout' : 'in';
    }
    let size = null;
    if (t.dims) {
      if (t.dims.length !== 1) return { callable: false, reason: `Argument ${a.name} has ${t.dims.length} dimensions (only 1-D arrays are generated)` };
      const d = t.dims[0].toUpperCase();
      if (/^\d+$/.test(d)) size = { const: Math.min(Number(d), MAX_ARRAY) };
      else if (u.args.some((x) => x.name === d)) size = { arg: d };
      else if (d === '*' || d === ':') size = { arg: null, assumed: true };
      else return { callable: false, reason: `Array ${a.name}(${t.dims[0]}) has a size expression that cannot be generated` };
      if (size.assumed && !u.parent) return { callable: false, reason: `Assumed-shape argument ${a.name} needs an explicit interface` };
    }
    args.push({ name: a.name, type: t.base, decl, dir, array: !!t.dims, size });
  }
  const result = u.kind === 'function' ? { name: 'RESULT', decl: fortranDecl(symType(u, u.result)), type: symType(u, u.result).base } : null;
  if (u.kind === 'function' && !result.decl) return { callable: false, reason: 'Function result type is not supported' };
  return { callable: true, module: u.parent || null, args, result };
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------
const RETURNS = [0.012, -0.008, 0.021, 0.004, -0.015, 0.009, 0.017, -0.003, 0.011, -0.006, 0.014, 0.002];

function baselineScalar(arg, sizesArray) {
  const n = arg.name;
  if (arg.type === 'INTEGER') return sizesArray ? 5 : /TERM|MONTH|NPER|PERIOD/.test(n) ? 60 : /YEAR|YY/.test(n) ? 2024 : 12;
  if (arg.type === 'LOGICAL') return true;
  if (arg.type === 'CHARACTER') return 'TEST';
  if (/RATE|PCT|FRAC|PROB|YIELD/.test(n)) return 0.05;
  if (/^Z$|ZSC|ZVAL|CONF/.test(n)) return 1.65;
  return 10000;
}

function thresholdsFor(u, argName) {
  const out = [];
  for (const st of u.statements) {
    for (const s of [st, st.inner].filter(Boolean)) {
      if (s.kind !== 'if' || !s.cond) continue;
      const c = s.cond;
      for (let i = 1; i < c.length - 1; i++) {
        if (!['.LT.', '.LE.', '.GT.', '.GE.', '.EQ.', '.NE.', '<', '<=', '>', '>=', '==', '/='].includes(c[i].v)) continue;
        const l = c[i - 1];
        const r = c[i + 1];
        const num = (t) => t && t.t === 'n' ? Number(t.v.replace(/[dDqQ]/, 'e').replace(/_\w+$/, '')) : null;
        if (l.t === 'w' && l.u === argName && num(r) !== null && c[i + 2]?.t !== '(') out.push(num(r));
        if (r.t === 'w' && r.u === argName && num(l) !== null) out.push(num(l));
      }
    }
  }
  return [...new Set(out)];
}

function arrayValues(type, n, seed = 0) {
  const vals = [];
  for (let i = 0; i < n; i++) {
    if (type === 'INTEGER') vals.push(i + 1 + seed);
    else if (type === 'LOGICAL') vals.push(i % 2 === 0);
    else if (type === 'CHARACTER') vals.push(`V${i + 1}`);
    else vals.push(RETURNS[(i + seed) % RETURNS.length]);
  }
  return vals;
}

export function generateFortranCases(u, iface, { maxCases = 24 } = {}) {
  const sizers = new Set(iface.args.filter((a) => a.size?.arg).map((a) => a.size.arg));
  const inputs = iface.args.filter((a) => a.dir !== 'out');
  const base = {};
  for (const a of inputs) if (!a.array) base[a.name] = baselineScalar(a, sizers.has(a.name));
  const withArrays = (vals) => {
    const v = { ...vals };
    for (const a of inputs) if (a.array) {
      const n = a.size?.const ?? (a.size?.arg ? Math.max(0, Math.min(Number(v[a.size.arg] ?? 5), MAX_ARRAY)) : 5);
      v[a.name] = arrayValues(a.type, n);
    }
    return v;
  };
  const cases = [];
  const seen = new Set();
  const add = (title, rationale, changes) => {
    const inputsV = withArrays({ ...base, ...changes });
    const sig = JSON.stringify(inputsV);
    if (seen.has(sig) || cases.length >= maxCases) return;
    seen.add(sig);
    cases.push({ id: `C${String(cases.length + 1).padStart(2, '0')}`, title, rationale, changes, inputs: inputsV });
  };
  add('Baseline', 'Typical values chosen from argument names and types', {});
  for (const a of inputs) {
    if (a.array || a.type === 'CHARACTER' || a.type === 'LOGICAL') continue;
    const ts = thresholdsFor(u, a.name);
    for (const t of ts) {
      const step = a.type === 'INTEGER' ? 1 : Math.max(Math.abs(t) * 1e-6, 1e-6);
      for (const [v, how] of [[t - step, 'just below'], [t, 'equal to'], [t + step, 'just above']]) {
        const vv = a.type === 'INTEGER' ? Math.round(v) : Number(v.toPrecision(12));
        if (sizers.has(a.name) && (vv < 0 || vv > MAX_ARRAY)) continue;
        add(`${a.name} ${how} ${t} (${vv})`, `Boundary of a comparison on ${a.name}`, { [a.name]: vv });
      }
    }
  }
  for (const a of inputs) {
    if (a.array || a.type === 'CHARACTER') continue;
    if (a.type === 'LOGICAL') { add(`${a.name} = .FALSE.`, 'Opposite logical value', { [a.name]: false }); continue; }
    add(`${a.name} = 0`, 'Zero value', { [a.name]: 0 });
    if (!sizers.has(a.name)) {
      add(`${a.name} negative`, 'Negative value', { [a.name]: -Math.abs(base[a.name] || 1) });
      if (a.type !== 'INTEGER') add(`${a.name} large (1e9)`, 'Large magnitude: checks overflow and precision', { [a.name]: 1e9 });
    } else {
      add(`${a.name} = 1`, 'Single element', { [a.name]: 1 });
      add(`${a.name} = ${MAX_ARRAY}`, 'Largest generated array', { [a.name]: MAX_ARRAY });
    }
  }
  return {
    unit: u.name, module: iface.module, kind: u.kind,
    inputs: inputs.map((a) => ({ key: a.name, type: a.type, array: a.array })),
    outputs: [...iface.args.filter((a) => a.dir !== 'in').map((a) => ({ key: a.name, type: a.type, array: a.array })), ...(iface.result ? [{ key: 'RESULT', type: iface.result.type, array: false }] : [])],
    cases,
  };
}

// ---------------------------------------------------------------------------
// Driver rendering
// ---------------------------------------------------------------------------
function lit(type, v) {
  if (type === 'INTEGER') return String(Math.trunc(Number(v)));
  if (type === 'LOGICAL') return v ? '.true.' : '.false.';
  if (type === 'CHARACTER') return `'${String(v).replace(/'/g, "''")}'`;
  const n = Number(v);
  let s = Number.isInteger(n) ? `${n}.0` : String(n);
  if (/e/i.test(s)) s = s.replace(/e/i, 'd'); else s += 'd0';
  return s;
}

function wrapF90(line) {
  if (line.length <= 120) return [line];
  const out = [];
  let cur = line;
  while (cur.length > 120) {
    let cut = cur.lastIndexOf(',', 115);
    if (cut < 20) cut = 115;
    out.push(cur.slice(0, cut + 1) + ' &');
    cur = '      ' + cur.slice(cut + 1).trimStart();
  }
  out.push(cur);
  return out;
}

export function renderFortranDriver(u, iface, suite) {
  const L = [];
  const v = (n) => `v_${n.toLowerCase()}`;
  L.push(`! Regression driver for ${u.kind} ${u.name}, generated by LegacyPilot.`);
  L.push(`! ${suite.cases.length} cases. Each output is printed as: @@ <case> <name> <value>`);
  L.push('program lp_driver');
  if (iface.module) L.push(`  use ${iface.module.toLowerCase()}`);
  L.push('  implicit none');
  for (const a of iface.args) L.push(`  ${a.decl} :: ${v(a.name)}${a.array ? `(${MAX_ARRAY})` : ''}`);
  if (iface.result) L.push(`  ${iface.result.decl} :: lp_result`);
  L.push('  integer :: lp_i');
  L.push('  lp_i = 0');
  const sizeOf = (a, c) => (a.size?.const ?? (a.size?.arg ? Number(c.inputs[a.size.arg] ?? 0) : (c.inputs[a.name]?.length ?? MAX_ARRAY)));
  const fmtFor = (type) => (type === 'INTEGER' ? 'i0' : type === 'LOGICAL' ? 'l1' : type === 'CHARACTER' ? 'a' : 'es25.16e3');
  for (const c of suite.cases) {
    L.push('');
    L.push(`  ! ${c.id}: ${c.title}`);
    for (const a of iface.args) {
      if (a.array) {
        L.push(`  ${v(a.name)} = ${a.type === 'CHARACTER' ? "' '" : a.type === 'LOGICAL' ? '.false.' : a.type === 'INTEGER' ? '0' : '0.0d0'}`);
        const vals = c.inputs[a.name];
        if (Array.isArray(vals) && vals.length) L.push(...wrapF90(`  ${v(a.name)}(1:${vals.length}) = (/ ${vals.map((x) => lit(a.type, x)).join(', ')} /)`));
      } else if (a.dir !== 'out' && c.inputs[a.name] !== undefined) L.push(`  ${v(a.name)} = ${lit(a.type, c.inputs[a.name])}`);
      else L.push(`  ${v(a.name)} = ${a.type === 'CHARACTER' ? "' '" : a.type === 'LOGICAL' ? '.false.' : a.type === 'INTEGER' ? '0' : '0.0d0'}`);
    }
    const argList = iface.args.map((a) => v(a.name)).join(', ');
    if (u.kind === 'function') L.push(...wrapF90(`  lp_result = ${u.name.toLowerCase()}(${argList})`));
    else L.push(...wrapF90(`  call ${u.name.toLowerCase()}(${argList})`));
    for (const o of suite.outputs) {
      if (o.key === 'RESULT') { L.push(`  write(*,'(a,${fmtFor(o.type)})') '@@ ${c.id} RESULT ', lp_result`); continue; }
      const a = iface.args.find((x) => x.name === o.key);
      if (a.array) {
        const n = Math.min(sizeOf(a, c), MAX_ARRAY);
        L.push(`  do lp_i = 1, ${n}`);
        L.push(`    write(*,'(a,i0,a,${fmtFor(a.type)})') '@@ ${c.id} ${a.name}(', lp_i, ') ', ${a.type === 'CHARACTER' ? `trim(${v(a.name)}(lp_i))` : `${v(a.name)}(lp_i)`}`);
        L.push('  end do');
      } else L.push(`  write(*,'(a,${fmtFor(a.type)})') '@@ ${c.id} ${a.name} ', ${a.type === 'CHARACTER' ? `trim(${v(a.name)})` : v(a.name)}`);
    }
  }
  L.push('end program lp_driver');
  return L.join('\n') + '\n';
}

export function parseDriverOutput(stdout) {
  const res = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^@@ (\S+) (\S+)\s*(.*)$/);
    if (!m) continue;
    if (!res.has(m[1])) res.set(m[1], {});
    res.get(m[1])[m[2]] = m[3].trim();
  }
  return res;
}

export function sameNumeric(a, b) {
  if (a === b) return true;
  const x = Number(a);
  const y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return String(a).trim() === String(b).trim();
  return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
}

// ---------------------------------------------------------------------------
// Compilation and execution with gfortran
// ---------------------------------------------------------------------------
export async function gfortran(override) {
  return findTool('gfortran', { override });
}

export function parseGfortranDiagnostics(out, nameMap = new Map()) {
  const diags = [];
  const re = /^(.*?):(\d+):(\d+):\s*\r?\n((?:.*\r?\n){0,4}?)\s*(Error|Warning|Fatal Error):\s*(.*)$/gm;
  let m;
  while ((m = re.exec(out))) {
    const base = path.basename(m[1]);
    diags.push({ severity: m[5].startsWith('Warning') ? 'warning' : 'error', code: 'GFORTRAN', message: `gfortran: ${m[6].trim()}`, file: nameMap.get(base) || m[1], line: Number(m[2]), col: Number(m[3]), endCol: Number(m[3]) + 1, source: 'gfortran' });
  }
  if (!diags.length && /Error/.test(out)) {
    const first = out.split(/\r?\n/).find((l) => /Error/.test(l));
    diags.push({ severity: 'error', code: 'GFORTRAN', message: `gfortran: ${first?.trim() || 'compilation failed'}`, file: null, line: 1, col: 1, endCol: 2, source: 'gfortran' });
  }
  return diags;
}

/**
 * Compile sources (ordered: modules first) plus an optional driver and run.
 * @param {Array<{name, text, origin}>} sources
 */
export async function compileAndRun(sources, { driver = null, timeoutMs = 8000, compiler = null, runIt = true } = {}) {
  const tool = compiler || await gfortran();
  if (!tool) return { ok: false, stage: 'toolchain', error: 'gfortran is not available on this server' };
  return withTempDir(async (dir) => {
    const files = [];
    const nameMap = new Map();
    for (const s of sources) {
      const f = path.join(dir, s.name);
      await fs.writeFile(f, s.text);
      files.push(f);
      nameMap.set(s.name, s.origin || s.name);
    }
    if (driver) { const f = path.join(dir, 'lp_driver.f90'); await fs.writeFile(f, driver); files.push(f); nameMap.set('lp_driver.f90', 'generated driver'); }
    const exe = path.join(dir, process.platform === 'win32' ? 'prog.exe' : 'prog');
    const env = safeEnv([path.dirname(tool.path)]);
    const comp = await run(tool.path, ['-O0', '-ffree-line-length-none', '-fno-range-check', '-J', dir, '-o', exe, ...files], { cwd: dir, timeoutMs: 60000, env });
    const diagnostics = parseGfortranDiagnostics(comp.stderr, nameMap);
    if (comp.code !== 0) return { ok: false, stage: 'compile', diagnostics, stderr: comp.stderr.slice(0, 4000) };
    if (!runIt) return { ok: true, stage: 'compile', diagnostics };
    const r = await run(exe, [], { cwd: dir, timeoutMs, env });
    if (r.timedOut) return { ok: false, stage: 'run', error: `Program exceeded the ${timeoutMs / 1000}s time limit`, stdout: r.stdout };
    return { ok: r.code === 0, stage: 'run', exitCode: r.code, stdout: r.stdout, stderr: r.stderr.slice(0, 4000), diagnostics, error: r.code === 0 ? null : `Program exited with code ${r.code}` };
  });
}

/** Syntax check of one file in the context of its dependencies. */
export async function syntaxCheck(sources, target) {
  const tool = await gfortran();
  if (!tool) return null;
  return withTempDir(async (dir) => {
    const nameMap = new Map();
    const files = [];
    for (const s of sources) { const f = path.join(dir, s.name); await fs.writeFile(f, s.text); files.push(f); nameMap.set(s.name, s.origin || s.name); }
    const r = await run(tool.path, ['-fsyntax-only', '-ffree-line-length-none', '-J', dir, ...files], { cwd: dir, timeoutMs: 30000, env: safeEnv([path.dirname(tool.path)]) });
    return parseGfortranDiagnostics(r.stderr, nameMap).filter((d) => !target || d.file === target);
  });
}

/** Run a suite: returns per-case outputs (or a compile/run failure). */
export async function runFortranSuite(u, iface, suite, sources) {
  const driver = renderFortranDriver(u, iface, suite);
  const res = await compileAndRun(sources, { driver });
  if (!res.ok && res.stage !== 'run') return { ok: false, error: res.error || 'Compilation failed', diagnostics: res.diagnostics || [], driver };
  const outs = parseDriverOutput(res.stdout || '');
  const results = suite.cases.map((c) => ({ id: c.id, status: outs.has(c.id) ? 'ok' : 'error', error: outs.has(c.id) ? null : { message: res.error || 'No output (program stopped early)' }, outputs: outs.get(c.id) || {} }));
  return { ok: true, results, driver, stdout: res.stdout };
}

export function compareFortran(suite, results) {
  const cases = suite.cases.map((c) => {
    const r = results.find((x) => x.id === c.id);
    const diffs = [];
    if (!r) return { id: c.id, title: c.title, ok: false, diffs: [{ field: '(case)', expected: 'run', actual: 'missing' }] };
    if (!c.expected) return { id: c.id, title: c.title, ok: r.status === 'ok', diffs: [], actual: r.outputs };
    for (const [k, v] of Object.entries(c.expected.outputs || {})) {
      if (!sameNumeric(v, r.outputs[k])) diffs.push({ field: k, expected: v, actual: r.outputs[k] ?? '(missing)' });
    }
    if (c.expected.status !== r.status) diffs.push({ field: '(status)', expected: c.expected.status, actual: r.error?.message || r.status });
    return { id: c.id, title: c.title, ok: diffs.length === 0, diffs, actual: r.outputs };
  });
  const passed = cases.filter((c) => c.ok).length;
  return { passed, failed: cases.length - passed, total: cases.length, cases };
}
