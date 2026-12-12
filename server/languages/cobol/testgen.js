// Deterministic test generation for COBOL subprograms.
//
// 1. Interface analysis: which linkage fields are inputs (read before any
//    guaranteed write on some path) and which are outputs (written).
// 2. Case generation: a baseline case plus boundary cases derived from the
//    program's own decisions (88-levels, comparisons against literals and
//    constant WORKING-STORAGE items, field-vs-field comparisons, signs) and
//    numeric extremes.
// 3. Execution on the built-in runtime, golden-master capture, comparison
//    and behaviour-equivalence checks between an original and a candidate.
// 4. Rendering of a standalone COBOL test driver that any COBOL compiler can
//    run (and that the built-in runtime runs too).
import path from 'node:path';
import { walkStatements, statementRefs, resolveRef } from './parser.js';
import { exprText } from './analysis.js';
import { CobolRuntime } from './interpreter.js';
import { Dec, pow10 } from './decimal.js';

// ---------------------------------------------------------------------------
// Interface analysis
// ---------------------------------------------------------------------------
function leavesOf(item) {
  const out = [];
  const visit = (it) => {
    if (it.level === 88) return;
    if (it.elementary) { out.push(it); return; }
    for (const c of it.children) visit(c);
  };
  visit(item);
  return out;
}

function refLeaves(prog, ref) {
  const it = resolveRef(prog, ref)[0];
  if (!it) return [];
  return leavesOf(it.level === 88 ? it.parent : it);
}

function procRanges(prog) {
  const idx = new Map(prog.paragraphs.map((p, i) => [p.name, i]));
  const sec = new Map();
  for (const s of prog.sections || []) {
    const ids = s.paragraphs.map((n) => idx.get(n)).filter((x) => x !== undefined);
    if (ids.length) sec.set(s.name, [Math.min(...ids), Math.max(...ids)]);
  }
  return (name) => sec.get(name) || (idx.has(name) ? [idx.get(name), idx.get(name)] : null);
}

/**
 * Upward-exposed reads: items that may be read before the program writes
 * them on every path. A forward must-write analysis over the structured
 * control flow (PERFORM ranges, IF/EVALUATE branches, loops, GO TO).
 */
export function exposedReads(prog) {
  const exposed = new Set();
  const rangeOf = procRanges(prog);
  let budget = 40000;
  const allReads = () => {
    for (const pg of prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => {
      for (const { ref, role } of statementRefs(s)) if (role !== 'write' && role !== 'set-cond' && role !== 'meta') for (const l of refLeaves(prog, ref)) exposed.add(l);
    });
  };
  class Budget extends Error {}
  const tick = () => { if (--budget < 0) throw new Budget(); };
  const isStop = (s) => s.type === 'GOBACK' || (s.type === 'STOP' && s.run) || (s.type === 'EXIT' && s.kind === 'PROGRAM');

  function execStmts(list, W, stack) {
    for (const s of list) {
      tick();
      const refs = statementRefs(s);
      for (const { ref, role } of refs) {
        if (role === 'write' || role === 'set-cond' || role === 'meta') continue;
        for (const l of refLeaves(prog, ref)) if (!W.has(l)) exposed.add(l);
      }
      const writeRefs = () => { for (const { ref, role } of refs) if (role === 'write' || role === 'set-cond') for (const l of refLeaves(prog, ref)) W.add(l); };
      if (s.type === 'IF') {
        const a = execStmts(s.then || [], new Set(W), stack);
        const b = execStmts(s.else || [], new Set(W), stack);
        const m = merge([a, b]);
        if (m.stop) return m;
        W = m.W;
        continue;
      }
      if (s.type === 'EVALUATE') {
        const branches = s.whens.map((w) => execStmts(w.stmts, new Set(W), stack));
        branches.push(execStmts(s.other || [], new Set(W), stack));
        const m = merge(branches);
        if (m.stop) return m;
        W = m.W;
        continue;
      }
      if (s.type === 'PERFORM') {
        if (s.varying) for (const v of s.varying) for (const l of refLeaves(prog, v.ref)) W.add(l);
        const once = s.testAfter || (s.times && s.times.k === 'num' && Number(s.times.v) >= 1) || (!s.until && !s.varying && !s.times);
        let res;
        if (s.target) {
          const a = rangeOf(s.target);
          const b = s.thru ? rangeOf(s.thru) : a;
          res = a && b ? execRange(a[0], b[1], new Set(W), stack) : { W: new Set(W) };
        } else res = execStmts(s.inline || [], new Set(W), stack);
        if (res.stop && once) return res;
        if (once && !res.stop) W = res.W;
        continue;
      }
      if (s.type === 'GO' && !s.dependingOn && s.targets.length) {
        return { W, jump: s.targets[0] };
      }
      // other nested lists (ON SIZE ERROR, AT END...) may or may not run
      for (const key of ['onSizeError', 'notOnSizeError', 'atEnd', 'notAtEnd', 'invalidKey', 'notInvalidKey', 'onException', 'notOnException', 'onOverflow', 'notOnOverflow']) {
        if (Array.isArray(s[key]) && s[key].length) execStmts(s[key], new Set(W), stack);
      }
      if (s.type === 'SEARCH' && s.whens) for (const w of s.whens) execStmts(w.stmts || [], new Set(W), stack);
      writeRefs();
      if (isStop(s)) return { W, stop: true };
    }
    return { W };
  }

  function merge(results) {
    const live = results.filter((r) => !r.stop && !r.jump);
    const jumps = results.filter((r) => r.jump);
    if (!live.length && !jumps.length) return { stop: true, W: new Set() };
    const pool = live.length ? live : jumps;
    let W = new Set(pool[0].W);
    for (const r of pool.slice(1)) W = new Set([...W].filter((x) => r.W.has(x)));
    if (!live.length) return { W, jump: jumps[0].jump };
    return { W };
  }

  function execRange(a, b, W, stack) {
    const key = `${a}:${b}`;
    if (stack.includes(key)) return { W };
    const st = [...stack, key];
    const visits = new Map();
    let i = a;
    while (i <= b && i < prog.paragraphs.length) {
      tick();
      const n = (visits.get(i) || 0) + 1;
      visits.set(i, n);
      if (n > 2) return { W };
      const res = execStmts(prog.paragraphs[i].sentences.flat(), W, st);
      if (res.stop) return res;
      W = res.W;
      if (res.jump) {
        const r = rangeOf(res.jump);
        if (!r) return { W };
        if (r[0] >= a && r[0] <= b) { i = r[0]; continue; }
        return execRange(r[0], prog.paragraphs.length - 1, W, st);
      }
      i++;
    }
    return { W };
  }

  try {
    if (prog.paragraphs.length) execRange(0, prog.paragraphs.length - 1, new Set(), []);
  } catch (e) {
    if (e instanceof Budget) allReads(); else throw e;
  }
  return exposed;
}

function writtenItems(prog) {
  const written = new Set();
  for (const pg of prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => {
    for (const { ref, role } of statementRefs(s)) if (role === 'write' || role === 'set-cond') for (const l of refLeaves(prog, ref)) written.add(l);
  });
  return written;
}

function valueLiteral(v) {
  if (!v) return null;
  if (v.k === 'num') return v.v;
  if (v.k === 'str') return v.v;
  if (v.k === 'fig') return v.v === 'ZERO' ? '0' : v.v === 'SPACE' ? ' ' : null;
  return null;
}

export function fieldKey(prog, item) {
  const n = prog.byName.get(item.name) || [];
  return n.length > 1 && item.record && item.record !== item ? `${item.name} OF ${item.record.name}` : item.name;
}

/** Inputs and outputs of a subprogram's USING parameters. */
export function analyzeInterface(prog) {
  const params = prog.using.map((u) => prog.records.find((r) => r.name === u.name && r.section === 'LINKAGE')).filter(Boolean);
  const exposed = exposedReads(prog);
  const written = writtenItems(prog);
  const inputs = [];
  const outputs = [];
  for (const rec of params) {
    for (const it of leavesOf(rec)) {
      if (it.filler) continue;
      const info = {
        key: fieldKey(prog, it), name: it.name, record: rec.name, pic: it.pic || '', category: it.category,
        digits: it.digits || 0, scale: Math.max(it.scale || 0, 0), signed: !!it.signed, size: it.size, usage: it.usage,
        table: !!(it.dims && it.dims.length),
        conditions: it.children.filter((c) => c.level === 88).map((c) => ({ name: c.name, values: (c.values || []).map(({ v, thru }) => ({ v: valueLiteral(v), thru: thru ? valueLiteral(thru) : null })) })),
        item: it,
      };
      if (info.table) continue; // table elements are not varied/compared individually
      if (exposed.has(it)) inputs.push(info);
      if (written.has(it)) outputs.push(info);
    }
  }
  return { kind: params.length ? 'subprogram' : 'main', params: params.map((p) => ({ name: p.name, size: p.size })), inputs, outputs };
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------
function ulp(f) { return new Dec(1n, f.scale); }
function maxOf(f) { return new Dec(pow10(f.digits) - 1n, f.scale); }
function minOf(f) { return f.signed ? maxOf(f).neg() : Dec.zero(); }
function fits(f, d) { return d.cmp(maxOf(f)) <= 0 && d.cmp(minOf(f)) >= 0; }
function fmt(f, d) { return d.rescale(f.scale).toString(); }
function isNum(f) { return f.category === 'numeric'; }

function defaultNumeric(f, thresholds) {
  const ts = [...new Set(thresholds.map((d) => d.toString()))].map((x) => Dec.parse(x)).sort((a, b) => a.cmp(b));
  let d;
  const positive = ts.filter((t) => t.sign() > 0);
  if (positive.length >= 2) d = positive[0].add(positive[1]).div(2, f.scale);
  else if (positive.length === 1) d = positive[0].cmp(Dec.of(1)) <= 0 ? positive[0].add(14) : positive[0].mul(Dec.parse('1.25'));
  else {
    const intDigits = f.digits - f.scale;
    if (intDigits >= 5) d = Dec.parse('2500');
    else if (intDigits >= 3) d = Dec.parse('250');
    else if (intDigits === 2) d = Dec.parse('25');
    else if (intDigits === 1) d = f.scale >= 3 ? Dec.parse('0.035') : Dec.parse('2');
    else d = Dec.parse('0.5');
  }
  d = d.rescale(f.scale, false);
  if (f.scale === 0 && !d.isInteger()) d = d.integerPart();
  if (!fits(f, d)) d = maxOf(f).div(2, f.scale).rescale(f.scale);
  return d;
}

function defaultAlpha(f) {
  if (/(^|-)ID($|-)|-NO$|-NUM/.test(f.name)) return ('T' + '1'.padStart(Math.max(f.size - 1, 1), '0')).slice(0, f.size);
  if (/NAME/.test(f.name)) return 'SAMPLE'.slice(0, f.size);
  if (/CODE|FLAG|IND|TYPE|STATUS/.test(f.name)) return 'A'.slice(0, f.size);
  return 'TEST'.slice(0, f.size);
}

function unusedChar(values, size) {
  const used = new Set(values.map((v) => String(v ?? '')));
  for (const c of ['Z', 'Q', 'X', '9', '#', '?']) {
    const cand = c.repeat(Math.max(1, Math.min(size, 1)));
    if (!used.has(cand)) return cand;
  }
  return '?';
}

// ---------------------------------------------------------------------------
// Case generation
// ---------------------------------------------------------------------------
/**
 * @returns {{ program, kind, inputs, outputs, cases: [{id, title, rationale, inputs}] }}
 */
export function generateCases(prog, { maxCases = 32 } = {}) {
  const iface = analyzeInterface(prog);
  const byItem = new Map(iface.inputs.map((f) => [f.item, f]));
  const written = writtenItems(prog);
  const constOf = (e) => {
    if (!e) return null;
    if (e.k === 'num') return { d: Dec.parse(e.v), label: e.v };
    if (e.k === 'neg' && e.e?.k === 'num') return { d: Dec.parse(e.e.v).neg(), label: `-${e.e.v}` };
    if (e.k === 'fig' && e.v === 'ZERO') return { d: Dec.zero(), label: 'ZERO' };
    if (e.k === 'ref') {
      const it = resolveRef(prog, e)[0];
      if (it && it.elementary && it.section === 'WORKING-STORAGE' && it.value?.k === 'num' && !written.has(it) && !(it.dims && it.dims.length)) return { d: Dec.parse(it.value.v), label: it.name };
      if (it && it.elementary && it.section === 'WORKING-STORAGE' && it.value?.k === 'fig' && it.value.v === 'ZERO' && !written.has(it)) return { d: Dec.zero(), label: it.name };
    }
    return null;
  };
  const strConstOf = (e) => {
    if (!e) return null;
    if (e.k === 'str') return { s: e.v, label: `'${e.v}'` };
    if (e.k === 'fig' && e.v === 'SPACE') return { s: '', label: 'SPACES' };
    return null;
  };
  const inputOf = (e) => {
    if (!e || e.k !== 'ref' || e.subs || e.refmod) return null;
    const it = resolveRef(prog, e)[0];
    return it ? byItem.get(it) || null : null;
  };

  // collect atomic decisions
  const atoms = [];
  const collect = (c) => {
    if (!c) return;
    if (c.k === 'or' || c.k === 'and') { collect(c.l); collect(c.r); return; }
    if (c.k === 'not' || c.k === 'group') { collect(c.c); return; }
    atoms.push(c);
  };
  for (const pg of prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => {
    if (s.type === 'IF') collect(s.cond);
    if (s.type === 'PERFORM') { collect(s.until); if (s.varying) for (const v of s.varying) collect(v.until); }
    if (s.type === 'EVALUATE') {
      s.subjects.forEach((sub, i) => {
        if (sub.k === 'condsubj') collect(sub.c);
        for (const w of s.whens) for (const set of w.objectSets) {
          const o = set[i];
          if (!o) continue;
          if (o.k === 'cond') collect(o.c);
          if (sub.k === 'expr' && o.k === 'value') atoms.push({ k: 'rel', l: sub.e, op: '=', r: o.e });
          if (sub.k === 'expr' && o.k === 'range') { atoms.push({ k: 'rel', l: sub.e, op: '>=', r: o.from }); atoms.push({ k: 'rel', l: sub.e, op: '<=', r: o.to }); }
        }
      });
    }
  });

  // thresholds per numeric field for baseline selection
  const thresholds = new Map();
  for (const a of atoms) {
    if (a.k !== 'rel') continue;
    for (const [fe, ce] of [[a.l, a.r], [a.r, a.l]]) {
      const f = inputOf(fe);
      const c = constOf(ce);
      if (f && c && isNum(f)) { if (!thresholds.has(f)) thresholds.set(f, []); thresholds.get(f).push(c.d); }
    }
  }

  const baseline = {};
  for (const f of iface.inputs) {
    if (f.conditions.length && f.conditions[0].values.length && f.conditions[0].values[0].v !== null) baseline[f.key] = isNum(f) ? fmt(f, Dec.parse(f.conditions[0].values[0].v)) : f.conditions[0].values[0].v;
    else if (isNum(f)) baseline[f.key] = fmt(f, defaultNumeric(f, thresholds.get(f) || []));
    else baseline[f.key] = defaultAlpha(f);
  }

  const cases = [];
  const seen = new Set();
  const add = (title, rationale, changes, priority) => {
    const inputs = { ...baseline, ...changes };
    const sig = JSON.stringify(Object.entries(inputs).sort());
    if (seen.has(sig)) return;
    seen.add(sig);
    cases.push({ title, rationale, inputs, changes, priority });
  };
  add('Baseline', 'Typical values: first condition-name of each coded field, mid-range amounts', {}, 0);

  for (const a of atoms) {
    if (a.k === 'cond') {
      const it = resolveRef(prog, a.ref)[0];
      const f = it && it.level === 88 ? byItem.get(it.parent) : null;
      if (!f) continue;
      for (const c of f.conditions) {
        const v = c.values[0]?.v;
        if (v === null || v === undefined) continue;
        add(`${f.name} = ${isNum(f) ? v : `'${v}'`} (${c.name})`, `Drives the ${c.name} branch`, { [f.key]: isNum(f) ? fmt(f, Dec.parse(v)) : v }, 1);
      }
      const all = f.conditions.flatMap((c) => c.values.map((x) => x.v));
      if (isNum(f)) {
        const m = maxOf(f);
        if (!all.includes(m.toString())) add(`${f.name} matches no condition (${fmt(f, m)})`, 'Value outside every 88-level', { [f.key]: fmt(f, m) }, 2);
      } else {
        const u = unusedChar(all, f.size);
        add(`${f.name} matches no condition ('${u}')`, 'Value outside every 88-level: exercises the fall-through path', { [f.key]: u }, 2);
      }
    } else if (a.k === 'rel') {
      let f = inputOf(a.l);
      let other = a.r;
      if (!f) { f = inputOf(a.r); other = a.l; }
      if (!f) continue;
      if (isNum(f)) {
        const c = constOf(other);
        if (c) {
          const u = ulp(f);
          const pts = [[c.d.sub(u), 'just below'], [c.d, 'equal to'], [c.d.add(u), 'just above']];
          for (const [d, how] of pts) {
            const dd = d.rescale(f.scale);
            if (!fits(f, dd)) continue;
            add(`${f.name} ${how} ${c.label} (${fmt(f, dd)})`, `Boundary of ${exprText(a.l)} ${a.op} ${exprText(a.r)}`, { [f.key]: fmt(f, dd) }, 1);
          }
          continue;
        }
        const g = inputOf(other);
        if (g && isNum(g)) {
          const base = Dec.parse(baseline[g.key]);
          const u = ulp(f);
          for (const [d, how] of [[base.sub(u), 'just below'], [base, 'equal to'], [base.add(u), 'just above']]) {
            const dd = d.rescale(f.scale);
            if (!fits(f, dd)) continue;
            add(`${f.name} ${how} ${g.name} (${fmt(f, dd)} vs ${baseline[g.key]})`, `Boundary of ${exprText(a.l)} ${a.op} ${exprText(a.r)}`, { [f.key]: fmt(f, dd) }, 1);
          }
        }
      } else {
        const sc = strConstOf(other);
        if (sc) {
          add(`${f.name} = ${sc.label}`, `Satisfies ${exprText(a.l)} ${a.op} ${exprText(a.r)}`, { [f.key]: sc.s }, 1);
          add(`${f.name} differs from ${sc.label}`, `Fails ${exprText(a.l)} ${a.op} ${exprText(a.r)}`, { [f.key]: unusedChar([sc.s], f.size) }, 2);
        }
      }
    } else if (a.k === 'sign') {
      const f = inputOf(a.e);
      if (!f || !isNum(f)) continue;
      const u = ulp(f);
      for (const d of [u.neg(), Dec.zero(), u]) if (fits(f, d)) add(`${f.name} = ${fmt(f, d)}`, `Sign test ${a.sign}`, { [f.key]: fmt(f, d) }, 1);
    }
  }
  // numeric extremes
  for (const f of iface.inputs) {
    if (!isNum(f) || f.conditions.length) continue;
    add(`${f.name} = zero`, 'Zero amount', { [f.key]: fmt(f, Dec.zero()) }, 3);
    add(`${f.name} at maximum (${fmt(f, maxOf(f))})`, `Largest value PIC ${f.pic} can hold: checks for size errors and truncation`, { [f.key]: fmt(f, maxOf(f)) }, 3);
    if (f.signed) add(`${f.name} negative (${fmt(f, Dec.parse(baseline[f.key]).neg())})`, 'Negative amount', { [f.key]: fmt(f, Dec.parse(baseline[f.key]).neg()) }, 3);
  }
  cases.sort((a, b) => a.priority - b.priority);
  const chosen = cases.slice(0, maxCases).map((c, i) => ({ id: `C${String(i + 1).padStart(2, '0')}`, title: c.title, rationale: c.rationale, changes: c.changes, inputs: c.inputs }));
  return {
    program: prog.programId, kind: iface.kind,
    inputs: iface.inputs.map(({ item, ...f }) => f),
    outputs: iface.outputs.map(({ item, ...f }) => f),
    cases: chosen,
  };
}

// ---------------------------------------------------------------------------
// Execution, golden master, comparison
// ---------------------------------------------------------------------------
export function executableLines(prog, file = prog.file) {
  const lines = new Set();
  for (const pg of prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => { if (s.file === file || (!s.file && file === prog.file)) lines.add(s.line); });
  return lines;
}

/** Run each case on the built-in runtime and read every output field. */
export function runCases(prog, suite, { resolveProgram, maxSteps = 500000, timeoutMs = 4000 } = {}) {
  const outKeys = suite.outputs.map((o) => o.key);
  const covered = new Set();
  const results = suite.cases.map((c) => {
    const rt = new CobolRuntime({ resolveProgram, maxSteps, timeoutMs });
    let res;
    try {
      res = rt.invokeWithFields(prog, c.inputs);
    } catch (e) {
      return { id: c.id, status: 'error', error: { message: e.message }, outputs: {}, displays: [] };
    }
    const outputs = {};
    for (const k of outKeys) {
      try { outputs[k] = res.read(k); } catch (e) { outputs[k] = `#ERR ${e.message}`; }
    }
    for (const l of res.coverage?.[prog.file] || []) covered.add(l);
    return { id: c.id, status: res.status, error: res.error, outputs, displays: res.displays.slice(0, 50), steps: res.steps };
  });
  const exec = executableLines(prog);
  const hit = [...exec].filter((l) => covered.has(l));
  return { results, coverage: { file: prog.file, executable: exec.size, covered: hit.length, percent: exec.size ? Math.round((hit.length / exec.size) * 1000) / 10 : 100, lines: hit.sort((a, b) => a - b), missed: [...exec].filter((l) => !covered.has(l)).sort((a, b) => a - b) } };
}

/**
 * Generate a suite and extend it with a coverage-guided search: pairs of
 * decision cases are combined when together they reach statements that no
 * single case executed (e.g. a nested IF that needs two conditions).
 */
export function generateSuite(prog, { resolveProgram, maxCases = 32, budgetRuns = 400 } = {}) {
  const suite = generateCases(prog, { maxCases });
  let run = runCases(prog, suite, { resolveProgram });
  if (!run.coverage.missed.length || suite.cases.length < 2) return { suite, run };
  const baseline = suite.cases[0].inputs;
  const covered = new Set(run.coverage.lines);
  const candidates = suite.cases.filter((c) => Object.keys(c.changes || {}).length);
  const added = [];
  const seen = new Set(suite.cases.map((c) => JSON.stringify(Object.entries(c.inputs).sort())));
  let runs = 0;
  outer: for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (runs >= budgetRuns || added.length >= 8 || covered.size >= run.coverage.executable) break outer;
      const a = candidates[i];
      const b = candidates[j];
      if (Object.keys(a.changes).some((k) => k in b.changes)) continue;
      const changes = { ...a.changes, ...b.changes };
      const inputs = { ...baseline, ...changes };
      const sig = JSON.stringify(Object.entries(inputs).sort());
      if (seen.has(sig)) continue;
      seen.add(sig);
      runs++;
      const c = { id: 'X', title: `${a.title} + ${b.title}`, rationale: 'Combination found by coverage-guided search: reaches statements no single case executed', changes, inputs };
      const r = runCases(prog, { ...suite, cases: [c] }, { resolveProgram });
      if (r.results[0].status !== 'ok') continue;
      const fresh = r.coverage.lines.filter((l) => !covered.has(l));
      if (fresh.length) { for (const l of r.coverage.lines) covered.add(l); added.push(c); }
    }
  }
  if (!added.length) return { suite, run };
  const all = [...suite.cases, ...added].map((c, i) => ({ ...c, id: `C${String(i + 1).padStart(2, '0')}` }));
  const extended = { ...suite, cases: all };
  run = runCases(prog, extended, { resolveProgram });
  return { suite: extended, run };
}

/** Attach expected outputs (golden master) captured from a run. */
export function captureExpected(suite, run) {
  const byId = new Map(run.results.map((r) => [r.id, r]));
  return {
    ...suite,
    cases: suite.cases.map((c) => {
      const r = byId.get(c.id);
      return { ...c, expected: r ? { status: r.status, outputs: r.outputs, error: r.error?.message || null } : null };
    }),
  };
}

/** Compare a run against the expected values stored in the suite. */
export function compareToExpected(suite, run) {
  const byId = new Map(run.results.map((r) => [r.id, r]));
  const cases = suite.cases.map((c) => {
    const r = byId.get(c.id);
    const diffs = [];
    if (!r) return { id: c.id, title: c.title, ok: false, diffs: [{ field: '(case)', expected: 'run', actual: 'missing' }] };
    if (!c.expected) return { id: c.id, title: c.title, ok: r.status === 'ok', diffs: r.status === 'ok' ? [] : [{ field: '(status)', expected: 'ok', actual: r.error?.message || r.status }], actual: r.outputs };
    if (c.expected.status !== r.status) diffs.push({ field: '(status)', expected: c.expected.error || c.expected.status, actual: r.error?.message || r.status });
    for (const [k, v] of Object.entries(c.expected.outputs || {})) {
      const a = r.outputs[k];
      if (!sameValue(v, a)) diffs.push({ field: k, expected: v, actual: a ?? '(missing)' });
    }
    return { id: c.id, title: c.title, ok: diffs.length === 0, diffs, actual: r.outputs, error: r.error };
  });
  const passed = cases.filter((c) => c.ok).length;
  return { passed, failed: cases.length - passed, total: cases.length, cases, coverage: run.coverage };
}

function sameValue(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  const da = Dec.parse(String(a));
  const db = Dec.parse(String(b));
  if (da && db && /^-?\d*\.?\d+$/.test(String(a).trim()) && /^-?\d*\.?\d+$/.test(String(b).trim())) return da.cmp(db) === 0;
  return String(a).replace(/\s+$/, '') === String(b).replace(/\s+$/, '');
}

/**
 * Behaviour equivalence between an original and a candidate subprogram:
 * boundary cases from both versions run on both, outputs compared.
 */
export function checkEquivalence(origProg, candProg, { resolveProgram, maxCases = 40 } = {}) {
  const a = generateCases(origProg, { maxCases });
  let b = { cases: [] };
  try { b = generateCases(candProg, { maxCases }); } catch { /* candidate may not analyse */ }
  const seen = new Set();
  const merged = [];
  for (const c of [...a.cases, ...b.cases]) {
    // only keys that exist in the original interface are meaningful for both
    const inputs = Object.fromEntries(Object.entries(c.inputs).filter(([k]) => a.inputs.some((f) => f.key === k) || b.inputs?.some?.((f) => f.key === k)));
    const sig = JSON.stringify(Object.entries(inputs).sort());
    if (seen.has(sig)) continue;
    seen.add(sig);
    merged.push({ ...c, id: `C${String(merged.length + 1).padStart(2, '0')}`, inputs });
  }
  const outputs = a.outputs;
  const suite = { program: origProg.programId, kind: a.kind, inputs: a.inputs, outputs, cases: merged.slice(0, maxCases) };
  const safeRun = (prog) => {
    const s = { ...suite, cases: suite.cases.map((c) => ({ ...c, inputs: Object.fromEntries(Object.entries(c.inputs).filter(([k]) => hasField(prog, k))) })) };
    return runCases(prog, s, { resolveProgram });
  };
  const ra = safeRun(origProg);
  const rb = safeRun(candProg);
  const golden = captureExpected(suite, ra);
  const cmp = compareToExpected(golden, rb);
  return {
    equivalent: cmp.failed === 0,
    total: cmp.total, mismatches: cmp.cases.filter((c) => !c.ok).map((c) => ({ id: c.id, title: c.title, inputs: suite.cases.find((x) => x.id === c.id)?.inputs, diffs: c.diffs })),
    coverageOriginal: ra.coverage, coverageCandidate: rb.coverage,
  };
}

function hasField(prog, key) {
  const m = String(key).toUpperCase().match(/^([A-Z0-9-]+)/);
  return !!(m && prog.byName.has(m[1]));
}

/** Equivalence for main programs: same input files, compare DISPLAY output and written files. */
export function checkMainEquivalence(origProg, candProg, { resolveProgram, readFile } = {}) {
  const run = (prog) => new CobolRuntime({ resolveProgram, readFile, maxSteps: 2_000_000, timeoutMs: 8000 }).runMain(prog);
  const a = run(origProg);
  const b = run(candProg);
  const diffs = [];
  if (a.status !== b.status) diffs.push({ field: '(status)', expected: a.error?.message || a.status, actual: b.error?.message || b.status });
  if (a.returnCode !== b.returnCode) diffs.push({ field: 'RETURN-CODE', expected: String(a.returnCode), actual: String(b.returnCode) });
  const n = Math.max(a.displays.length, b.displays.length);
  for (let i = 0; i < n && diffs.length < 40; i++) {
    if ((a.displays[i] ?? '') !== (b.displays[i] ?? '')) diffs.push({ field: `DISPLAY line ${i + 1}`, expected: a.displays[i] ?? '(none)', actual: b.displays[i] ?? '(none)' });
  }
  for (const k of new Set([...Object.keys(a.outputs), ...Object.keys(b.outputs)])) {
    if ((a.outputs[k] ?? '') !== (b.outputs[k] ?? '')) diffs.push({ field: `file ${k}`, expected: `${(a.outputs[k] ?? '').split('\n').length} records`, actual: `${(b.outputs[k] ?? '').split('\n').length} records (content differs)` });
  }
  return { equivalent: diffs.length === 0, total: 1, mismatches: diffs.length ? [{ id: 'MAIN', title: 'Full program run with workspace data files', diffs }] : [], original: { status: a.status, displays: a.displays.length, steps: a.steps }, candidate: { status: b.status, displays: b.displays.length, steps: b.steps } };
}

// ---------------------------------------------------------------------------
// COBOL driver rendering
// ---------------------------------------------------------------------------
const AREA_A = '       ';
const AREA_B = '           ';

function cobolLiteral(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** Wrap a statement into fixed-format lines (columns 12-72), never splitting literals. */
function wrapStmt(text, indent = AREA_B) {
  const words = text.match(/'(?:[^']|'')*'|\S+/g) || [];
  const lines = [];
  let cur = indent;
  for (const w of words) {
    if (cur.trim() && (cur + ' ' + w).length > 72) { lines.push(cur); cur = indent + '    ' + w; }
    else cur = cur.trim() ? `${cur} ${w}` : indent + w;
  }
  if (cur.trim()) lines.push(cur);
  return lines;
}

function recordSourceLines(prog, rec, sourceText) {
  const lines = sourceText.split(/\r?\n/);
  const sameFile = prog.items.filter((it) => it.file === rec.file && (it.level === 1 || it.level === 77) && it.line > rec.line).map((it) => it.line);
  const procLine = prog.divisions?.procedure?.line || lines.length + 1;
  const end = Math.min(...sameFile, procLine) - 1;
  return lines.slice(rec.line - 1, end).filter((l) => l.trim() && !/^\s*$/.test(l) && !/^.{6}\*/.test(l) && !/SECTION\.\s*$/.test(l));
}

/**
 * Render a self-checking COBOL driver for a suite with expected values.
 * @param {object} opts { sourceText, copybookName(file) }
 */
export function renderCobolDriver(prog, suite, { sourceText = '', copybookName = (f) => path.basename(f).replace(/\.[^.]+$/, '').toUpperCase() } = {}) {
  const id = `T${prog.programId}`.slice(0, 8);
  const params = prog.using.map((u) => prog.records.find((r) => r.name === u.name && r.section === 'LINKAGE')).filter(Boolean);
  const out = [];
  const date = new Date().toISOString().slice(0, 10);
  out.push(`${AREA_A}IDENTIFICATION DIVISION.`);
  out.push(`${AREA_A}PROGRAM-ID. ${id}.`);
  const rule = `      *${'-'.repeat(64)}*`;
  const box = (t) => `      * ${t.slice(0, 63).padEnd(63)}*`;
  out.push(rule);
  out.push(box(`REGRESSION SUITE FOR ${prog.programId}`));
  out.push(box(`GENERATED BY LEGACYPILOT ON ${date}: ${suite.cases.length} CASES.`));
  out.push(box('EXPECTED VALUES WERE CAPTURED FROM THE CURRENT PROGRAM.'));
  out.push(box('RETURN-CODE 0 = ALL PASSED, 8 = AT LEAST ONE FAILURE.'));
  out.push(rule);
  out.push(`${AREA_A}DATA DIVISION.`);
  out.push(`${AREA_A}WORKING-STORAGE SECTION.`);
  out.push(`${AREA_A}01  TS-PASSED                 PIC 9(4) VALUE ZERO.`);
  out.push(`${AREA_A}01  TS-FAILED                 PIC 9(4) VALUE ZERO.`);
  out.push(`${AREA_A}01  TS-CASE-FAILED            PIC X    VALUE 'N'.`);
  out.push(`${AREA_A}    88  TS-CASE-BAD                    VALUE 'Y'.`);
  const copied = new Set();
  for (const rec of params) {
    if (rec.file !== prog.file) {
      const nm = copybookName(rec.file);
      if (!copied.has(nm)) { out.push(`${AREA_A}COPY ${nm}.`); copied.add(nm); }
    } else {
      for (const l of recordSourceLines(prog, rec, sourceText)) out.push(l.replace(/\s+$/, '').slice(0, 72));
    }
  }
  out.push(`${AREA_A}PROCEDURE DIVISION.`);
  out.push(`${AREA_A}0000-MAIN.`);
  for (const c of suite.cases) out.push(`${AREA_B}PERFORM ${c.id}-CASE`);
  out.push(`${AREA_B}DISPLAY '${id} PASSED ' TS-PASSED ' FAILED ' TS-FAILED`);
  out.push(`${AREA_B}IF TS-FAILED > ZERO`);
  out.push(`${AREA_B}    MOVE 8 TO RETURN-CODE`);
  out.push(`${AREA_B}ELSE`);
  out.push(`${AREA_B}    MOVE 0 TO RETURN-CODE`);
  out.push(`${AREA_B}END-IF`);
  out.push(`${AREA_B}STOP RUN.`);
  const outByKey = new Map(suite.outputs.map((o) => [o.key, o]));
  const inByKey = new Map(suite.inputs.map((o) => [o.key, o]));
  for (const c of suite.cases) {
    out.push('      *');
    out.push(`      * ${c.id}: ${c.title}`.slice(0, 72));
    out.push(`${AREA_A}${c.id}-CASE.`);
    out.push(`${AREA_B}MOVE 'N' TO TS-CASE-FAILED`);
    for (const rec of params) out.push(`${AREA_B}INITIALIZE ${rec.name}`);
    for (const [k, v] of Object.entries(c.inputs)) {
      const f = inByKey.get(k);
      const lit = f && f.category === 'numeric' ? String(v) : cobolLiteral(v);
      out.push(...wrapStmt(`MOVE ${lit} TO ${k}`));
    }
    out.push(...wrapStmt(`CALL '${prog.programId}' USING ${params.map((r) => r.name).join(' ')}`));
    for (const [k, v] of Object.entries(c.expected?.outputs || {})) {
      const f = outByKey.get(k);
      if (!f || String(v).startsWith('#ERR')) continue;
      const lit = f.category === 'numeric' ? String(v) : (v === '' ? 'SPACES' : cobolLiteral(v));
      out.push(...wrapStmt(`IF ${k} NOT = ${lit}`));
      out.push(`${AREA_B}    SET TS-CASE-BAD TO TRUE`);
      out.push(...wrapStmt(`DISPLAY '${c.id} FAIL ${k.split(' ')[0]}'`, `${AREA_B}    `));
      out.push(`${AREA_B}END-IF`);
    }
    out.push(`${AREA_B}IF TS-CASE-BAD`);
    out.push(`${AREA_B}    ADD 1 TO TS-FAILED`);
    out.push(`${AREA_B}ELSE`);
    out.push(`${AREA_B}    ADD 1 TO TS-PASSED`);
    out.push(`${AREA_B}END-IF.`);
  }
  return out.join('\n') + '\n';
}
