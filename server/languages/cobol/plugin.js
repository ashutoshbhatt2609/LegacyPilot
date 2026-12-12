// COBOL language plugin: connects the parser, analyzer, runtime and test
// generator to a workspace. See docs/EXTENDING.md for the plugin contract.
import path from 'node:path';
import { parseCobol, walkStatements, statementRefs, resolveRef, VERBS } from './parser.js';
import { FIXED } from './lexer.js';
import { validateCobol, itemHover, outlineOf, layoutRows, paragraphSummary, exprText } from './analysis.js';
import { analyzeInterface, generateSuite, captureExpected, runCases, compareToExpected, checkEquivalence, checkMainEquivalence, renderCobolDriver } from './testgen.js';
import { CobolRuntime } from './interpreter.js';
import { cobolGrammar } from '../grammars.js';

const VERB_DOCS = {
  MOVE: 'Copies a value into one or more receiving items, converting and editing to each receiver\'s PICTURE (truncation and padding apply).',
  COMPUTE: 'Evaluates an arithmetic expression and stores the result. ROUNDED rounds half away from zero; otherwise excess decimals are truncated.',
  ADD: 'Adds operands. ADD a TO b changes b; ADD a b GIVING c stores the sum in c only.',
  SUBTRACT: 'Subtracts operands. SUBTRACT a FROM b changes b; GIVING stores the result elsewhere.',
  MULTIPLY: 'Multiplies operands. MULTIPLY a BY b changes b; GIVING stores the product elsewhere.',
  DIVIDE: 'Divides operands; REMAINDER keeps the remainder. Division by zero raises ON SIZE ERROR.',
  PERFORM: 'Executes a paragraph or range (THRU) and returns, optionally in a loop (TIMES, UNTIL, VARYING). Inline PERFORM ... END-PERFORM runs the enclosed statements.',
  EVALUATE: 'Multi-way branch: the first WHEN whose objects match the subjects runs; WHEN OTHER is the default.',
  IF: 'Conditional. Without END-IF the scope ends at the next period, which also closes every enclosing IF.',
  GO: 'GO TO transfers control permanently to another paragraph (no return).',
  GOBACK: 'Returns control to the caller (or ends the run unit when executed in the main program).',
  CALL: 'Invokes another program. BY REFERENCE (default) lets the callee change the caller\'s data; BY CONTENT passes a copy.',
  DISPLAY: 'Writes the operands to standard output (or the UPON device) as one line.',
  ACCEPT: 'Reads a value from standard input or a system source (DATE, TIME, DAY).',
  INITIALIZE: 'Sets alphanumeric items to spaces and numeric items to zero (FILLER and VALUE clauses are not applied).',
  SET: 'SET cond-name TO TRUE moves the 88-level value into its parent; SET index UP/DOWN BY adjusts an index.',
  STRING: 'Concatenates sending items into one receiver, delimited by SIZE or by literals.',
  UNSTRING: 'Splits a sending item into several receivers at the given delimiters.',
  INSPECT: 'Counts (TALLYING), replaces (REPLACING) or translates (CONVERTING) characters in an item.',
  READ: 'Reads the next (or keyed) record; AT END runs when no record is left.',
  WRITE: 'Writes a record to an output file.',
  OPEN: 'Opens files in INPUT, OUTPUT, I-O or EXTEND mode.',
  CLOSE: 'Closes files.',
  STOP: 'STOP RUN ends the whole run unit.',
  EXIT: 'EXIT does nothing (paragraph end marker); EXIT PROGRAM returns to the caller; EXIT PERFORM/PARAGRAPH leave the current scope.',
  SEARCH: 'Serial search of an OCCURS table using its index; SEARCH ALL performs a binary search on a sorted table.',
  CONTINUE: 'No operation; a placeholder where a statement is required.',
};

function tokenAt(parsed, rel, line, col) {
  for (const tk of parsed.tokens) if (tk.file === rel && tk.line === line && col >= tk.col && col < tk.col + (tk.len || 1)) return tk;
  return null;
}

function copyAt(parsed, rel, line, col) {
  return parsed.copybooks.find((c) => c.file === rel && c.line === line && col >= c.col && col <= (c.endCol || c.col + 20)) || null;
}

function sameItem(a, b) { return a && b && a.file === b.file && a.line === b.line && a.name === b.name; }

export default {
  id: 'cobol',
  name: 'COBOL',
  extensions: ['.cbl', '.cob', '.cpy', '.cobol', '.copy', '.ccp'],
  grammar: cobolGrammar,
  comment: '      *',
  promptGuide: [
    'COBOL fixed format: columns 1-6 sequence area (leave blank), column 7 indicator (* for comments, - for continuation), Area A columns 8-11 for DIVISION/SECTION/paragraph names and 01/77/FD entries, Area B columns 12-72 for statements and subordinate levels. Nothing may extend past column 72.',
    'Keep the existing naming style, level numbering and indentation. Reuse copybook fields instead of redefining them. Prefer explicit scope terminators (END-IF, END-EVALUATE, END-PERFORM) in new or changed code.',
    'Numeric fields follow their PICTURE: V is an implied decimal point, S a sign, COMP-3 packed decimal. Arithmetic truncates unless ROUNDED is specified.',
  ].join('\n'),

  kindOf(rel) { return /\.(cpy|copy)$/i.test(rel) ? 'copybook' : 'program'; },

  analyze(ws, rel, textOverride = null, resolverOverride = null) {
    const text = textOverride ?? ws.read(rel);
    const parsed = parseCobol(text, { file: rel, resolveCopybook: resolverOverride || ((name) => ws.resolveCopybook(name)) });
    const prog = parsed.programs[0] || null;
    return {
      lang: 'cobol', rel, parsed, prog, text, form: parsed.format,
      kind: prog ? (prog.using.length ? 'subprogram' : 'program') : 'copybook',
      units: parsed.programs.map((p) => ({ name: p.programId, kind: p.using.length ? 'subprogram' : 'program', line: p.line })),
      provides: prog ? parsed.programs.filter((p) => p.programId).map((p) => ({ kind: 'program', name: p.programId, line: p.line })) : [{ kind: 'copybook', name: path.basename(rel).replace(/\.[^.]+$/, '').toUpperCase(), line: 1 }],
      deps: {
        includes: [...new Set(parsed.copybooks.map((c) => c.resolved).filter(Boolean))],
        missing: parsed.copybooks.filter((c) => !c.resolved).map((c) => c.name),
        calls: prog ? [...new Set(prog.calls.filter((c) => !c.dynamic && c.target).map((c) => c.target.toUpperCase()))] : [],
      },
    };
  },

  diagnostics(ws, rel) {
    const m = ws.model(rel);
    return validateCobol(m.text, m.parsed, { file: rel, knownPrograms: ws.programNames() });
  },

  validateText(ws, rel, text) {
    const m = this.analyze(ws, rel, text);
    return validateCobol(text, m.parsed, { file: rel, knownPrograms: ws.programNames() });
  },

  hover(ws, rel, line, col) {
    const m = ws.model(rel);
    const relPath = (f) => f;
    const cp = copyAt(m.parsed, rel, line, col);
    if (cp) {
      if (!cp.resolved) return `**COPY ${cp.name}** — not found in this workspace`;
      const cm = ws.model(cp.resolved);
      const recs = cm.parsed.fragment?.records || [];
      return [`**Copybook ${cp.name}** · ${cp.resolved}`, recs.map((r) => `\`${r.name}\` ${r.size} bytes, ${r.children.filter((c) => c.level !== 88).length} fields`).join('\n\n') || 'No record definitions', `Included by ${ws.dependentsOf(cp.resolved).length} file(s)`].join('\n\n');
    }
    const tk = tokenAt(m.parsed, rel, line, col);
    if (!tk) return null;
    const prog = m.prog || m.parsed.fragment;
    if (tk.t === 's' && m.prog) {
      const call = m.prog.calls.find((c) => c.line === tk.line && !c.dynamic && c.target?.toUpperCase() === tk.v.toUpperCase());
      if (call) return this.programHover(ws, tk.v.toUpperCase());
    }
    if (tk.t !== 'w') return null;
    if (prog?.byName?.has(tk.u)) {
      const items = prog.byName.get(tk.u);
      return items.slice(0, 3).map((it) => itemHover(it, relPath)).join('\n\n---\n\n') + (items.length > 3 ? `\n\n…and ${items.length - 3} more definitions` : '');
    }
    if (m.prog) {
      const para = m.prog.paragraphs.find((p) => p.name === tk.u && !p.implicit);
      if (para) {
        const s = paragraphSummary(m.prog, para);
        const lines = [`**${para.name}** · paragraph, lines ${para.line}-${para.endLine || para.line}, ${s.statements} statements`];
        if (s.performedBy.length) lines.push(`Performed by ${[...new Set(s.performedBy)].join(', ')}`);
        if (s.goneToBy.length) lines.push(`Reached by GO TO from ${[...new Set(s.goneToBy)].join(', ')}`);
        if (s.writes.length) lines.push(`Sets ${s.writes.slice(0, 8).join(', ')}${s.writes.length > 8 ? '…' : ''}`);
        if (s.reads.length) lines.push(`Reads ${s.reads.slice(0, 8).join(', ')}${s.reads.length > 8 ? '…' : ''}`);
        if (s.calls.length) lines.push(`Calls ${s.calls.join(', ')}`);
        return lines.join('\n\n');
      }
      const sel = m.prog.selects.find((x) => x.name === tk.u);
      if (sel) return `**${sel.name}** · file\n\nASSIGN ${sel.assign} · ${sel.organization} · ACCESS ${sel.access}${sel.status ? ` · FILE STATUS ${sel.status}` : ''}`;
      if (m.prog.programId === tk.u) return this.programHover(ws, tk.u);
    }
    if (VERB_DOCS[tk.u]) return `**${tk.u}** · COBOL verb\n\n${VERB_DOCS[tk.u]}`;
    return null;
  },

  programHover(ws, name) {
    const rel = ws.programFile(name);
    if (!rel) return `**${name}** — external program (not in this workspace)`;
    const m = ws.model(rel);
    const prog = m.parsed.programs.find((p) => p.programId === name) || m.prog;
    const iface = analyzeInterface(prog);
    const lines = [`**PROGRAM ${name}** · ${rel}`];
    if (iface.kind === 'subprogram') {
      lines.push(`USING ${iface.params.map((p) => `${p.name} (${p.size} bytes)`).join(', ')}`);
      if (iface.inputs.length) lines.push(`Inputs: ${iface.inputs.map((f) => f.name).join(', ')}`);
      if (iface.outputs.length) lines.push(`Outputs: ${iface.outputs.map((f) => f.name).join(', ')}`);
    } else lines.push('Main program');
    const callers = ws.callersOf(name);
    if (callers.length) lines.push(`Called by ${callers.join(', ')}`);
    return lines.join('\n\n');
  },

  definition(ws, rel, line, col) {
    const m = ws.model(rel);
    const cp = copyAt(m.parsed, rel, line, col);
    if (cp?.resolved) return [{ file: cp.resolved, line: 1, col: 1 }];
    const tk = tokenAt(m.parsed, rel, line, col);
    if (!tk) return [];
    if (tk.t === 's' && m.prog) {
      const f = ws.programFile(tk.v.toUpperCase());
      if (f) { const pm = ws.model(f); return [{ file: f, line: pm.prog?.programIdToken?.line || 1, col: pm.prog?.programIdToken?.col || 1 }]; }
    }
    if (tk.t !== 'w') return [];
    const prog = m.prog || m.parsed.fragment;
    if (prog?.byName?.has(tk.u)) return prog.byName.get(tk.u).map((it) => ({ file: it.file, line: it.line, col: it.col }));
    if (m.prog) {
      const para = m.prog.paragraphs.find((p) => p.name === tk.u && !p.implicit);
      if (para) return [{ file: para.file || rel, line: para.line, col: para.col }];
      const sec = m.prog.sections.find((s) => s.name === tk.u);
      if (sec) return [{ file: sec.file || rel, line: sec.line, col: sec.col }];
      const sel = m.prog.selects.find((x) => x.name === tk.u);
      if (sel) return [{ file: sel.file || rel, line: sel.line, col: sel.col || 1 }];
    }
    return [];
  },

  references(ws, rel, line, col) {
    const m = ws.model(rel);
    const tk = tokenAt(m.parsed, rel, line, col);
    if (!tk || tk.t !== 'w') return [];
    const prog = m.prog || m.parsed.fragment;
    const out = [];
    const push = (file, l, c, len) => out.push({ file, line: l, col: c, endCol: c + len });
    const target = prog?.byName?.get(tk.u)?.[0];
    if (target) {
      push(target.file, target.line, target.col, target.name.length);
      // every program that can see the definition (same program or a program including the copybook)
      const files = target.file === rel && m.prog ? [rel] : [rel, ...ws.dependentsOf(target.file)];
      for (const f of new Set(files)) {
        const fm = ws.model(f);
        for (const p of fm.parsed.programs) {
          for (const pg of p.paragraphs) walkStatements(pg.sentences.flat(), (s) => {
            for (const { ref } of statementRefs(s)) {
              if (!ref || ref.name !== tk.u) continue;
              const it = resolveRef(p, ref)[0];
              if (it && (sameItem(it, target) || (it.file === target.file && it.line === target.line))) push(ref.file || f, ref.line, ref.col, ref.len || ref.name.length);
            }
          });
        }
      }
      return dedupeLocs(out);
    }
    if (m.prog) {
      const para = m.prog.paragraphs.find((p) => p.name === tk.u);
      if (para) {
        push(para.file || rel, para.line, para.col, para.name.length);
        for (const pg of m.prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => {
          if (s.type === 'PERFORM' && s.target === tk.u && s.targetTok) push(s.targetTok.file || rel, s.targetTok.line, s.targetTok.col, s.targetTok.len);
          if (s.type === 'PERFORM' && s.thru === tk.u && s.thruTok) push(s.thruTok.file || rel, s.thruTok.line, s.thruTok.col, s.thruTok.len);
          if (s.type === 'GO') s.targets.forEach((t, i) => { if (t === tk.u && s.targetToks[i]) push(s.targetToks[i].file || rel, s.targetToks[i].line, s.targetToks[i].col, s.targetToks[i].len || t.length); });
        });
      }
    }
    return dedupeLocs(out);
  },

  completions(ws, rel, line, col, linePrefix = '') {
    const m = ws.model(rel);
    const items = [];
    const prog = m.prog || m.parsed.fragment;
    if (/COPY\s+[A-Z0-9-]*$/i.test(linePrefix)) {
      return ws.copybookNames().map((n) => ({ label: n, kind: 'module', detail: 'copybook' }));
    }
    if (/CALL\s+['"][A-Z0-9-]*$/i.test(linePrefix)) {
      return [...ws.programNames()].map((n) => ({ label: n, kind: 'function', detail: 'program' }));
    }
    if (/(PERFORM|GO\s+TO|THRU|THROUGH)\s+[A-Z0-9-]*$/i.test(linePrefix) && m.prog) {
      return m.prog.paragraphs.filter((p) => !p.implicit).map((p) => ({ label: p.name, kind: 'function', detail: `paragraph · line ${p.line}` }));
    }
    const seen = new Set();
    for (const it of prog?.items || []) {
      if (it.filler || seen.has(it.name)) continue;
      seen.add(it.name);
      items.push({ label: it.name, kind: it.level === 88 ? 'enum' : it.elementary ? 'field' : 'struct', detail: it.level === 88 ? 'condition' : `${String(it.level).padStart(2, '0')} ${it.pic || 'group'}${it.usage && it.usage !== 'display' ? ` ${it.usageRaw || ''}` : ''}` });
    }
    for (const p of m.prog?.paragraphs || []) if (!p.implicit) items.push({ label: p.name, kind: 'function', detail: 'paragraph' });
    for (const v of VERBS) items.push({ label: v, kind: 'keyword', detail: VERB_DOCS[v] ? VERB_DOCS[v].split('.')[0] : 'verb' });
    for (const k of ['END-IF', 'END-EVALUATE', 'END-PERFORM', 'END-READ', 'END-COMPUTE', 'END-CALL', 'WHEN', 'WHEN OTHER', 'ELSE', 'UNTIL', 'VARYING', 'GIVING', 'ROUNDED', 'TO', 'FROM', 'BY', 'INTO', 'USING']) items.push({ label: k, kind: 'keyword', detail: 'keyword' });
    return items;
  },

  outline(ws, rel) {
    const m = ws.model(rel);
    if (m.prog) return m.parsed.programs.flatMap((p) => [{ kind: 'program', name: p.programId || '(unnamed)', line: p.line, file: rel, detail: p.using.length ? `USING ${p.using.map((u) => u.name).join(' ')}` : 'main', children: outlineOf(p).filter((n) => n.file === rel || n.kind === 'division') }]);
    const frag = m.parsed.fragment;
    if (!frag) return [];
    const node = (it) => ({ kind: it.level === 88 ? 'condition' : it.elementary ? 'field' : 'record', name: it.filler ? 'FILLER' : it.name, detail: it.level === 88 ? '88' : `${String(it.level).padStart(2, '0')} ${it.pic || ''}`.trim(), line: it.line, file: rel, children: it.children.map(node) });
    return frag.records.map(node);
  },

  layouts(ws, rel) {
    const m = ws.model(rel);
    const prog = m.prog || m.parsed.fragment;
    if (!prog) return [];
    return prog.records.filter((r) => r.level === 1).map((r) => ({ name: r.name, section: r.section, size: r.size, file: r.file, line: r.line, rows: layoutRows(r) }));
  },

  /** Structured facts used for prompts and offline explanations. */
  facts(ws, rel, range = null) {
    const m = ws.model(rel);
    const prog = m.prog;
    if (!prog) {
      const frag = m.parsed.fragment;
      return { kind: 'copybook', name: path.basename(rel), records: (frag?.records || []).map((r) => ({ name: r.name, size: r.size, fields: layoutRows(r).length - 1 })), includedBy: ws.dependentsOf(rel) };
    }
    const iface = analyzeInterface(prog);
    const paras = prog.paragraphs.filter((p) => !p.implicit && (!range || (p.line <= range.end && (p.endLine || p.line) >= range.start))).map((p) => paragraphSummary(prog, p));
    return {
      kind: m.kind, name: prog.programId, file: rel,
      interface: { params: iface.params, inputs: iface.inputs.map((f) => `${f.name} PIC ${f.pic}`), outputs: iface.outputs.map((f) => `${f.name} PIC ${f.pic}`) },
      copybooks: m.parsed.copybooks.filter((c) => !c.nested).map((c) => ({ name: c.name, file: c.resolved })),
      files: prog.selects.map((s) => ({ name: s.name, assign: s.assign, organization: s.organization })),
      calls: [...new Set(prog.calls.map((c) => (c.dynamic ? `(dynamic) ${c.target || ''}` : c.target)))],
      callers: ws.callersOf(prog.programId),
      paragraphs: paras,
      records: prog.records.filter((r) => r.level === 1).map((r) => ({ name: r.name, section: r.section, size: r.size })),
    };
  },

  // ----- tests -----------------------------------------------------------
  testTargets(ws, rel) {
    const m = ws.model(rel);
    if (!m.prog) return [];
    return m.parsed.programs.map((p) => {
      if (p.using.length) return { unit: p.programId, kind: 'subprogram', callable: true };
      return { unit: p.programId, kind: 'program', callable: true, mode: 'run', reason: 'Main program: the suite replays a full run with the workspace data files' };
    });
  },

  generateTests(ws, rel, unit, { maxCases = 32 } = {}) {
    const m = ws.model(rel);
    const prog = m.parsed.programs.find((p) => p.programId === unit) || m.prog;
    if (!prog) throw new Error('No program found in this file');
    const resolveProgram = (n) => ws.programModel(n);
    if (!prog.using.length) {
      const res = new CobolRuntime({ resolveProgram, readFile: (a) => ws.readData(a), maxSteps: 2_000_000, timeoutMs: 8000 }).runMain(prog);
      return {
        version: 1, language: 'cobol', target: { file: rel, unit: prog.programId }, mode: 'run', createdAt: new Date().toISOString(),
        inputs: [], outputs: [{ key: 'DISPLAY' }, { key: 'RETURN-CODE' }],
        cases: [{ id: 'C01', title: 'Full run with workspace data files', rationale: 'Golden master of the complete batch output', inputs: {}, expected: { status: res.status, displays: res.displays, returnCode: res.returnCode, outputs: res.outputs, error: res.error?.message || null } }],
        coverage: coverageOf(prog, res.coverage),
      };
    }
    const { suite, run } = generateSuite(prog, { resolveProgram, maxCases });
    const golden = captureExpected(suite, run);
    return { version: 1, language: 'cobol', target: { file: rel, unit: prog.programId }, mode: 'call', createdAt: new Date().toISOString(), inputs: golden.inputs, outputs: golden.outputs, cases: golden.cases, coverage: run.coverage };
  },

  runTests(ws, suite, { overrides = null } = {}) {
    const rel = suite.target.file;
    const resolveProgram = (n) => ws.programModel(n, overrides);
    const m = overrides?.has(rel) ? this.analyze(ws, rel, overrides.get(rel), (name) => ws.resolveCopybook(name, overrides)) : ws.model(rel);
    const prog = m.parsed.programs.find((p) => p.programId === suite.target.unit) || m.prog;
    if (!prog) return { error: `Program ${suite.target.unit} no longer exists in ${rel}` };
    if (suite.mode === 'run') {
      const res = new CobolRuntime({ resolveProgram, readFile: (a) => ws.readData(a), maxSteps: 2_000_000, timeoutMs: 8000 }).runMain(prog);
      const exp = suite.cases[0].expected;
      const diffs = [];
      if (exp.status !== res.status) diffs.push({ field: '(status)', expected: exp.error || exp.status, actual: res.error?.message || res.status });
      if (exp.returnCode !== res.returnCode) diffs.push({ field: 'RETURN-CODE', expected: String(exp.returnCode), actual: String(res.returnCode) });
      const n = Math.max(exp.displays.length, res.displays.length);
      for (let i = 0; i < n && diffs.length < 30; i++) if ((exp.displays[i] ?? '') !== (res.displays[i] ?? '')) diffs.push({ field: `DISPLAY line ${i + 1}`, expected: exp.displays[i] ?? '(none)', actual: res.displays[i] ?? '(none)' });
      return { passed: diffs.length ? 0 : 1, failed: diffs.length ? 1 : 0, total: 1, cases: [{ id: 'C01', title: suite.cases[0].title, ok: !diffs.length, diffs, actual: { displays: res.displays } }], coverage: coverageOf(prog, res.coverage) };
    }
    const run = runCases(prog, suite, { resolveProgram });
    return compareToExpected(suite, run);
  },

  /** Run extra cases (for example scenarios proposed by the assistant) and capture their outputs. */
  runCustomCases(ws, suite, cases) {
    if (suite.mode !== 'call') return [];
    const m = ws.model(suite.target.file);
    const prog = m.parsed.programs.find((p) => p.programId === suite.target.unit) || m.prog;
    if (!prog) return [];
    const run = runCases(prog, { ...suite, cases }, { resolveProgram: (n) => ws.programModel(n) });
    return captureExpected({ ...suite, cases }, run).cases;
  },

  renderDriver(ws, suite) {
    if (suite.mode !== 'call') return null;
    const m = ws.model(suite.target.file);
    const prog = m.parsed.programs.find((p) => p.programId === suite.target.unit) || m.prog;
    const text = renderCobolDriver(prog, suite, { sourceText: m.text });
    return { name: `T${suite.target.unit}`.slice(0, 8) + '.cbl', text };
  },

  equivalence(ws, rel, candidateText) {
    const overrides = new Map([[rel, candidateText]]);
    const orig = ws.model(rel);
    const resolveOrig = (n) => ws.programModel(n);
    const resolveCand = (n) => ws.programModel(n, overrides);
    if (!orig.prog) {
      // copybook: re-check every program that includes it
      const results = [];
      for (const dep of ws.dependentsOf(rel)) {
        const om = ws.model(dep);
        if (!om.prog) continue;
        const cm = this.analyze(ws, dep, null, (name) => ws.resolveCopybook(name, overrides));
        if (!cm.prog || cm.parsed.diagnostics.some((d) => d.severity === 'error')) { results.push({ program: om.prog.programId, file: dep, equivalent: false, error: 'Program no longer compiles with the changed copybook' }); continue; }
        const r = om.prog.using.length ? checkEquivalence(om.prog, cm.prog, { resolveProgram: resolveOrig }) : checkMainEquivalence(om.prog, cm.prog, { resolveProgram: resolveCand, readFile: (a) => ws.readData(a) });
        results.push({ program: om.prog.programId, file: dep, ...r });
      }
      return { scope: 'copybook', equivalent: results.every((r) => r.equivalent), programs: results, total: results.reduce((a, r) => a + (r.total || 0), 0), mismatches: results.flatMap((r) => (r.mismatches || []).map((mm) => ({ ...mm, program: r.program }))) };
    }
    const cand = this.analyze(ws, rel, candidateText, (name) => ws.resolveCopybook(name, overrides));
    if (!cand.prog) return { scope: 'program', equivalent: false, error: 'The changed file no longer contains a program' };
    if (cand.parsed.diagnostics.some((d) => d.severity === 'error')) return { scope: 'program', equivalent: false, error: 'The changed program has syntax errors' };
    const r = orig.prog.using.length
      ? checkEquivalence(orig.prog, cand.prog, { resolveProgram: resolveCand })
      : checkMainEquivalence(orig.prog, cand.prog, { resolveProgram: resolveCand, readFile: (a) => ws.readData(a) });
    return { scope: 'program', program: orig.prog.programId, ...r };
  },

  async runProgram(ws, rel) {
    const m = ws.model(rel);
    if (!m.prog) return { error: 'Copybooks cannot be run' };
    if (m.prog.using.length) return { error: `${m.prog.programId} is a subprogram (PROCEDURE DIVISION USING). Generate tests to exercise it, or run a main program that calls it.` };
    const t0 = Date.now();
    const res = new CobolRuntime({ resolveProgram: (n) => ws.programModel(n), readFile: (a) => ws.readData(a), maxSteps: 5_000_000, timeoutMs: 10000 }).runMain(m.prog);
    return { status: res.status, error: res.error, stdout: res.displays.join('\n'), files: res.outputs, returnCode: res.returnCode, steps: res.steps, ms: Date.now() - t0, warnings: res.warnings, coverage: coverageOf(m.prog, res.coverage), engine: 'LegacyPilot COBOL runtime' };
  },

  /** Deterministic clean-up of model edits: tabs, sequence area, column 72. */
  normalizeEdit(text, rel, original) {
    const notes = [];
    const fixed = (original ? parseCobol(original, { file: rel }).format : null) === FIXED || /^\s{7}\S/m.test(text);
    if (!fixed) return { text, notes };
    const lines = text.split(/\r?\n/).map((l, i) => {
      let x = l.replace(/\t/g, '    ').replace(/\s+$/, '');
      if (x && /^\S/.test(x) && !/^[0-9]{6}/.test(x) && !/^\*/.test(x)) { x = `       ${x}`; notes.push(`Line ${i + 1}: moved code out of the sequence area`); }
      if (x.length > 72 && x[6] !== '*' && x.slice(72).trim()) notes.push(`Line ${i + 1}: extends past column 72`);
      return x;
    });
    return { text: lines.join('\n') + (text.endsWith('\n') ? '\n' : ''), notes };
  },
};

function coverageOf(prog, coverage) {
  const exec = new Set();
  for (const pg of prog.paragraphs) walkStatements(pg.sentences.flat(), (s) => { if (!s.file || s.file === prog.file) exec.add(s.line); });
  const hit = new Set((coverage?.[prog.file] || []).filter((l) => exec.has(l)));
  return { file: prog.file, executable: exec.size, covered: hit.size, percent: exec.size ? Math.round((hit.size / exec.size) * 1000) / 10 : 100, lines: [...hit].sort((a, b) => a - b), missed: [...exec].filter((l) => !hit.has(l)).sort((a, b) => a - b) };
}

function dedupeLocs(locs) {
  const seen = new Set();
  return locs.filter((l) => { const k = `${l.file}:${l.line}:${l.col}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export { exprText };
