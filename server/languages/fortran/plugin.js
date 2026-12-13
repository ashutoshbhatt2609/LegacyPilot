// FORTRAN language plugin (fixed and free form). Same contract as the COBOL
// plugin; native compilation uses gfortran when the server allows it.
import path from 'node:path';
import { parseFortran, tokenize, logicalStatements, INTRINSICS, FIXED } from './parser.js';
import { validateFortran, symbolHover, procedureHover, leadingComment, fortranOutline, unitAt, unitSummary, typeText } from './analysis.js';
import { fortranInterface, generateFortranCases, runFortranSuite, compareFortran, renderFortranDriver, compileAndRun, syntaxCheck, gfortran } from './testgen.js';
import { fortranGrammar, fortranFreeGrammar } from '../grammars.js';

const KEYWORD_DOCS = {
  DO: 'Loop. DO label var = start, end[, step] (FORTRAN 77) or DO ... END DO; DO WHILE (cond) loops while the condition holds.',
  IF: 'IF (cond) THEN ... ELSE IF ... ELSE ... END IF, or a one-line logical IF (cond) statement.',
  CALL: 'Invokes a subroutine; arguments are passed by reference.',
  COMMON: 'Shares storage between program units by position, not by name: every unit must declare the block with the same layout.',
  IMPLICIT: 'IMPLICIT NONE disables implicit typing (names beginning I-N are INTEGER, others REAL).',
  GOTO: 'Unconditional jump to a statement label.',
  RETURN: 'Returns from a subroutine or function.',
  INTENT: 'INTENT(IN), INTENT(OUT) or INTENT(INOUT) documents and enforces how a dummy argument is used.',
  PARAMETER: 'Declares a named constant.',
  DIMENSION: 'Declares array bounds.',
  CONTINUE: 'No-op statement, typically the labelled end of a DO loop.',
};

function wordAt(m, line, col) {
  for (const st of m.lstmts) {
    if (line < st.line || line > (st.endLine || st.line)) continue;
    for (const t of tokenize(st)) if (t.line === line && col >= t.col && col < t.col + t.len) return t;
  }
  return null;
}

export default {
  id: 'fortran',
  name: 'FORTRAN',
  extensions: ['.f', '.for', '.f77', '.ftn', '.f90', '.f95', '.f03', '.f08'],
  grammar: fortranGrammar,
  // free-form sources get their own editor grammar (no column-1 comments)
  variants: [{ id: 'fortran-free', extensions: ['.f90', '.f95', '.f03', '.f08'], grammar: fortranFreeGrammar, comment: '!' }],
  comment: 'C',
  promptGuide: [
    'FORTRAN fixed form (.f/.for): column 1 C or * for comments, columns 1-5 statement labels, column 6 continuation mark, statements in columns 7-72. Free form (.f90+): ! comments and & continuation.',
    'Keep IMPLICIT NONE, declare every new variable with an explicit type, add INTENT to dummy arguments of new procedures, and keep COMMON block layouts identical in every unit that uses them.',
    'Prefer structured constructs (IF/THEN/ELSE, DO/END DO, EXIT, CYCLE) over GO TO in new code. Avoid exact equality tests on floating-point values.',
  ].join('\n'),

  kindOf() { return 'source'; },

  analyze(ws, rel, textOverride = null) {
    const text = textOverride ?? ws.read(rel);
    const parsed = parseFortran(text, { file: rel });
    const lstmts = logicalStatements(text, parsed.form);
    const hasProgram = parsed.units.some((u) => u.kind === 'program');
    return {
      lang: 'fortran', rel, parsed, text, lstmts, form: parsed.form,
      kind: hasProgram ? 'program' : parsed.units.some((u) => u.kind === 'module') ? 'module' : 'library',
      units: parsed.units.map((u) => ({ name: u.name, kind: u.kind, line: u.line, parent: u.parent })),
      provides: parsed.units.map((u) => ({ kind: u.kind, name: u.name, line: u.line })),
      deps: {
        uses: [...new Set(parsed.units.flatMap((u) => u.uses.map((x) => x.module)))],
        calls: [...new Set(parsed.units.flatMap((u) => u.calls.map((c) => c.name)))],
        includes: [],
      },
    };
  },

  ctx(ws, rel) {
    const procedures = new Map([...ws.fortranProcedures()].map(([k, v]) => [k, v.unit]));
    return { file: rel, procedures, moduleSymbols: (n) => ws.moduleSymbols(n), commons: ws.commonBlocks() };
  },

  async diagnostics(ws, rel) {
    const m = ws.model(rel);
    const diags = validateFortran(m.text, m.parsed, this.ctx(ws, rel));
    if (ws.options?.compilerChecks !== false) {
      try {
        const sources = ws.fortranSources({ include: rel });
        const comp = await syntaxCheck(sources, rel);
        if (comp) diags.push(...comp);
      } catch { /* compiler unavailable */ }
    }
    return diags;
  },

  async validateText(ws, rel, text) {
    const m = this.analyze(ws, rel, text);
    const diags = validateFortran(text, m.parsed, this.ctx(ws, rel));
    try {
      const comp = await syntaxCheck(ws.fortranSources({ include: rel, overrides: new Map([[rel, text]]) }), rel);
      if (comp) diags.push(...comp);
    } catch { /* compiler unavailable */ }
    return diags;
  },

  hover(ws, rel, line, col) {
    const m = ws.model(rel);
    const t = wordAt(m, line, col);
    if (!t || t.t !== 'w') return null;
    const u = unitAt(m.parsed, line);
    if (u) {
      if (u.name === t.u && line === u.line) return procedureHover(u, leadingComment(m.text, u.line, m.form));
      const sym = u.symbols.get(t.u);
      if (sym && !(u.kind === 'function' && t.u === u.name && line === u.line)) return symbolHover(u, sym);
      if (u.parent) {
        const parent = m.parsed.units.find((x) => x.name === u.parent);
        const ps = parent?.symbols.get(t.u);
        if (ps) return symbolHover(parent, ps);
      }
    }
    const proc = ws.fortranProcedures().get(t.u);
    if (proc) { const pm = ws.model(proc.rel); return procedureHover(proc.unit, leadingComment(pm.text, proc.unit.line, pm.form)); }
    const mod = ws.fortranModule(t.u);
    if (mod) return `**MODULE ${mod.unit.name}** · ${mod.rel}\n\nPublic: ${[...mod.publicNames].join(', ') || '(none)'}`;
    if (INTRINSICS.has(t.u)) return `**${t.u}** · intrinsic procedure`;
    if (KEYWORD_DOCS[t.u]) return `**${t.u}**\n\n${KEYWORD_DOCS[t.u]}`;
    return null;
  },

  definition(ws, rel, line, col) {
    const m = ws.model(rel);
    const t = wordAt(m, line, col);
    if (!t || t.t !== 'w') return [];
    const u = unitAt(m.parsed, line);
    const sym = u?.symbols.get(t.u);
    if (sym && !(u.kind === 'function' && t.u === u.name)) return [{ file: rel, line: sym.line, col: sym.col }];
    if (u?.parent) {
      const parent = m.parsed.units.find((x) => x.name === u.parent);
      const ps = parent?.symbols.get(t.u);
      if (ps) return [{ file: rel, line: ps.line, col: ps.col }];
    }
    if (u && t.u === u.name) return [{ file: rel, line: u.line, col: u.col }];
    const proc = ws.fortranProcedures().get(t.u);
    if (proc) return [{ file: proc.rel, line: proc.unit.line, col: proc.unit.col }];
    const mod = ws.fortranModule(t.u);
    if (mod) return [{ file: mod.rel, line: mod.unit.line, col: mod.unit.col }];
    return [];
  },

  references(ws, rel, line, col) {
    const m = ws.model(rel);
    const t = wordAt(m, line, col);
    if (!t || t.t !== 'w') return [];
    const out = [];
    const u = unitAt(m.parsed, line);
    const local = u?.symbols.get(t.u) && !ws.fortranProcedures().has(t.u);
    if (local) {
      const s = u.symbols.get(t.u);
      out.push({ file: rel, line: s.line, col: s.col, endCol: s.col + t.u.length });
      for (const r of u.refs) if (r.name === t.u) out.push({ file: rel, line: r.line, col: r.col, endCol: r.col + r.len });
      return out;
    }
    // procedure / module: search every FORTRAN file
    for (const f of ws.filesOf('fortran')) {
      const fm = ws.model(f);
      for (const unit of fm.parsed.units) {
        if (unit.name === t.u) out.push({ file: f, line: unit.line, col: unit.col, endCol: unit.col + unit.nameLen });
        for (const c of unit.calls) if (c.name === t.u) out.push({ file: f, line: c.line, col: c.col, endCol: c.col + c.len });
        for (const r of unit.refs) if (r.name === t.u && r.call) out.push({ file: f, line: r.line, col: r.col, endCol: r.col + r.len });
        for (const us of unit.uses) if (us.module === t.u) out.push({ file: f, line: us.line, col: us.col, endCol: us.col + us.len });
      }
    }
    return out;
  },

  completions(ws, rel, line) {
    const m = ws.model(rel);
    const u = unitAt(m.parsed, line);
    const items = [];
    if (u) for (const s of u.symbols.values()) if (!s.name.startsWith('%')) items.push({ label: s.name.toLowerCase(), kind: u.argNames?.has(s.name) ? 'variable' : 'field', detail: typeText(s) });
    for (const [name, p] of ws.fortranProcedures()) items.push({ label: name.toLowerCase(), kind: 'function', detail: `${p.unit.kind} (${p.unit.args.map((a) => a.name.toLowerCase()).join(', ')})` });
    for (const k of ['call', 'do', 'end do', 'if', 'then', 'else', 'end if', 'implicit none', 'integer', 'double precision', 'real', 'logical', 'character', 'intent(in)', 'intent(out)', 'intent(inout)', 'return', 'continue', 'subroutine', 'function', 'module', 'contains', 'use']) items.push({ label: m.form === FIXED ? k.toUpperCase() : k, kind: 'keyword', detail: 'keyword' });
    for (const i of ['abs', 'sqrt', 'dble', 'nint', 'dnint', 'mod', 'max', 'min', 'exp', 'log', 'sum', 'size', 'trim', 'len_trim']) items.push({ label: m.form === FIXED ? i.toUpperCase() : i, kind: 'function', detail: 'intrinsic' });
    return items;
  },

  outline(ws, rel) { return fortranOutline(ws.model(rel).parsed); },
  layouts() { return []; },

  facts(ws, rel, range = null) {
    const m = ws.model(rel);
    const units = m.parsed.units.filter((u) => !range || (u.line <= range.end && u.endLine >= range.start));
    return {
      kind: m.kind, name: path.basename(rel), file: rel, form: m.form,
      units: units.map((u) => ({ ...unitSummary(u), doc: leadingComment(m.text, u.line, m.form) || undefined })),
      callers: units.flatMap((u) => ws.fortranCallersOf(u.name).map((c) => `${c} -> ${u.name}`)),
    };
  },

  testTargets(ws, rel) {
    const m = ws.model(rel);
    return m.parsed.units.filter((u) => u.kind !== 'module' && u.kind !== 'blockdata').map((u) => {
      if (u.kind === 'program') return { unit: u.name, kind: 'program', callable: true, mode: 'run', reason: 'Main program: the suite replays a full run and compares its output' };
      const iface = fortranInterface(u, m.parsed);
      return { unit: u.name, kind: u.kind, callable: iface.callable, reason: iface.reason };
    });
  },

  async generateTests(ws, rel, unit, { maxCases = 24 } = {}) {
    const m = ws.model(rel);
    const u = m.parsed.units.find((x) => x.name === unit);
    if (!u) throw new Error(`${unit} not found in ${rel}`);
    if (!(await gfortran())) throw new Error('gfortran is not available on this server, so FORTRAN tests cannot be executed');
    if (u.kind === 'program') {
      const res = await compileAndRun(ws.fortranSources({ include: rel, program: rel }));
      if (!res.ok) throw new Error(res.error || `Compilation failed: ${(res.diagnostics || []).map((d) => d.message).join('; ')}`);
      return { version: 1, language: 'fortran', target: { file: rel, unit }, mode: 'run', createdAt: new Date().toISOString(), inputs: [], outputs: [{ key: 'STDOUT' }], cases: [{ id: 'C01', title: 'Full program run', rationale: 'Golden master of the program output', inputs: {}, expected: { status: 'ok', stdout: res.stdout } }] };
    }
    const iface = fortranInterface(u, m.parsed);
    if (!iface.callable) throw new Error(iface.reason);
    const suite = generateFortranCases(u, iface, { maxCases });
    const run = await runFortranSuite(u, iface, suite, ws.fortranSources({ include: rel }));
    if (!run.ok) throw new Error(`${run.error}: ${(run.diagnostics || []).map((d) => d.message).join('; ')}`);
    const cases = suite.cases.map((c) => { const r = run.results.find((x) => x.id === c.id); return { ...c, expected: r ? { status: r.status, outputs: r.outputs } : null }; });
    return { version: 1, language: 'fortran', target: { file: rel, unit }, mode: 'call', createdAt: new Date().toISOString(), inputs: suite.inputs, outputs: suite.outputs, cases };
  },

  async runTests(ws, suite, { overrides = null } = {}) {
    const rel = suite.target.file;
    const m = overrides?.has(rel) ? this.analyze(ws, rel, overrides.get(rel)) : ws.model(rel);
    const u = m.parsed.units.find((x) => x.name === suite.target.unit);
    if (!u) return { error: `${suite.target.unit} no longer exists in ${rel}` };
    if (suite.mode === 'run') {
      const res = await compileAndRun(ws.fortranSources({ include: rel, program: rel, overrides }));
      if (!res.ok && res.stage !== 'run') return { error: res.error || 'Compilation failed', diagnostics: res.diagnostics };
      const exp = (suite.cases[0].expected.stdout || '').split(/\r?\n/);
      const act = (res.stdout || '').split(/\r?\n/);
      const diffs = [];
      for (let i = 0; i < Math.max(exp.length, act.length) && diffs.length < 30; i++) if ((exp[i] ?? '') !== (act[i] ?? '')) diffs.push({ field: `line ${i + 1}`, expected: exp[i] ?? '(none)', actual: act[i] ?? '(none)' });
      return { passed: diffs.length ? 0 : 1, failed: diffs.length ? 1 : 0, total: 1, cases: [{ id: 'C01', title: suite.cases[0].title, ok: !diffs.length, diffs, actual: { stdout: res.stdout } }] };
    }
    const iface = fortranInterface(u, m.parsed);
    if (!iface.callable) return { error: iface.reason };
    const run = await runFortranSuite(u, iface, suite, ws.fortranSources({ include: rel, overrides }));
    if (!run.ok) return { error: run.error, diagnostics: run.diagnostics };
    return compareFortran(suite, run.results);
  },

  /** Run extra cases (for example scenarios proposed by the assistant) and capture their outputs. */
  async runCustomCases(ws, suite, cases) {
    if (suite.mode !== 'call') return [];
    const rel = suite.target.file;
    const m = ws.model(rel);
    const u = m.parsed.units.find((x) => x.name === suite.target.unit);
    if (!u) return [];
    const iface = fortranInterface(u, m.parsed);
    const run = await runFortranSuite(u, iface, { ...suite, cases }, ws.fortranSources({ include: rel }));
    if (!run.ok) throw new Error(run.error);
    return cases.map((c) => { const r = run.results.find((x) => x.id === c.id); return { ...c, expected: r ? { status: r.status, outputs: r.outputs } : null }; });
  },

  renderDriver(ws, suite) {
    if (suite.mode !== 'call') return null;
    const m = ws.model(suite.target.file);
    const u = m.parsed.units.find((x) => x.name === suite.target.unit);
    const iface = fortranInterface(u, m.parsed);
    return { name: `test_${suite.target.unit.toLowerCase()}.f90`, text: renderFortranDriver(u, iface, suite) };
  },

  async equivalence(ws, rel, candidateText) {
    if (!(await gfortran())) return { scope: 'program', equivalent: null, skipped: true, error: 'gfortran is not available on this server: behaviour could not be compared' };
    const overrides = new Map([[rel, candidateText]]);
    const m = ws.model(rel);
    const cand = this.analyze(ws, rel, candidateText);
    const results = [];
    for (const t of this.testTargets(ws, rel)) {
      if (!t.callable) continue;
      if (!cand.parsed.units.some((x) => x.name === t.unit)) { results.push({ unit: t.unit, equivalent: false, error: `${t.unit} was removed` }); continue; }
      let suite;
      try { suite = await this.generateTests(ws, rel, t.unit, { maxCases: 20 }); } catch (e) { results.push({ unit: t.unit, equivalent: null, error: e.message }); continue; }
      const r = await this.runTests(ws, suite, { overrides });
      if (r.error) { results.push({ unit: t.unit, equivalent: false, error: r.error, diagnostics: r.diagnostics }); continue; }
      results.push({ unit: t.unit, equivalent: r.failed === 0, total: r.total, mismatches: r.cases.filter((c) => !c.ok).map((c) => ({ id: c.id, title: c.title, inputs: suite.cases.find((x) => x.id === c.id)?.inputs, diffs: c.diffs })) });
    }
    // callers in other files are re-checked when a procedure's interface changes
    return {
      scope: m.kind, equivalent: results.length ? results.every((r) => r.equivalent !== false) : null,
      units: results, total: results.reduce((a, r) => a + (r.total || 0), 0),
      mismatches: results.flatMap((r) => (r.mismatches || []).map((mm) => ({ ...mm, program: r.unit }))),
      error: results.find((r) => r.error)?.error,
    };
  },

  async runProgram(ws, rel) {
    const m = ws.model(rel);
    const prog = m.parsed.units.find((u) => u.kind === 'program');
    if (!prog) return { error: 'This file has no PROGRAM unit. Run a main program that calls it, or generate tests for its procedures.' };
    const tool = await gfortran();
    if (!tool) return { error: 'gfortran is not available on this server' };
    const t0 = Date.now();
    const res = await compileAndRun(ws.fortranSources({ include: rel, program: rel }));
    if (!res.ok && res.stage !== 'run') return { status: 'error', error: { message: res.error || 'Compilation failed' }, diagnostics: res.diagnostics, stdout: '', ms: Date.now() - t0, engine: tool.version };
    return { status: res.ok ? 'ok' : 'error', error: res.ok ? null : { message: res.error }, stdout: res.stdout, stderr: res.stderr, returnCode: res.exitCode, ms: Date.now() - t0, engine: tool.version };
  },

  normalizeEdit(text, rel) {
    const notes = [];
    const fixedForm = /\.(f|for|f77|ftn)$/i.test(rel);
    let lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ''));
    if (fixedForm) {
      lines = lines.map((l, i) => {
        let x = l.replace(/\t/g, '      ');
        if (x && /^[A-Za-z]/.test(x) && !/^[Cc*!]/.test(x)) { x = `      ${x}`; notes.push(`Line ${i + 1}: moved statement to column 7`); }
        if (x.length > 72 && !/^[Cc*!]/.test(x)) notes.push(`Line ${i + 1}: extends past column 72`);
        return x;
      });
    }
    // split() keeps an empty last element for a final newline, so join() restores it
    return { text: lines.join('\n'), notes };
  },
};
