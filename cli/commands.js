// Commands of the legacypilot CLI. Each returns the process exit code:
// 0 success, 1 problems found (errors, failing cases, rejected checks), 2 usage errors.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { languageFor, listLanguages } from '../server/languages/index.js';
import { gfortran } from '../server/languages/fortran/testgen.js';
import { Assistant, COMMANDS } from '../server/ai/assistant.js';
import { validateCandidate, needsCorrection } from '../server/ai/edits.js';
import { saveSuite, loadSuite, listSuites, deleteSuite } from '../server/suites.js';
import { modelName, validationChecks, aiName, aiLabel } from '../web/js/checks.js';

const setupHint = (ctx) => (ctx.config.ai.provider === 'gemini' ? 'set GEMINI_API_KEY' : 'run `ant auth login` or set ANTHROPIC_API_KEY');
import { c, mark, table, pad, renderMarkdown, markdownStream, createStatus } from './term.js';
import { unified, lineDiff, diffStats } from './diff.js';
import { CliError, resolveFile, parseLines } from './local.js';

const ME = ['local', 'local']; // user id and project id expected by the shared suite helpers
const plural = (n, word, many = /(s|x|ch|sh)$/.test(word) ? `${word}es` : `${word}s`) => `${n} ${n === 1 ? word : many}`;
const INTENT = { refactor: 'refactor', behavior_change: 'behaviour change', fix: 'fix', new_code: 'new code' };
const LANG_NAME = { cobol: 'COBOL', fortran: 'FORTRAN', data: 'data' };

/**
 * Output channels. Answers and results go to stdout; progress, steps and
 * notices go to stderr so that piped output stays clean. Markdown answers are
 * rendered on a terminal (or with FORCE_COLOR) and printed as Markdown otherwise.
 */
export function createUi(opts = {}, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const status = createStatus(stderr);
  const out = (s = '') => { status.hide(); stdout.write(`${s}\n`); };
  const err = (s = '') => { status.hide(); stderr.write(`${s}\n`); };
  return {
    status, out, err, stdout,
    write: (s) => { status.hide(); stdout.write(s); },
    rich: !opts.markdown && (!!stdout.isTTY || (!!process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0')),
    json: (v) => out(JSON.stringify(v, null, 2)),
    step: (ok, label) => err(`${ok ? mark.ok() : mark.bad()} ${c.dim(label)}`),
  };
}

/** Paths are printed relative to the working directory so terminals can open them. */
function shown(ctx, rel) {
  const p = path.relative(process.cwd(), path.join(ctx.root, rel)).split(path.sep).join('/');
  return p.startsWith('../../') ? rel : p || rel;
}

function printChecks(ui, v, intent) {
  const icon = { ok: mark.ok, bad: mark.bad, warn: mark.warn, info: mark.info };
  const b = v?.behaviour;
  for (const [level, , text] of validationChecks(v, intent)) {
    ui.out(`  ${icon[level]()} ${text}`);
    // the cases whose results change follow the behaviour line
    if (!text.startsWith('Results change') || !b?.mismatches?.length) continue;
    for (const m of b.mismatches.slice(0, 8)) {
      ui.out(`      ${c.bold(`${m.program ? `${m.program} ` : ''}${m.id}`)} ${c.dim(m.title || '')}`);
      const show = (x) => String(x ?? '').replace(/\s+$/, '') || '(blank)';
      for (const d of (m.diffs || []).slice(0, 4)) ui.out(`        ${d.field}: ${c.red(show(d.expected))} ${c.dim('→')} ${c.green(show(d.actual))}`);
    }
    if (b.mismatches.length > 8) ui.out(c.dim(`      …and ${b.mismatches.length - 8} more`));
  }
}

function printDiff(ui, file, before, after) {
  ui.out(unified(file, before, after, { paint: { head: c.bold, hunk: c.cyan, del: c.red, add: c.green, ctx: (s) => s } }));
}

// ----- project overview -------------------------------------------------------------------------

export async function info(ctx, opts, ui) {
  const s = ctx.ws.stats();
  const suites = await listSuites(ctx.state, ...ME);
  const gf = ctx.allowNative ? await gfortran() : null;
  const ai = ctx.provider.status();
  if (opts.json) {
    ui.json({ name: ctx.project.name, root: ctx.root, ...s, suites: suites.length, gfortran: gf?.version || null, nativeExec: ctx.allowNative, ai: { ...ai, enabled: ctx.config.ai.enabled } });
    return 0;
  }
  const langs = Object.entries(s.byLanguage).map(([id, v]) => `${LANG_NAME[id] || id} ${v.files}`).join(', ');
  const aiRow = ai.connected
    ? `${aiLabel(ai)}${ai.fallbacks ? ' (server-side fallbacks on)' : ''}${ai.provider === 'gemini' ? c.dim(' (free-tier requests may be used by Google to improve its products)') : ''}`
    : ctx.config.ai.enabled === false ? c.yellow('turned off (LP_AI=off)') : c.yellow(`${aiName(ai)} not connected: ${setupHint(ctx)}`);
  const rows = [
    ['Project', `${c.bold(ctx.project.name)}  ${c.dim(ctx.root)}`],
    ['Files', s.files ? `${s.files} (${s.lines.toLocaleString('en-US')} lines): ${langs}` : c.yellow('no source files of a supported language found')],
    ['COBOL', `${plural(s.programs, 'program')}, ${plural(s.copybooks, 'copybook')}`],
    ['FORTRAN', plural(s.fortranUnits, 'unit')],
    ['Suites', suites.length ? `${plural(suites.length, 'suite')} in .legacypilot/` : `none yet ${c.dim('(legacypilot test gen --all)')}`],
    ['gfortran', gf ? gf.version : ctx.allowNative ? c.yellow('not found: FORTRAN compile checks and runs are skipped') : 'native execution turned off'],
    ['AI', aiRow],
  ];
  for (const [k, v] of rows) ui.out(`${c.dim(pad(k, 10))}${v}`);
  return 0;
}

export function languages(_ctx, opts, ui) {
  const list = listLanguages().map((l) => ({ id: l.id, name: l.name, extensions: [...new Set([...l.extensions, ...l.variants.flatMap((v) => v.extensions)])], builtIn: l.builtIn }));
  if (opts.json) { ui.json(list); return 0; }
  ui.out(table(['Language', 'Id', 'Extensions', 'Source'], list.map((l) => [l.name, l.id, l.extensions.join(' '), l.builtIn ? 'built in' : 'plugin'])).join('\n'));
  ui.out(c.dim(`\n  ${list.some((l) => !l.builtIn) ? 'Plugins come from LP_PLUGINS' : 'Add languages as plugins with LP_PLUGINS'}: see docs/EXTENDING.md`));
  return 0;
}

// ----- static analysis --------------------------------------------------------------------------

const ghEscape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghProp = (s) => ghEscape(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

export async function check(ctx, args, opts, ui) {
  const files = args.length ? [...new Set(args.map((a) => resolveFile(ctx, a)))] : ctx.sources().map((f) => f.path);
  const seen = new Set();
  const diags = [];
  for (const rel of files) {
    const lang = languageFor(rel);
    if (!lang) continue;
    ui.status.set(`Checking ${rel}`);
    let list;
    try { list = await lang.diagnostics(ctx.ws, rel); } catch (e) { list = [{ severity: 'error', code: 'ANALYSIS', message: `Analysis failed: ${e.message}`, line: 1, col: 1 }]; }
    for (const d of list) {
      const x = { file: d.file || rel, line: d.line || 1, col: d.col || 1, severity: d.severity, code: d.code, message: d.message, source: d.source || 'legacypilot' };
      const k = `${x.file}:${x.line}:${x.col}:${x.code}:${x.message}`;
      if (!seen.has(k)) { seen.add(k); diags.push(x); }
    }
  }
  ui.status.clear();
  diags.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
  const errors = diags.filter((d) => d.severity === 'error').length;
  const warnings = diags.filter((d) => d.severity === 'warning').length;
  const notes = diags.length - errors - warnings;
  const failed = errors > 0 || (!!opts.strict && warnings > 0);
  const format = opts.json ? 'json' : opts.format || 'text';
  if (format === 'json') ui.json({ files: files.length, errors, warnings, notes, diagnostics: diags });
  else if (format === 'github') {
    for (const d of diags) {
      const kind = d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'notice';
      ui.out(`::${kind} file=${ghProp(shown(ctx, d.file))},line=${d.line},col=${d.col},title=${ghProp(d.code)}::${ghEscape(d.message)}`);
    }
  } else if (format === 'text') {
    let last = null;
    for (const d of diags) {
      if (d.file !== last) { if (last) ui.out(); ui.out(c.underline(shown(ctx, d.file))); last = d.file; }
      const sev = d.severity === 'error' ? c.red('error  ') : d.severity === 'warning' ? c.yellow('warning') : c.blue(pad(d.severity, 7));
      ui.out(`  ${c.dim(pad(`${d.line}:${d.col}`, 7))} ${sev}  ${d.message}  ${c.dim(d.code)}`);
    }
    if (diags.length) ui.out();
    const sum = `${plural(errors, 'error')}, ${plural(warnings, 'warning')}${notes ? `, ${plural(notes, 'note')}` : ''} in ${plural(files.length, 'file')}`;
    ui.out(diags.length ? `${failed ? mark.bad() : mark.warn()} ${sum}` : `${mark.ok()} No problems in ${plural(files.length, 'file')}`);
  } else throw new CliError(`Unknown --format "${format}". Use text, json or github.`, 2);
  return failed ? 1 : 0;
}

const EDGE_VERB = { calls: 'calls', includes: 'copies', 'reads/writes': 'reads/writes', uses: 'uses', contains: 'contains' };
const KIND_ORDER = { program: 0, subprogram: 1, subroutine: 1, function: 1, module: 2, copybook: 3, dataset: 4, external: 5 };

export function graph(ctx, opts, ui) {
  const g = ctx.ws.graph();
  const format = opts.json ? 'json' : opts.format || 'text';
  if (format === 'json') { ui.json(g); return 0; }
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const nodes = [...g.nodes].sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.label.localeCompare(b.label));
  if (format === 'dot') {
    const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const style = { includes: 'dashed', 'reads/writes': 'dotted', uses: 'dashed', contains: 'bold' };
    ui.out('digraph legacypilot {');
    ui.out('  rankdir=LR;');
    ui.out('  node [shape=box, fontname="Helvetica", fontsize=10];');
    for (const n of nodes) ui.out(`  ${q(n.id)} [label=${q(`${n.label}\n${n.kind}`)}${n.kind === 'external' ? ', style=dashed' : n.kind === 'dataset' ? ', shape=cylinder' : ''}];`);
    for (const e of g.edges) ui.out(`  ${q(e.from)} -> ${q(e.to)} [label=${q(EDGE_VERB[e.kind] || e.kind)}${style[e.kind] ? `, style=${style[e.kind]}` : ''}];`);
    ui.out('}');
    return 0;
  }
  if (format === 'mermaid') {
    const ids = new Map(nodes.map((n, k) => [n.id, `n${k}`]));
    const label = (s) => String(s).replace(/"/g, '#quot;');
    ui.out('flowchart LR');
    for (const n of nodes) ui.out(`  ${ids.get(n.id)}${n.kind === 'dataset' ? `[("${label(n.label)}")]` : `["${label(n.label)}<br/><small>${n.kind}</small>"]`}`);
    for (const e of g.edges) if (ids.has(e.from) && ids.has(e.to)) ui.out(`  ${ids.get(e.from)} ${e.kind === 'calls' || e.kind === 'contains' ? '-->' : '-.->'}|${EDGE_VERB[e.kind] || e.kind}| ${ids.get(e.to)}`);
    return 0;
  }
  if (format !== 'text') throw new CliError(`Unknown --format "${format}". Use text, json, dot or mermaid.`, 2);
  if (!nodes.length) { ui.out('No programs or units found.'); return 0; }
  const out = new Map();
  for (const e of g.edges) {
    if (!out.has(e.from)) out.set(e.from, new Map());
    const m = out.get(e.from);
    if (!m.has(e.kind)) m.set(e.kind, []);
    m.get(e.kind).push(e.to);
  }
  const hasIn = new Set(g.edges.map((e) => e.to));
  for (const n of nodes) {
    const edges = out.get(n.id);
    if (!edges && hasIn.has(n.id)) continue;
    ui.out(`${c.bold(n.label)}  ${c.dim(n.kind)}${n.file ? `  ${c.dim(shown(ctx, n.file))}` : ''}`);
    for (const [kind, targets] of edges || []) {
      const names = targets.map((t) => byId.get(t)).filter(Boolean).map((t) => (t.kind === 'external' ? `${t.label} ${c.yellow('(not in project)')}` : t.label));
      ui.out(`  ${c.dim(pad(EDGE_VERB[kind] || kind, 13))}${names.join(', ')}`);
    }
  }
  return 0;
}

export function find(ctx, args, opts, ui) {
  const query = args.join(' ');
  if (!query) throw new CliError('Give the text to search for, for example: legacypilot find ACCT-BALANCE', 2);
  let hits;
  try { hits = ctx.ws.search(query, { regex: !!opts.regex, caseSensitive: !!opts['case-sensitive'], maxResults: 1000 }); } catch (e) { throw new CliError(e.message, 2); }
  if (opts.json) { ui.json(hits); return hits.length ? 0 : 1; }
  for (const h of hits) {
    const s = h.col - 1;
    const e = h.endCol - 1;
    const text = `${h.text.slice(0, s)}${c.bold(c.red(h.text.slice(s, e)))}${h.text.slice(e)}`.trim();
    ui.out(`${c.cyan(shown(ctx, h.file))}${c.dim(`:${h.line}:${h.col}`)}  ${text}`);
  }
  ui.err(c.dim(hits.length ? `${plural(hits.length, 'match')}${hits.length === 1000 ? ' (showing the first 1000)' : ''}` : `No matches for "${query}"`));
  return hits.length ? 0 : 1;
}

// ----- running programs -------------------------------------------------------------------------

export async function run(ctx, args, opts, ui) {
  const rel = resolveFile(ctx, args[0]);
  const lang = languageFor(rel);
  if (!lang) throw new CliError(`${rel} is not a source file of a supported language`, 2);
  ui.status.set(`Running ${rel}`);
  const r = await lang.runProgram(ctx.ws, rel);
  ui.status.clear();
  const error = r.error ? (typeof r.error === 'string' ? r.error : r.error.message) : null;
  if (opts.json) ui.json({ file: rel, ...r, error });
  else {
    if (r.stdout) ui.write(r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`);
    if (r.stderr) ui.err(r.stderr.trimEnd());
    for (const d of r.diagnostics || []) ui.err(`  ${d.file || rel}:${d.line}:${d.col} ${d.message}`);
    if (error) ui.err(`${mark.bad()} ${error}`);
    for (const [name, content] of Object.entries(r.files || {})) ui.err(c.dim(`Output file ${name}: ${plural(content ? content.split('\n').length : 0, 'record')} (in memory; --json includes the contents)`));
    const bits = [r.status && `status ${r.status}`, Number.isInteger(r.returnCode) && `return code ${r.returnCode}`, Number.isFinite(r.ms) && `${r.ms} ms`, r.coverage && `statement coverage ${r.coverage.percent}%`, r.engine].filter(Boolean);
    if (bits.length) ui.err(c.dim(bits.join(' · ')));
  }
  if (r.status === 'ok') return Number.isInteger(r.returnCode) ? Math.min(Math.abs(r.returnCode), 255) : 0;
  return 1;
}

// ----- assistant turns --------------------------------------------------------------------------

function usageLine(meta, ms) {
  const u = meta.usage || {};
  const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
  const parts = [modelName(meta.model)];
  if (meta.fallbackUsed) parts.push(`answered by fallback ${modelName(meta.fallbackUsed)}`);
  parts.push(`${k((u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0))} in${u.cacheRead ? ` (${k(u.cacheRead)} cached)` : ''} / ${k(u.output)} out`, `${(ms / 1000).toFixed(1)} s`);
  return parts.join(' · ');
}

/** One assistant turn: streams the answer, shows tool steps, then reviews proposed changes. */
export async function turn(ctx, content, context, opts, ui, { history = [], signal, ask = null } = {}) {
  const t0 = Date.now();
  let streamed = false;
  const md = ui.rich ? markdownStream(ui.write) : null;
  const created = new Set();
  let res;
  try {
    res = await ctx.assistant.respond({
      ws: ctx.ws, user: ctx.user, project: ctx.project, chat: null, content, context, history, signal,
      onEvent: (ev) => {
        if (ev.type === 'text') {
          streamed = true;
          if (opts.json) return;
          if (md) md.push(ev.delta); else ui.write(ev.delta);
        } else if (ev.type === 'thinking') ui.status.set('Thinking');
        else if (ev.type === 'notice') ui.err(`${mark.warn()} ${ev.message}`);
        else if (ev.type === 'tool') {
          if (ev.status === 'running') ui.status.set(ev.label);
          else ui.step(ev.status !== 'error', ev.label);
        } else if (ev.type === 'proposal') created.add(ev.proposal.id);
      },
    });
  } catch (e) {
    md?.end();
    ui.status.clear();
    if (signal?.aborted || e.code === 'aborted') { ui.err(c.dim('Stopped.')); return { text: '', meta: { stopped: true }, code: 130 }; }
    throw new CliError(e.message);
  }
  if (md) md.end(); else if (streamed && !opts.json) ui.write('\n');
  ui.status.clear();
  if (opts.json) {
    const proposals = [...created].map((id) => ctx.db.proposals.get(id)).filter(Boolean);
    ui.json({ text: res.text, meta: res.meta, proposals: proposals.map((p) => ({ ...p, diff: unified(p.file, p.original, p.proposed) })) });
    return { ...res, code: 0 };
  }
  if (res.meta?.model) ui.err(c.dim(usageLine(res.meta, Date.now() - t0)));
  let code = 0;
  for (const id of created) {
    const p = ctx.db.proposals.get(id);
    if (p?.status !== 'pending') continue;
    const applied = await reviewProposal(ctx, p, opts, ui, ask);
    if (!applied) code = 1;
  }
  return { ...res, code };
}

async function reviewProposal(ctx, p, opts, ui, ask) {
  ui.out();
  ui.out(`${c.bold('Proposed change')}  ${c.cyan(shown(ctx, p.file))}  ${c.dim(INTENT[p.intent] || p.intent)}`);
  ui.out(renderMarkdown(p.summary));
  printChecks(ui, p.validation, p.intent);
  ui.out();
  printDiff(ui, p.file, p.original, p.proposed);
  ui.out();
  const failed = needsCorrection(p.validation, p.intent);
  let apply = false;
  if (opts.yes) {
    apply = !failed || !!opts.force;
    if (!apply) ui.err(`${mark.bad()} Not applied: the change did not pass validation (add --force to apply it anyway).`);
  } else if (ask) {
    const q = `${failed ? `${c.yellow('This change did not pass validation.')} ` : ''}Apply it to ${p.file}? [y/N] `;
    apply = /^y(es)?$/i.test(String(await ask(q)).trim());
  } else ui.err('Not applied: no terminal to ask on. Add --yes to apply changes that pass validation.');
  if (!apply) { ctx.db.updateProposal(p.id, { status: 'rejected' }); ui.out(c.dim(`Rejected. ${p.file} is unchanged.`)); return false; }
  const abs = path.join(ctx.root, p.file);
  if (fs.existsSync(abs) && fs.readFileSync(abs, 'latin1').replace(/\r\n/g, '\n') !== p.original) {
    ui.err(`${mark.bad()} ${p.file} changed on disk after the proposal was made; nothing was written.`);
    return false;
  }
  await ctx.ws.write(p.file, p.proposed);
  ctx.db.updateProposal(p.id, { status: 'accepted' });
  const { added, removed } = diffStats(lineDiff(p.original, p.proposed));
  ui.out(`${mark.ok()} Applied to ${shown(ctx, p.file)} ${c.dim(`(+${added} -${removed})`)}`);
  return true;
}

function sigintAbort(ui) {
  const ac = new AbortController();
  const handler = () => {
    if (ac.signal.aborted) process.exit(130);
    ac.abort();
    ui.status.set('Stopping (press Ctrl+C again to quit)');
  };
  process.on('SIGINT', handler);
  return { signal: ac.signal, done: () => process.off('SIGINT', handler) };
}

function terminalAsk() {
  if (!process.stdin.isTTY) return null;
  return (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(q, (a) => { rl.close(); resolve(a); });
    rl.on('SIGINT', () => { rl.close(); resolve('n'); });
  });
}

async function oneTurn(ctx, content, context, opts, ui, { needsAI = false } = {}) {
  if (needsAI && !ctx.assistant.online) throw new CliError(`This command needs ${ctx.assistant.ai}. ${setupHint(ctx).replace(/^./, (x) => x.toUpperCase())} and try again; check the status with \`legacypilot info\`.`);
  const s = sigintAbort(ui);
  try {
    const r = await turn(ctx, content, context, opts, ui, { signal: s.signal, ask: terminalAsk() });
    return r.code;
  } finally { s.done(); }
}

export async function explain(ctx, args, opts, ui) {
  const file = resolveFile(ctx, args[0]);
  const selection = parseLines(opts.lines);
  const focus = args.slice(1).join(' ');
  return oneTurn(ctx, `/explain${focus ? ` ${focus}` : ''}`, { file, selection }, opts, ui);
}

export async function ask(ctx, args, opts, ui) {
  const question = args.join(' ').trim();
  if (!question) throw new CliError('Ask a question, for example: legacypilot ask "Where is the overdraft fee computed?"', 2);
  const file = opts.file ? resolveFile(ctx, opts.file) : undefined;
  return oneTurn(ctx, question, { file, selection: file ? parseLines(opts.lines) : undefined }, opts, ui, { needsAI: !question.startsWith('/') });
}

export async function edit(ctx, args, opts, ui) {
  const file = resolveFile(ctx, args[0]);
  const instruction = args.slice(1).join(' ').trim();
  if (!instruction) throw new CliError('Describe the change, for example: legacypilot edit INTCALC.cbl "add a 0.0075 bonus tier for balances of 50,000.00 or more"', 2);
  return oneTurn(ctx, `/edit ${instruction}`, { file, selection: parseLines(opts.lines) }, opts, ui, { needsAI: true });
}

export async function builtin(name, ctx, args, opts, ui) {
  if (name === 'impact') return oneTurn(ctx, '/impact', { file: resolveFile(ctx, args[0]) }, opts, ui);
  if (name === 'refs') {
    if (!args[0]) throw new CliError('Name a data item, paragraph or procedure, for example: legacypilot refs ACCT-BALANCE', 2);
    return oneTurn(ctx, `/refs ${args[0]}`, { file: opts.file ? resolveFile(ctx, opts.file) : undefined }, opts, ui);
  }
  // layout: a file or program, or a record or field name searched across the COBOL sources
  const arg = args[0];
  if (!arg) throw new CliError('Name a COBOL file, program or record, for example: legacypilot layout ACCOUNT-RECORD', 2);
  const looksLikeFile = /[\\/]/.test(arg) || /\.[a-z0-9]+$/i.test(arg) || ctx.ws.programFile(arg);
  if (looksLikeFile) return oneTurn(ctx, '/layout', { file: resolveFile(ctx, arg) }, opts, ui);
  return oneTurn(ctx, `/layout ${arg}`, {}, opts, ui);
}

// ----- interactive session ----------------------------------------------------------------------

const LOCAL_HELP = [
  ['/open <file>', 'Put a file in focus (Tab completes paths); /open alone clears it'],
  ['/lines <a-b>', 'Focus on a line range of that file; /lines alone clears it'],
  ['/files', 'List the source files'],
  ['/clear', 'Start a new conversation'],
  ['/exit', 'Leave (or Ctrl+D)'],
];

export async function chat(ctx, opts, ui, { input = process.stdin, output = ui.stdout, terminal = !!input.isTTY } = {}) {
  if (input === process.stdin && !input.isTTY) throw new CliError('chat needs an interactive terminal. For one question use: legacypilot ask "<question>"', 2);
  let file = opts.file ? resolveFile(ctx, opts.file) : null;
  let selection = file ? parseLines(opts.lines) : null;
  let transcript = [];
  let current = null;
  let busy = false;
  let asking = false;
  const commands = [...LOCAL_HELP.map(([u]) => u.split(' ')[0]), ...COMMANDS.map((x) => `/${x.name}`)];
  const completer = (line) => {
    const m = line.match(/^\/open\s+(.*)$/);
    if (m) {
      const want = m[1].toLowerCase();
      const hits = ctx.sources().map((f) => f.path).filter((f) => f.toLowerCase().startsWith(want) || path.posix.basename(f).toLowerCase().startsWith(want));
      return [hits.map((h) => `/open ${h}`), line];
    }
    if (/^\/\w*$/.test(line)) { const hits = commands.filter((x) => x.startsWith(line)); return [hits.length ? hits : commands, line]; }
    return [[], line];
  };
  const rl = readline.createInterface({ input, output, completer, historySize: 300, terminal });
  const askLine = (q) => { asking = true; return new Promise((resolve) => rl.question(q, (a) => { asking = false; resolve(a); })); };
  const prompt = () => {
    const where = file ? `${path.posix.basename(file)}${selection ? `:${selection.start}-${selection.end}` : ''}` : ctx.project.name;
    rl.setPrompt(`${c.bold(where)} ${c.cyan('❯')} `);
    rl.prompt();
  };
  const ai = ctx.provider.status();
  ui.out(`${c.bold('LegacyPilot')} ${c.dim('·')} ${ctx.project.name} ${c.dim(`· ${plural(ctx.sources().length, 'source file')} · ${ai.connected ? aiLabel(ai) : `${aiName(ai)} not connected: built-in commands only`}`)}`);
  ui.out(c.dim('Ask about the code, or type /help. /open <file> puts a file in focus. Ctrl+C stops an answer, Ctrl+D exits.'));
  ui.out();

  const local = (text) => {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd.toLowerCase()) {
      case '/exit': case '/quit': return 'exit';
      case '/clear': transcript = []; ui.out(c.dim('New conversation.')); return true;
      case '/files': ui.out(ctx.sources().map((f) => `  ${f.path}${f.kind === 'copybook' ? c.dim('  copybook') : ''}`).join('\n')); return true;
      case '/open':
        if (!arg) { file = null; selection = null; ui.out(c.dim('No file in focus.')); return true; }
        file = resolveFile(ctx, arg);
        selection = null;
        ui.out(c.dim(`In focus: ${file}`));
        return true;
      case '/lines':
        if (!arg) { selection = null; return true; }
        if (!file) throw new CliError('Open a file first: /open <file>');
        selection = parseLines(arg);
        return true;
      case '/help':
        ui.out(table(['Session', ''], LOCAL_HELP.map(([u, d]) => [u, d])).join('\n'));
        ui.out();
        return false; // the assistant lists its own commands too
      default: return false;
    }
  };

  return new Promise((resolve) => {
    rl.on('line', async (line) => {
      if (busy) return;
      const text = line.trim();
      if (!text) { prompt(); return; }
      busy = true;
      try {
        const handled = local(text);
        if (handled === 'exit') { rl.close(); return; }
        if (!handled) {
          current = new AbortController();
          const r = await turn(ctx, text, { file: file || undefined, selection: selection || undefined }, opts, ui, { history: Assistant.historyMessages(transcript), signal: current.signal, ask: askLine });
          if (!r.meta?.stopped) transcript.push({ role: 'user', content: text }, { role: 'assistant', content: r.text || '', meta: r.meta || {} });
        }
      } catch (e) {
        ui.status.clear();
        ui.err(`${mark.bad()} ${e.message}`);
      } finally {
        current = null;
        busy = false;
        ui.out();
        prompt();
      }
    });
    rl.on('SIGINT', () => {
      if (asking) { rl.write('n\n'); return; }
      if (current) { current.abort(); ui.status.set('Stopping'); return; }
      if (rl.line) { rl.write(null, { ctrl: true, name: 'u' }); return; }
      rl.close();
    });
    rl.on('close', () => { ui.status.clear(); ui.write('\n'); resolve(0); });
    prompt();
  });
}

// ----- regression suites ------------------------------------------------------------------------

async function pickSuites(ctx, args) {
  const all = await listSuites(ctx.state, ...ME);
  if (!args.length) return all;
  const out = new Map();
  for (const a of args) {
    let hits = all.filter((s) => s.key === a || s.unit === a.toUpperCase());
    if (!hits.length) {
      let rel = null;
      try { rel = resolveFile(ctx, a); } catch { /* not a file */ }
      if (rel) hits = all.filter((s) => s.file === rel);
    }
    if (!hits.length) throw new CliError(`No saved suite matches "${a}". See: legacypilot test list`, 2);
    for (const h of hits) out.set(h.key, h);
  }
  return [...out.values()];
}

function targetsFor(ctx, args, opts) {
  const targets = [];
  if (opts.all) {
    for (const f of ctx.sources()) {
      if (f.kind === 'copybook') continue;
      try {
        for (const t of languageFor(f.path).testTargets(ctx.ws, f.path)) if (t.callable) targets.push({ rel: f.path, unit: t.unit });
      } catch (e) { targets.push({ rel: f.path, unit: null, error: e.message }); }
    }
    return targets;
  }
  if (!args.length) throw new CliError('Name a program, procedure or file, or use --all', 2);
  const rel = resolveFile(ctx, args[0]);
  const lang = languageFor(rel);
  if (!lang) throw new CliError(`${rel} is not a source file of a supported language`, 2);
  if (lang.kindOf(rel) === 'copybook') throw new CliError(`${rel} is a copybook. It is tested through the programs that copy it.`, 2);
  const list = lang.testTargets(ctx.ws, rel);
  const want = (args[1] || args[0]).toUpperCase();
  const t = list.find((x) => x.unit === want) || list.find((x) => x.callable && x.mode !== 'run') || list.find((x) => x.callable);
  if (!t) throw new CliError(list.length ? `No unit in ${rel} can be tested automatically: ${list.map((x) => `${x.unit} (${x.reason})`).join('; ')}` : `${rel} has no testable program or procedure.`);
  if (!t.callable) throw new CliError(`${t.unit} cannot be tested automatically: ${t.reason}`);
  return [{ rel, unit: t.unit }];
}

async function testGen(ctx, args, opts, ui) {
  const targets = targetsFor(ctx, args, opts);
  if (!targets.length) { ui.err('No testable programs or procedures found.'); return 1; }
  if (opts.review && !ctx.assistant.online) throw new CliError(`--review needs ${ctx.assistant.ai}. ${setupHint(ctx).replace(/^./, (x) => x.toUpperCase())}, or leave out --review.`);
  let code = 0;
  const made = [];
  for (const t of targets) {
    if (t.error) { ui.err(`${mark.bad()} ${t.rel}: ${t.error}`); code = 1; continue; }
    try {
      ui.status.set(`Generating cases for ${t.unit}`);
      let suite = await languageFor(t.rel).generateTests(ctx.ws, t.rel, t.unit, {});
      let review = null;
      if (opts.review) {
        ui.status.set(`${ctx.assistant.ai} is reviewing the results of ${t.unit}`);
        review = await ctx.assistant.reviewSuite({ ws: ctx.ws, suite });
        suite = review.suite;
      }
      const key = await saveSuite(ctx.state, ...ME, suite);
      ui.status.clear();
      made.push({ key, unit: t.unit, file: t.rel, cases: suite.cases.length, coverage: suite.coverage?.percent ?? null, findings: review?.findings || [] });
      if (opts.json) continue;
      ui.out(`${mark.ok()} ${c.bold(t.unit)}  ${plural(suite.cases.length, 'case')}${suite.coverage ? ` · statement coverage ${suite.coverage.percent}%` : ''}  ${c.dim(`${shown(ctx, t.rel)} → .legacypilot/suite-${key}.json`)}`);
      for (const f of review?.findings || []) ui.out(`    ${f.severity === 'bug' ? mark.bad() : mark.warn()} ${c.bold(f.case_id)} ${f.explanation} ${c.dim(`(rule: ${f.rule})`)}`);
      if (review?.added) ui.out(c.dim(`    Added ${plural(review.added, 'business scenario')} proposed by ${ctx.assistant.ai}.`));
      if (targets.length === 1) {
        ui.out();
        ui.out(table(['Case', 'Scenario', 'Status'], suite.cases.slice(0, 40).map((x) => [x.id, x.title, x.expected?.status || '-'])).join('\n'));
        if (suite.cases.length > 40) ui.out(c.dim(`  …and ${suite.cases.length - 40} more (legacypilot test show ${t.unit})`));
      }
    } catch (e) {
      ui.status.clear();
      ui.err(`${mark.bad()} ${t.unit} (${t.rel}): ${e.message}`);
      code = 1;
    }
  }
  if (opts.json) ui.json({ suites: made });
  else if (made.length) ui.out(c.dim(`\nRun ${made.length === 1 ? 'it' : 'them'} with: legacypilot test run${made.length === 1 ? ` ${made[0].unit}` : ''}`));
  return code;
}

const xml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

function junitXml(results) {
  const total = results.reduce((a, r) => a + (r.error ? 1 : r.total), 0);
  const failures = results.reduce((a, r) => a + (r.error ? 0 : r.failed), 0);
  const errors = results.filter((r) => r.error).length;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites name="legacypilot" tests="${total}" failures="${failures}" errors="${errors}" time="${(results.reduce((a, r) => a + r.ms, 0) / 1000).toFixed(3)}">`];
  for (const r of results) {
    lines.push(`  <testsuite name="${xml(r.unit)}" tests="${r.error ? 1 : r.total}" failures="${r.error ? 0 : r.failed}" errors="${r.error ? 1 : 0}" time="${(r.ms / 1000).toFixed(3)}" file="${xml(r.file)}">`);
    if (r.error) lines.push(`    <testcase classname="${xml(r.unit)}" name="suite"><error message="${xml(r.error)}"/></testcase>`);
    for (const x of r.cases || []) {
      const name = `${x.id} ${r.titles.get(x.id) || ''}`.trim();
      if (x.ok) { lines.push(`    <testcase classname="${xml(r.unit)}" name="${xml(name)}"/>`); continue; }
      const detail = (x.diffs || []).map((d) => `${d.field}: expected ${d.expected}, actual ${d.actual}`).join('\n');
      lines.push(`    <testcase classname="${xml(r.unit)}" name="${xml(name)}"><failure message="${xml(detail.split('\n')[0] || 'Result differs')}">${xml(detail)}</failure></testcase>`);
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

// Results of the latest runs live in their own file so that running suites in
// CI never rewrites the committed suite definitions.
const RUNS = 'last-run.json';
const loadRuns = async (ctx) => (await ctx.state.readState(...ME, RUNS)) || {};

function diffLines(d) {
  const show = (v) => String(v ?? '').replace(/\s+$/, '') || '(blank)';
  const [e, a] = [show(d.expected), show(d.actual)];
  if (e.length + a.length <= 48) return [`      ${d.field}: expected ${c.green(e)}, actual ${c.red(a)}`];
  return [`      ${d.field}`, `        expected  ${c.green(e)}`, `        actual    ${c.red(a)}`];
}

async function testRun(ctx, args, opts, ui) {
  const picked = await pickSuites(ctx, args);
  if (!picked.length) { ui.err('No saved suites yet. Generate them with: legacypilot test gen --all'); return 1; }
  const runs = await loadRuns(ctx);
  const unitWidth = Math.max(...picked.map((s) => s.unit.length));
  const fileWidth = Math.max(...picked.map((s) => shown(ctx, s.file).length));
  const results = [];
  for (const s of picked) {
    const suite = await loadSuite(ctx.state, ...ME, s.key);
    const titles = new Map((suite?.cases || []).map((x) => [x.id, x.title]));
    const t0 = Date.now();
    let r;
    if (!suite?.target) r = { error: 'The suite file could not be read' };
    else if (!ctx.ws.has(suite.target.file)) r = { error: `${suite.target.file} no longer exists` };
    else {
      ui.status.set(`Running ${suite.target.unit}`);
      try { r = await languageFor(suite.target.file).runTests(ctx.ws, suite); } catch (e) { r = { error: e.message }; }
    }
    const ms = Date.now() - t0;
    ui.status.clear();
    if (!r.error) runs[s.key] = { at: new Date().toISOString(), passed: r.passed, failed: r.failed, total: r.total };
    const res = { key: s.key, unit: s.unit, file: s.file, ms, titles, ...r };
    results.push(res);
    if (opts.json) continue;
    const head = `${c.bold(pad(s.unit, unitWidth))}  ${c.dim(pad(shown(ctx, s.file), fileWidth))} `;
    if (r.error) { ui.out(`${mark.bad()} ${head} ${c.red('could not run')}: ${r.error}`); continue; }
    ui.out(`${r.failed ? mark.bad() : mark.ok()} ${head} ${r.failed ? c.red(`${r.failed} of ${r.total} failed`) : `${r.passed} passed`}  ${c.dim(`${ms} ms${r.coverage ? ` · coverage ${r.coverage.percent}%` : ''}`)}`);
    for (const x of (r.cases || []).filter((y) => !y.ok).slice(0, 12)) {
      ui.out(`    ${c.bold(x.id)} ${titles.get(x.id) || ''}`);
      for (const d of (x.diffs || []).slice(0, 6)) for (const l of diffLines(d)) ui.out(l);
    }
  }
  await ctx.state.writeState(...ME, RUNS, runs);
  const failedSuites = results.filter((r) => r.error || r.failed);
  const cases = results.reduce((a, r) => a + (r.total || 0), 0);
  const failedCases = results.reduce((a, r) => a + (r.failed || 0), 0);
  if (opts.junit) {
    const target = path.resolve(opts.junit);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, junitXml(results));
    if (!opts.json) ui.err(c.dim(`JUnit report written to ${path.relative(process.cwd(), target) || target}`));
  }
  if (opts.json) ui.json({ passed: !failedSuites.length, suites: results.map(({ titles, ...r }) => ({ ...r, cases: (r.cases || []).filter((x) => !x.ok).map((x) => ({ ...x, title: titles.get(x.id) || '' })) })) });
  else {
    ui.out();
    ui.out(failedSuites.length
      ? `${mark.bad()} ${plural(failedSuites.length, 'suite')} failing: ${plural(failedCases, 'case')} of ${cases} differ${results.some((r) => r.error) ? `, ${results.filter((r) => r.error).length} could not run` : ''}`
      : `${mark.ok()} ${plural(results.length, 'suite')}, ${plural(cases, 'case')}: behaviour unchanged`);
  }
  return failedSuites.length ? 1 : 0;
}

async function testList(ctx, opts, ui) {
  const runs = await loadRuns(ctx);
  const suites = (await listSuites(ctx.state, ...ME)).map((s) => ({ ...s, lastRun: runs[s.key] || s.lastRun }));
  if (opts.json) { ui.json(suites); return 0; }
  if (!suites.length) { ui.out('No saved suites yet. Generate them with: legacypilot test gen --all'); return 0; }
  const last = (s) => (!s.lastRun ? c.dim('never run') : s.lastRun.failed ? c.red(`${s.lastRun.failed} of ${s.lastRun.total} failed`) : c.green(`passed ${s.lastRun.passed}/${s.lastRun.total}`));
  ui.out(table(['Suite', 'Unit', 'File', 'Cases', 'Coverage', 'Last run'], suites.map((s) => [s.key, s.unit, shown(ctx, s.file), `${s.cases}${s.aiCases ? c.dim(` (${s.aiCases} by AI)`) : ''}`, s.coverage === null ? '-' : `${s.coverage}%`, last(s)])).join('\n'));
  return 0;
}

async function testShow(ctx, args, opts, ui) {
  if (!args.length) throw new CliError('Name a suite: legacypilot test show <suite>', 2);
  const [s] = await pickSuites(ctx, args.slice(0, 1));
  const suite = await loadSuite(ctx.state, ...ME, s.key);
  if (opts.json) { ui.json(suite); return 0; }
  ui.out(`${c.bold(suite.target.unit)}  ${c.dim(`${shown(ctx, suite.target.file)} · ${suite.mode === 'run' ? 'full program run' : 'called with generated inputs'} · created ${new Date(suite.createdAt).toLocaleString()}`)}`);
  ui.out();
  ui.out(table(['Case', 'Scenario', 'Source', 'Status'], suite.cases.map((x) => [x.id, x.title, x.source === 'ai' ? 'AI' : 'boundary', x.expected?.status || '-'])).join('\n'));
  for (const f of suite.review?.findings || []) ui.out(`  ${f.severity === 'bug' ? mark.bad() : mark.warn()} ${c.bold(f.case_id)} ${f.explanation} ${c.dim(`(rule: ${f.rule})`)}`);
  return 0;
}

async function testDriver(ctx, args, opts, ui) {
  if (!args.length) throw new CliError('Name a suite: legacypilot test driver <suite>', 2);
  const [s] = await pickSuites(ctx, args.slice(0, 1));
  const suite = await loadSuite(ctx.state, ...ME, s.key);
  const d = languageFor(suite.target.file).renderDriver(ctx.ws, suite);
  if (!d) throw new CliError('Standalone drivers are generated for called units (subprograms and procedures), not for full program runs.');
  if (!opts.write) { ui.write(d.text.endsWith('\n') ? d.text : `${d.text}\n`); return 0; }
  const rel = await ctx.ws.write(`tests/${d.name}`, d.text);
  ui.out(`${mark.ok()} Wrote ${shown(ctx, rel)}`);
  return 0;
}

async function testRemove(ctx, args, _opts, ui) {
  if (!args.length) throw new CliError('Name the suite to delete: legacypilot test rm <suite>', 2);
  for (const s of await pickSuites(ctx, args)) {
    await deleteSuite(ctx.state, ...ME, s.key);
    ui.out(`${mark.ok()} Deleted suite ${s.key}`);
  }
  return 0;
}

export async function test(ctx, args, opts, ui) {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'gen': case 'generate': return testGen(ctx, rest, opts, ui);
    case 'run': return testRun(ctx, rest, opts, ui);
    case 'list': case 'ls': case undefined: return testList(ctx, opts, ui);
    case 'show': return testShow(ctx, rest, opts, ui);
    case 'driver': return testDriver(ctx, rest, opts, ui);
    case 'rm': case 'delete': return testRemove(ctx, rest, opts, ui);
    default: throw new CliError(`Unknown test command "${sub}". Use gen, run, list, show, driver or rm.`, 2);
  }
}

// ----- verification of a changed file -----------------------------------------------------------

export async function verify(ctx, args, opts, ui) {
  const rel = resolveFile(ctx, args[0]);
  const intent = opts.intent || 'refactor';
  if (!INTENT[intent]) throw new CliError('--intent is refactor, behavior_change, fix or new_code', 2);
  let original = ctx.ws.read(rel);
  let candidate;
  if (opts.base) {
    if (args[1]) throw new CliError('Give either a changed file or --base <git-ref>, not both', 2);
    const r = spawnSync('git', ['-C', ctx.root, 'show', `${opts.base}:./${rel}`], { encoding: 'latin1', maxBuffer: 16 << 20 });
    if (r.error) throw new CliError(`Could not run git: ${r.error.message}`);
    if (r.status !== 0) throw new CliError(`git could not read ${rel} at ${opts.base}: ${String(r.stderr).trim()}`);
    candidate = original;
    original = r.stdout.replace(/\r\n/g, '\n');
    // compare against the base version: the analysis reads the in-memory copy, the file on disk is untouched
    ctx.ws.files.get(rel).text = original;
    ctx.ws.invalidate();
  } else {
    if (!args[1]) throw new CliError('Give the changed version: legacypilot verify <file> <changed-file> ("-" reads standard input), or --base <git-ref> to check the working copy', 2);
    try { candidate = (args[1] === '-' ? fs.readFileSync(0, 'latin1') : fs.readFileSync(path.resolve(args[1]), 'latin1')).replace(/\r\n/g, '\n'); } catch (e) { throw new CliError(`Could not read ${args[1]}: ${e.message}`, 2); }
  }
  if (candidate === original) {
    if (opts.json) ui.json({ file: rel, intent, passed: true, changed: false });
    else ui.out(`${mark.ok()} ${shown(ctx, rel)}: no differences`);
    return 0;
  }
  ui.status.set('Checking syntax, behaviour on generated cases and impact');
  const v = await validateCandidate(ctx.ws, rel, original, candidate);
  ui.status.clear();
  const failed = needsCorrection(v, intent);
  if (opts.json) { ui.json({ file: rel, intent, passed: !failed, changed: true, validation: v, diff: unified(rel, original, candidate) }); return failed ? 1 : 0; }
  const { added, removed } = diffStats(lineDiff(original, candidate));
  ui.out(`${c.bold(shown(ctx, rel))}  ${c.dim(`+${added} -${removed} · checked as ${INTENT[intent]}`)}`);
  printChecks(ui, v, intent);
  if (opts.diff) { ui.out(); printDiff(ui, rel, original, candidate); }
  ui.out();
  if (!v.syntax.ok) ui.out(`${mark.bad()} The change introduces errors.`);
  else if (failed) ui.out(`${mark.bad()} Behaviour changed although the change is checked as a refactor. Use --intent behavior_change if that is intended.`);
  else ui.out(`${mark.ok()} ${v.behaviour?.equivalent === false ? 'Valid change; the differing results above are expected for this intent.' : 'Valid change.'}`);
  return failed ? 1 : 0;
}
