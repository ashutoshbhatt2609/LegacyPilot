// Read-only codebase tools for the assistant. Every path is validated
// against the workspace; nothing here writes files.
import { languageFor } from '../languages/index.js';
import { safeRel } from '../workspace.js';
import { numbered, projectMap, diagnosticsSummary } from './context.js';

const str = (v) => typeof v === 'string' && v.length > 0;

function locateSymbol(ws, name) {
  const want = String(name).toUpperCase();
  const hits = ws.symbols().filter((s) => s.name.toUpperCase() === want);
  // COBOL data items inside programs (fields of copybooks included)
  for (const rel of ws.filesOf('cobol')) {
    try {
      const m = ws.model(rel);
      const prog = m.prog || m.parsed.fragment;
      for (const it of prog?.byName?.get(want) || []) if (it.file === rel || !m.prog) hits.push({ name: it.name, kind: it.level === 88 ? 'condition' : it.elementary ? 'field' : 'record', file: it.file, line: it.line, col: it.col, language: 'cobol' });
    } catch { /* skip */ }
  }
  for (const { rel, unit } of ws.fortranUnits()) {
    const s = unit.symbols.get(want);
    if (s && !s.name.startsWith('%')) hits.push({ name: s.name, kind: `variable in ${unit.name}`, file: rel, line: s.line, col: s.col, language: 'fortran' });
  }
  const seen = new Set();
  return hits.filter((h) => { const k = `${h.file}:${h.line}:${h.name}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export function readOnlyTools(ws, { allowRun = true } = {}) {
  const tools = [
    {
      name: 'list_files',
      description: 'List every file in the project with language, kind and size, plus the call graph and copybook usage.',
      input_schema: { type: 'object', properties: {} },
      validate: () => null,
      run: async () => projectMap(ws),
    },
    {
      name: 'read_file',
      description: 'Read a project file with line numbers. Use start_line/end_line for large files (max 800 lines per call).',
      input_schema: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] },
      validate: (i) => (str(i?.path) ? null : 'path is required'),
      run: async (i) => {
        const rel = safeRel(i.path);
        if (!ws.has(rel)) return { isError: true, content: `No such file: ${rel}. Use list_files.` };
        const text = ws.read(rel);
        const total = text.split('\n').length;
        const s = Math.max(1, Number(i.start_line) || 1);
        const e = Math.min(total, Number(i.end_line) || s + 799, s + 799);
        return `${rel} (lines ${s}-${e} of ${total})\n${numbered(text, s, e)}`;
      },
    },
    {
      name: 'search_code',
      description: 'Search all project files for text (case-insensitive) or a regular expression. Returns path:line matches.',
      input_schema: { type: 'object', properties: { query: { type: 'string' }, regex: { type: 'boolean' } }, required: ['query'] },
      validate: (i) => (str(i?.query) ? null : 'query is required'),
      run: async (i) => {
        const hits = ws.search(i.query, { regex: !!i.regex, maxResults: 120 });
        return hits.length ? hits.map((h) => `${h.file}:${h.line}: ${h.text.trim()}`).join('\n') : 'No matches.';
      },
    },
    {
      name: 'find_symbol',
      description: 'Find where a COBOL program, paragraph, data item, copybook, or FORTRAN unit/variable is defined.',
      input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      validate: (i) => (str(i?.name) ? null : 'name is required'),
      run: async (i) => {
        const hits = locateSymbol(ws, i.name);
        return hits.length ? hits.map((h) => `${h.kind} ${h.name} at ${h.file}:${h.line}${h.container ? ` (in ${h.container})` : ''}`).join('\n') : `No definition of ${i.name} found.`;
      },
    },
    {
      name: 'find_references',
      description: 'List every use of a data item, paragraph or procedure across the project (including programs that include the same copybook).',
      input_schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string', description: 'Optional file to disambiguate' } }, required: ['name'] },
      validate: (i) => (str(i?.name) ? null : 'name is required'),
      run: async (i) => {
        let defs = locateSymbol(ws, i.name);
        if (i.path) { const rel = safeRel(i.path); const narrowed = defs.filter((d) => d.file === rel); if (narrowed.length) defs = narrowed; }
        if (!defs.length) return `No definition of ${i.name} found.`;
        const out = new Set();
        for (const d of defs.slice(0, 3)) {
          const lang = languageFor(d.file);
          const col = d.col || (ws.read(d.file).split('\n')[d.line - 1] || '').toUpperCase().indexOf(String(i.name).toUpperCase()) + 1;
          for (const r of lang.references(ws, d.file, d.line, col || 1)) out.add(`${r.file}:${r.line}`);
        }
        return out.size ? `${out.size} location(s):\n${[...out].join('\n')}` : 'No references found.';
      },
    },
    {
      name: 'describe_data',
      description: 'Describe a COBOL data item: PICTURE, usage, byte size, offset, conditions, and the full byte layout of its record.',
      input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      validate: (i) => (str(i?.name) ? null : 'name is required'),
      run: async (i) => {
        const defs = locateSymbol(ws, i.name).filter((d) => d.language === 'cobol');
        if (!defs.length) return `No COBOL data item named ${i.name}.`;
        const d = defs[0];
        const lang = languageFor(d.file);
        const hover = lang.hover(ws, d.file, d.line, d.col || 1) || '';
        const layouts = lang.layouts(ws, d.file).filter((l) => l.rows.some((r) => r.name === String(i.name).toUpperCase()));
        const table = layouts.slice(0, 1).map((l) => [`Record ${l.name} (${l.size} bytes):`, 'level name | pic | usage | start | length', ...l.rows.map((r) => `${String(r.level).padStart(2, '0')} ${'  '.repeat(r.depth)}${r.name} | ${r.pic} | ${r.usage} | ${r.start} | ${r.length}${r.value ? ` | ${r.value}` : ''}`)].join('\n'));
        return `${hover}\n\n${table.join('\n')}`;
      },
    },
    {
      name: 'program_info',
      description: 'Structured analysis of a file: program interface (inputs/outputs), paragraphs or units with what they read, write, perform and call, copybooks, files, callers.',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      validate: (i) => (str(i?.path) ? null : 'path is required'),
      run: async (i) => {
        const rel = safeRel(i.path);
        const lang = languageFor(rel);
        if (!lang || !ws.has(rel)) return { isError: true, content: `${rel} is not a source file of a supported language in this project.` };
        return JSON.stringify(lang.facts(ws, rel), null, 1).slice(0, 30_000);
      },
    },
    {
      name: 'get_diagnostics',
      description: 'Static analysis and compiler diagnostics for a file.',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      validate: (i) => (str(i?.path) ? null : 'path is required'),
      run: async (i) => {
        const rel = safeRel(i.path);
        const lang = languageFor(rel);
        if (!lang || !ws.has(rel)) return { isError: true, content: `${rel} is not a source file of a supported language in this project.` };
        const d = await lang.diagnostics(ws, rel);
        const hints = d.filter((x) => x.severity === 'hint' || x.severity === 'info');
        return `${diagnosticsSummary(d)}${hints.length ? `\nHints:\n${hints.slice(0, 20).map((h) => `${h.line}: ${h.code} ${h.message}`).join('\n')}` : ''}`;
      },
    },
  ];
  if (allowRun) {
    tools.push({
      name: 'run_tests',
      description: 'Generate boundary-value regression cases for a COBOL subprogram or FORTRAN procedure, run them, and return inputs, outputs and statement coverage. Read-only: nothing is saved.',
      input_schema: { type: 'object', properties: { path: { type: 'string' }, unit: { type: 'string' } }, required: ['path'] },
      validate: (i) => (str(i?.path) ? null : 'path is required'),
      run: async (i) => {
        const rel = safeRel(i.path);
        const lang = languageFor(rel);
        if (!lang || !ws.has(rel)) return { isError: true, content: `${rel} is not a source file in this project.` };
        const targets = lang.testTargets(ws, rel).filter((t) => t.callable);
        const t = targets.find((x) => x.unit === String(i.unit || '').toUpperCase()) || targets[0];
        if (!t) return { isError: true, content: 'No testable unit in this file.' };
        const suite = await lang.generateTests(ws, rel, t.unit, { maxCases: 24 });
        const rows = suite.cases.map((c) => `${c.id} ${c.title}\n   in: ${JSON.stringify(c.changes || c.inputs)}\n   out: ${JSON.stringify(c.expected?.outputs || (c.expected?.displays ? c.expected.displays.slice(0, 20) : c.expected?.stdout?.slice(0, 1500)))}`);
        return `${suite.target.unit} (${suite.mode}) ${suite.cases.length} case(s)${suite.coverage ? `, statement coverage ${suite.coverage.percent}%` : ''}\nBaseline inputs: ${JSON.stringify(suite.cases[0]?.inputs || {})}\n${rows.join('\n')}`.slice(0, 40_000);
      },
    });
    tools.push({
      name: 'run_program',
      description: 'Run a main program (COBOL on the built-in runtime with the project data files, FORTRAN with gfortran) and return its output.',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      validate: (i) => (str(i?.path) ? null : 'path is required'),
      run: async (i) => {
        const rel = safeRel(i.path);
        const lang = languageFor(rel);
        if (!lang || !ws.has(rel)) return { isError: true, content: `${rel} is not a source file in this project.` };
        const r = await lang.runProgram(ws, rel);
        if (r.error && !r.stdout) return { isError: true, content: typeof r.error === 'string' ? r.error : r.error.message };
        return `status ${r.status}${r.error ? ` (${r.error.message})` : ''}, return code ${r.returnCode ?? 0}\n${(r.stdout || '').slice(0, 20_000)}`;
      },
    });
  }
  return tools;
}
