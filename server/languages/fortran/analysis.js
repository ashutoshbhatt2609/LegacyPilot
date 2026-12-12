// Static analysis for FORTRAN: validation, hover, outline, symbols.
import { FIXED, INTRINSICS, implicitTypeOf } from './parser.js';

const REAL_TYPES = new Set(['REAL', 'DOUBLE PRECISION', 'COMPLEX', 'DOUBLE COMPLEX']);

export function typeText(sym) {
  if (!sym) return '';
  let t = sym.type || `${sym.implicitType || implicitTypeOf(sym.name)} (implicit)`;
  if (sym.kind) t += `(kind=${sym.kind})`;
  if (sym.charLen) t += `*${sym.charLen}`;
  return t;
}

export function symbolHover(unit, sym, relPath = (f) => f) {
  const lines = [];
  const role = unit.argNames?.has(sym.name) ? 'dummy argument' : sym.attrs?.has('PARAMETER') ? 'named constant' : sym.attrs?.has('RESULT') ? 'function result' : 'local variable';
  lines.push(`**${sym.name}** · ${role} of ${unit.kind} ${unit.name}`);
  const parts = [`\`${typeText(sym)}\``];
  if (sym.dims) parts.push(`dimension(${sym.dims.join(', ')})`);
  if (sym.intent) parts.push(`intent(${sym.intent.toLowerCase()})`);
  for (const a of sym.attrs || []) if (!['PARAMETER', 'RESULT', 'COMMON'].includes(a)) parts.push(a.toLowerCase());
  lines.push(parts.join(', '));
  if (sym.common) lines.push(`In COMMON block /${sym.common === '//' ? '' : sym.common}/`);
  if (sym.init) lines.push(`Initial value: \`${sym.init}\``);
  if (!sym.type && !sym.attrs?.has('RESULT')) lines.push(unit.implicitNone ? 'Not declared (error under IMPLICIT NONE)' : `Implicitly typed ${sym.implicitType || implicitTypeOf(sym.name)} by first letter`);
  lines.push(`Declared at ${relPath(unit.file)}:${sym.line}`);
  return lines.join('\n\n');
}

export function procedureHover(unit, doc, relPath = (f) => f) {
  const sig = unit.args.map((a) => {
    const s = unit.symbols.get(a.name);
    return `${a.name}: ${typeText(s)}${s?.dims ? `(${s.dims.join(',')})` : ''}${s?.intent ? ` [${s.intent.toLowerCase()}]` : ''}`;
  });
  const lines = [`**${unit.kind.toUpperCase()} ${unit.name}**${unit.parent ? ` · in module ${unit.parent}` : ''}`];
  if (unit.kind === 'function') lines.push(`Returns \`${typeText(unit.symbols.get(unit.result))}\``);
  if (sig.length) lines.push(sig.map((x) => `- ${x}`).join('\n'));
  if (doc) lines.push(doc);
  lines.push(`Defined in ${relPath(unit.file)}:${unit.line}`);
  return lines.join('\n\n');
}

/** Comment block immediately above a unit header (documentation). */
export function leadingComment(text, line, form) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = line - 2; i >= 0; i--) {
    const l = lines[i];
    const isComment = form === FIXED ? /^[Cc*!]/.test(l) : /^\s*!/.test(l);
    if (!isComment) break;
    const body = l.replace(form === FIXED ? /^[Cc*!]\s?/ : /^\s*!\s?/, '').replace(/^[=\-*\s]+$/, '');
    out.unshift(body);
  }
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.length ? out.join('\n').trim() : '';
}

/**
 * @param {object} ctx { file, procedures: Map(name -> unit), moduleSymbols(name) -> Set|null, commons: Map(block -> [{unit, file, types}]) }
 */
export function validateFortran(text, parsed, ctx = {}) {
  const file = ctx.file || parsed.file;
  const diags = [...parsed.diagnostics];
  const lines = text.split(/\r?\n/);
  if (parsed.form === FIXED) {
    lines.forEach((l, i) => {
      if (/^[Cc*!]/.test(l) || !l.trim()) return;
      if (l.length > 72 && l.slice(72).trim()) diags.push({ severity: 'warning', code: 'COL72', message: `Text beyond column 72 is ignored in fixed form: '${l.slice(72).trim().slice(0, 20)}'`, file, line: i + 1, col: 73, endCol: l.length + 1 });
      if (/\t/.test(l)) diags.push({ severity: 'hint', code: 'TAB', message: 'Tab character in fixed-form source', file, line: i + 1, col: l.indexOf('\t') + 1, endCol: l.indexOf('\t') + 2 });
    });
  }
  for (const u of parsed.units) {
    if (u.kind === 'module' || u.kind === 'blockdata') continue;
    const at = (r, extra = {}) => ({ file, line: r.line, col: r.col, endCol: r.col + (r.len || 1), ...extra });
    // labels
    const seenLabels = new Set();
    for (const st of u.statements) if (st.label) { if (seenLabels.has(st.label)) diags.push({ severity: 'error', code: 'DUP_LABEL', message: `Label ${st.label} is defined more than once`, file, line: st.line, col: 1, endCol: 6 }); seenLabels.add(st.label); }
    for (const g of u.gotoRefs) if (!u.labels.has(g.label)) diags.push({ severity: 'error', code: 'NO_LABEL', message: `Label ${g.label} is not defined in ${u.name}`, ...at(g) });
    // visibility of names
    const visible = new Set([...u.symbols.keys()]);
    let unknownScope = false;
    const addModule = (m) => {
      const syms = ctx.moduleSymbols ? ctx.moduleSymbols(m) : null;
      if (!syms) unknownScope = true; else for (const s of syms) visible.add(s);
    };
    for (const us of u.uses) addModule(us.module);
    if (u.parent) {
      const parent = parsed.units.find((x) => x.name === u.parent);
      if (parent) {
        for (const s of parent.symbols.keys()) visible.add(s);
        for (const c of parent.contains) visible.add(c.name);
        for (const us of parent.uses) addModule(us.module);
      }
    }
    for (const c of u.contains) visible.add(c.name);
    const procs = ctx.procedures || new Map();
    const reported = new Set();
    for (const r of u.refs) {
      if (visible.has(r.name) || INTRINSICS.has(r.name) || procs.has(r.name) || r.name === u.name) continue;
      if (u.implicitNone && !unknownScope) {
        if (reported.has(r.name)) continue;
        reported.add(r.name);
        diags.push({ severity: 'error', code: 'UNDECLARED', message: `${r.name} is not declared (IMPLICIT NONE is in effect)${suggestName(r.name, visible)}`, ...at(r) });
      } else if (!u.implicitNone && !r.call) {
        if (reported.has(r.name)) continue;
        reported.add(r.name);
        diags.push({ severity: 'warning', code: 'IMPLICIT', message: `${r.name} is implicitly typed ${implicitTypeOf(r.name)}; declare it (a misspelt name silently becomes a new variable)${suggestName(r.name, visible)}`, ...at(r) });
      }
    }
    if (!u.implicitNone && !u.parent) diags.push({ severity: 'hint', code: 'NO_IMPLICIT_NONE', message: `${u.kind.toUpperCase()} ${u.name} has no IMPLICIT NONE`, file, line: u.line, col: u.col, endCol: u.col + u.nameLen });
    // calls to known procedures
    for (const c of u.calls) {
      const target = procs.get(c.name) || u.contains.find((x) => x.name === c.name) || parsed.units.find((x) => x.name === c.name);
      if (!target) {
        if (!INTRINSICS.has(c.name)) diags.push({ severity: 'info', code: 'EXTERNAL_CALL', message: `Subroutine ${c.name} is not defined in this workspace (external library)`, ...at(c) });
        continue;
      }
      if (target.kind === 'function') diags.push({ severity: 'error', code: 'CALL_FUNCTION', message: `${c.name} is a FUNCTION and cannot be invoked with CALL`, ...at(c) });
      else if (target.args.length !== c.args.length && !target.args.some((a) => target.symbols.get(a.name)?.attrs?.has('OPTIONAL'))) {
        diags.push({ severity: 'error', code: 'ARG_COUNT', message: `${c.name} expects ${target.args.length} ${target.args.length === 1 ? 'argument' : 'arguments'} (${target.args.map((a) => a.name).join(', ')}), got ${c.args.length}`, ...at(c) });
      }
    }
    // intent hints (free form only, legacy F77 code has no INTENT)
    if (parsed.form !== FIXED && (u.kind === 'subroutine' || u.kind === 'function')) {
      for (const a of u.args) {
        const s = u.symbols.get(a.name);
        if (s && !s.intent && !s.attrs?.has('EXTERNAL')) diags.push({ severity: 'hint', code: 'NO_INTENT', message: `Dummy argument ${a.name} has no INTENT`, file, line: a.line, col: a.col, endCol: a.col + a.len });
      }
    }
    // unused and never-assigned locals
    const readSet = new Set();
    const writeSet = new Set();
    for (const r of u.refs) { if (r.role === 'write' || r.role === 'arg' || r.role === 'init') writeSet.add(r.name); if (r.role !== 'write') readSet.add(r.name); }
    for (const s of u.symbols.values()) {
      if (u.argNames.has(s.name) || s.common || s.attrs?.has('RESULT') || s.name.startsWith('%')) continue;
      if (u.kind === 'module') continue;
      const used = readSet.has(s.name) || writeSet.has(s.name);
      if (!used && s.declaredBy?.length) diags.push({ severity: 'hint', code: 'UNUSED', message: `${s.name} is declared but never used`, file, line: s.line, col: s.col, endCol: s.col + (s.len || s.name.length), tags: ['unnecessary'] });
      else if (readSet.has(s.name) && !writeSet.has(s.name) && !s.init && !s.attrs?.has('PARAMETER') && !s.attrs?.has('SAVE')) {
        const first = u.refs.find((r) => r.name === s.name);
        diags.push({ severity: 'warning', code: 'NEVER_SET', message: `${s.name} is used but never assigned`, ...at(first) });
      }
    }
    // statement-level checks
    for (const st of u.statements) {
      const items = [st, st.inner].filter(Boolean);
      for (const s of items) {
        if (s.kind === 'goto') diags.push({ severity: 'hint', code: 'GOTO', message: 'GO TO creates unstructured control flow; consider IF/EXIT/CYCLE', file, line: s.line, col: 1, endCol: 80 });
        if (s.kind === 'if' && s.arithmetic) diags.push({ severity: 'hint', code: 'ARITH_IF', message: 'Arithmetic IF is obsolescent; use IF ... THEN / ELSE', file, line: s.line, col: 1, endCol: 80 });
        if (s.kind === 'if' && s.cond) {
          const c = s.cond;
          for (let i = 0; i < c.length; i++) {
            if (!['.EQ.', '.NE.', '==', '/='].includes(c[i].v)) continue;
            const sides = [c[i - 1], c[i + 1]];
            const realish = sides.some((t) => t && ((t.t === 'n' && /[.EeDd]/.test(t.v)) || (t.t === 'w' && REAL_TYPES.has(u.symbols.get(t.u)?.type || (u.symbols.get(t.u) ? '' : 'x')))));
            if (realish) diags.push({ severity: 'hint', code: 'REAL_EQ', message: 'Exact equality test on a floating-point value; consider a tolerance (ABS(a-b) < eps)', file, line: c[i].line, col: c[i].col, endCol: c[i].col + c[i].len });
          }
        }
      }
    }
  }
  // COMMON block consistency across the workspace
  if (ctx.commons) {
    for (const u of parsed.units) for (const cb of u.commons) {
      const others = (ctx.commons.get(cb.block) || []).filter((o) => o.unit !== u.name);
      const mine = cb.members.map((m) => typeText(u.symbols.get(m)).replace(' (implicit)', ''));
      for (const o of others) {
        if (o.types.length !== mine.length || o.types.some((t, i) => t !== mine[i])) {
          diags.push({ severity: 'warning', code: 'COMMON_MISMATCH', message: `COMMON /${cb.block}/ differs from ${o.unit} (${o.file}): ${mine.length} members [${mine.join(', ')}] vs ${o.types.length} [${o.types.join(', ')}]`, file, line: cb.line, col: 1, endCol: 80 });
          break;
        }
      }
    }
  }
  return diags;
}

function suggestName(name, names) {
  let best = null;
  let bd = 3;
  for (const n of names) {
    if (Math.abs(n.length - name.length) > 2) continue;
    const d = lev(name, n);
    if (d < bd) { bd = d; best = n; }
  }
  return best ? ` (did you mean ${best}?)` : '';
}
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

export function fortranOutline(parsed) {
  const node = (u) => ({
    kind: u.kind, name: u.name, line: u.line, file: u.file,
    detail: u.kind === 'module' ? `${u.contains.length} procedure${u.contains.length === 1 ? '' : 's'}` : u.args.length ? `(${u.args.map((a) => a.name.toLowerCase()).join(', ')})` : '',
    children: u.contains.map(node),
  });
  return parsed.units.filter((u) => !u.parent).map(node);
}

export function unitAt(parsed, line) {
  let best = null;
  for (const u of parsed.units) if (line >= u.line && line <= u.endLine && (!best || u.line >= best.line)) best = u;
  return best;
}

/** Summary used for prompts and offline explanations. */
export function unitSummary(u) {
  const reads = new Set();
  const writes = new Set();
  for (const r of u.refs) (r.role === 'write' ? writes : reads).add(r.name);
  const conditions = u.statements.filter((s) => s.kind === 'if' && s.cond).map((s) => s.cond.map((t) => (t.t === 's' ? `'${t.v}'` : t.v)).join(' '));
  return {
    name: u.name, kind: u.kind, line: u.line, endLine: u.endLine, args: u.args.map((a) => ({ name: a.name, type: typeText(u.symbols.get(a.name)), dims: u.symbols.get(a.name)?.dims || null, intent: u.symbols.get(a.name)?.intent || null })),
    calls: [...new Set(u.calls.map((c) => c.name))], uses: u.uses.map((x) => x.module), commons: u.commons.map((c) => c.block),
    conditions, gotos: u.gotoRefs.filter((g) => !g.doTarget).length, statements: u.statements.length, writes: [...writes], reads: [...reads].filter((x) => !writes.has(x)),
  };
}
