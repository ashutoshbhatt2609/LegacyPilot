// Assistant orchestration. Free-form questions go to Claude with read-only
// project tools plus propose_edit; slash commands run the deterministic
// engines (and use Claude where it adds value); inline completion and the
// AI review of generated test suites live here too.
import crypto from 'node:crypto';
import { languageFor } from '../languages/index.js';
import { safeRel } from '../workspace.js';
import { systemPrompt } from './prompts.js';
import { readOnlyTools } from './tools.js';
import { proposeEditTool } from './edits.js';
import { editorContext, projectMap, numbered } from './context.js';
import { explainOffline } from './offline.js';
import { AIError } from './provider.js';
import { saveSuite, suiteKey } from '../suites.js';

export const COMMANDS = [
  { name: 'explain', usage: '/explain', description: 'Explain the open file or the selected lines', ai: 'optional' },
  { name: 'edit', usage: '/edit <instruction>', description: 'Propose a validated change to the open file', ai: 'required' },
  { name: 'tests', usage: '/tests [unit]', description: 'Generate a regression suite for the open file', ai: 'optional' },
  { name: 'impact', usage: '/impact', description: 'Files affected if the open file changes', ai: 'none' },
  { name: 'refs', usage: '/refs <name>', description: 'Every use of a data item, paragraph or procedure', ai: 'none' },
  { name: 'layout', usage: '/layout [record]', description: 'Byte layout of COBOL records', ai: 'none' },
  { name: 'check', usage: '/check', description: 'Static analysis and compiler checks', ai: 'none' },
  { name: 'run', usage: '/run', description: 'Run the open main program', ai: 'none' },
  { name: 'find', usage: '/find <text>', description: 'Search the whole project', ai: 'none' },
  { name: 'help', usage: '/help', description: 'List commands', ai: 'none' },
];

const RUNNING_LABEL = {
  list_files: 'Listing project files', read_file: 'Reading a file', search_code: 'Searching the code', find_symbol: 'Locating a definition',
  find_references: 'Finding references', describe_data: 'Reading a data layout', program_info: 'Analyzing a program', get_diagnostics: 'Checking diagnostics',
  run_tests: 'Running generated tests', run_program: 'Running a program', propose_edit: 'Validating a proposed change',
};

export function toolLabel(name, input = {}) {
  const p = typeof input?.path === 'string' ? input.path : '';
  const n = typeof input?.name === 'string' ? input.name : '';
  switch (name) {
    case 'list_files': return 'Listed project files';
    case 'read_file': return `Read ${p}${input.start_line ? `:${input.start_line}${input.end_line ? `-${input.end_line}` : ''}` : ''}`;
    case 'search_code': return `Searched for "${String(input.query || '').slice(0, 40)}"`;
    case 'find_symbol': return `Located ${n}`;
    case 'find_references': return `Found uses of ${n}`;
    case 'describe_data': return `Read layout of ${n}`;
    case 'program_info': return `Analyzed ${p}`;
    case 'get_diagnostics': return `Checked ${p}`;
    case 'run_tests': return `Ran generated tests for ${input.unit || p}`;
    case 'run_program': return `Ran ${p}`;
    case 'propose_edit': return `Proposed a change to ${p}`;
    default: return name;
  }
}

export function parseCommand(content) {
  const m = String(content).trim().match(/^\/([a-z]+)\b\s*([\s\S]*)$/i);
  if (!m) return null;
  const cmd = COMMANDS.find((c) => c.name === m[1].toLowerCase());
  return cmd ? { name: cmd.name, arg: m[2].trim() } : { name: m[1].toLowerCase(), arg: m[2].trim(), unknown: true };
}

const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'scenarios'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['case_id', 'severity', 'rule', 'explanation'],
        properties: { case_id: { type: 'string' }, severity: { type: 'string', enum: ['bug', 'question'] }, rule: { type: 'string' }, explanation: { type: 'string' } },
      },
    },
    scenarios: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['title', 'rationale', 'changes'],
        properties: {
          title: { type: 'string' }, rationale: { type: 'string' },
          changes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['field', 'value'], properties: { field: { type: 'string' }, value: { type: 'string' } } } },
        },
      },
    },
  },
};

const mdEscape = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const loc = (file, line) => `${file}:${line}`;

export class Assistant {
  constructor({ config, db, provider, projects }) {
    this.config = config;
    this.db = db;
    this.provider = provider;
    this.projects = projects;
    this.definitions = new Map(); // cache key -> Promise<{ text, model }>
  }

  get online() { return this.provider.available(); }
  /** "Claude" or "Gemini", for messages. */
  get ai() { return this.provider.name || 'Claude'; }
  get setupHint() { return this.config.ai.provider === 'gemini' ? 'sets `GEMINI_API_KEY`' : 'signs in with `ant auth login` (or sets `ANTHROPIC_API_KEY`)'; }

  /** Answer one chat turn. Returns { text, meta }. Streams events through onEvent. */
  async respond({ ws, user, project, chat, content, context = {}, history = [], onEvent = () => {}, signal }) {
    const ctx = this.cleanContext(ws, context);
    const cmd = parseCommand(content);
    if (cmd) return this.command(cmd, { ws, user, project, chat, ctx, history, onEvent, signal });
    if (!this.online) return this.emit(onEvent, this.offlineText(), { offline: true });
    const prompt = this.turnPrompt(ws, project, ctx, `<request>\n${content}\n</request>`);
    return this.agent({ kind: 'chat', ws, user, project, chat, history, prompt, effort: this.effortFor(user), onEvent, signal });
  }

  cleanContext(ws, context) {
    const out = {};
    if (typeof context?.file === 'string') { try { const rel = safeRel(context.file); if (ws.has(rel)) out.file = rel; } catch { /* ignore */ } }
    const sel = context?.selection;
    if (out.file && sel && Number.isInteger(sel.start) && Number.isInteger(sel.end) && sel.start >= 1 && sel.end >= sel.start) out.selection = { start: sel.start, end: Math.min(sel.end, sel.start + 2000) };
    if (out.file && Number.isInteger(context?.cursorLine)) out.cursorLine = context.cursorLine;
    return out;
  }

  effortFor(user, floor = null) {
    const order = ['low', 'medium', 'high'];
    const chosen = order.includes(user?.settings?.effort) ? user.settings.effort : (this.config.ai.defaultEffort || 'medium');
    return floor && order.indexOf(floor) > order.indexOf(chosen) ? floor : chosen;
  }

  turnPrompt(ws, project, ctx, request) {
    return [`<project name="${project.name.replace(/"/g, "'")}">\n${projectMap(ws)}\n</project>`, ctx.file ? editorContext(ws, ctx) : '<editor>No file is open.</editor>', request].join('\n\n');
  }

  emit(onEvent, text, meta = {}) {
    onEvent({ type: 'text', delta: text });
    return { text, meta };
  }

  offlineText() {
    const cmds = COMMANDS.filter((c) => c.ai !== 'required').map((c) => `- \`${c.usage}\` ${c.description}`).join('\n');
    return `${this.ai} is not connected on this server, so free-form questions can't be answered yet.\n\nThese commands work without AI:\n\n${cmds}\n\nTo connect ${this.ai}, the server administrator ${this.setupHint} and restarts LegacyPilot.`;
  }

  /** History for the model: plain text turns, alternating roles, bounded size. */
  static historyMessages(messages) {
    const out = [];
    for (const m of messages.slice(-24)) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.meta?.error && m.role === 'assistant' && !m.content.trim()) continue;
      const content = m.content.length > 8000 ? `${m.content.slice(0, 8000)}\n[truncated]` : m.content;
      if (!content.trim()) continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) last.content += `\n\n${content}`;
      else out.push({ role: m.role, content });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    return out;
  }

  async agent({ kind, ws, user, project, chat, history, prompt, effort, onEvent, signal, allowEdits = true }) {
    const tools = readOnlyTools(ws);
    const pe = proposeEditTool({ ws, db: this.db, user, project, chatId: chat?.id, onProposal: (p) => onEvent({ type: 'proposal', proposal: p }) });
    const toolset = allowEdits ? [...tools, pe.tool] : tools;
    const toolLog = [];
    let streamed = '';
    let needBreak = false;
    const res = await this.provider.run({
      system: systemPrompt(kind),
      messages: [...history, { role: 'user', content: prompt }],
      tools: toolset,
      effort,
      signal,
      onEvent: (ev) => {
        if (ev.type === 'text') {
          if (needBreak && streamed && !streamed.endsWith('\n\n')) { streamed += '\n\n'; onEvent({ type: 'text', delta: '\n\n' }); }
          needBreak = false;
          streamed += ev.delta;
          onEvent(ev);
        } else if (ev.type === 'thinking' || ev.type === 'notice') onEvent(ev);
        else if (ev.type === 'tool_start') { needBreak = true; onEvent({ type: 'tool', id: ev.id, name: ev.name, status: 'running', label: RUNNING_LABEL[ev.name] || ev.name }); }
        else if (ev.type === 'tool_result') {
          const label = toolLabel(ev.name, ev.input);
          toolLog.push({ id: ev.id, name: ev.name, label, isError: ev.isError });
          onEvent({ type: 'tool', id: ev.id, name: ev.name, status: ev.isError ? 'error' : 'done', label });
        }
      },
    });
    const proposals = pe.created.map((p) => ({ id: p.id, file: p.file, summary: p.summary, intent: p.intent, status: p.status }));
    let text = streamed.trim() || res.text;
    if (!text.trim()) text = proposals.length ? `Proposed ${plural(proposals.length, 'change')} for review.` : 'No answer was produced.';
    return { text, meta: { kind, tools: toolLog, proposals, model: res.model, usage: res.usage, fallbackUsed: res.fallbackUsed || null } };
  }

  // ----- slash commands ------------------------------------------------------
  async command(cmd, a) {
    const { ws, ctx, onEvent } = a;
    const need = (what) => this.emit(onEvent, `Open ${what} in the editor first, then run \`/${cmd.name}\` again.`, { command: cmd.name });
    const lang = ctx.file ? languageFor(ctx.file) : null;
    switch (cmd.name) {
      case 'help': {
        const rows = COMMANDS.map((c) => `| \`${c.usage}\` | ${c.description} | ${c.ai === 'required' ? this.ai : c.ai === 'optional' ? `${this.ai} when connected` : 'Built-in engine'} |`).join('\n');
        return this.emit(onEvent, `| Command | What it does | Runs on |\n|---|---|---|\n${rows}\n\nAnything else you type is answered by ${this.ai} using the project's files, copybooks and analysis.${this.online ? '' : `\n\n${this.ai} is not connected right now.`}`, { command: 'help' });
      }
      case 'explain': {
        if (!ctx.file) return need('a source file');
        if (!this.online) return this.emit(onEvent, await explainOffline(ws, ctx.file, ctx.selection || null), { command: 'explain', offline: true });
        const what = ctx.selection ? `lines ${ctx.selection.start}-${ctx.selection.end} of ${ctx.file}` : ctx.file;
        const prompt = this.turnPrompt(ws, a.project, ctx, `<request>\nExplain ${what}.${cmd.arg ? ` Focus: ${cmd.arg}` : ''}\n</request>`);
        const r = await this.agent({ ...a, kind: 'explain', prompt, effort: this.effortFor(a.user), allowEdits: false });
        r.meta.command = 'explain';
        return r;
      }
      case 'edit': {
        if (!this.online) return this.emit(onEvent, `Editing with AI needs ${this.ai}, which is not connected on this server. You can still edit the file yourself and use **Verify change** to compare its behaviour with the saved version.`, { command: 'edit', offline: true });
        if (!ctx.file) return need('the file to change');
        if (!cmd.arg) return this.emit(onEvent, 'Describe the change after the command, for example `/edit add a 0.0075 bonus tier for balances of 50,000.00 or more`.', { command: 'edit' });
        const where = ctx.selection ? ` The developer selected lines ${ctx.selection.start}-${ctx.selection.end}; focus the change there unless the request needs more.` : '';
        const prompt = this.turnPrompt(ws, a.project, ctx, `<request>\nChange ${ctx.file}: ${cmd.arg}${where}\n</request>`);
        const r = await this.agent({ ...a, kind: 'edit', prompt, effort: this.effortFor(a.user, 'high') });
        r.meta.command = 'edit';
        return r;
      }
      case 'tests': return this.testsCommand(cmd, a);
      case 'impact': {
        if (!ctx.file) return need('a source file');
        if (!lang) return this.emit(onEvent, `${ctx.file} is a data file; impact analysis covers source files.`, { command: 'impact' });
        const im = ws.impact(ctx.file);
        const m = ws.model(ctx.file);
        const lines = [`**Impact of changing \`${ctx.file}\`**`];
        if (lang.id === 'cobol' && !m.prog) lines.push(`It is a copybook. Every program that copies it is recompiled with the new layout, so record sizes and field offsets must stay compatible with existing data files.`);
        lines.push(im.direct.length ? `Directly affected:\n${im.direct.map((f) => `- ${f}`).join('\n')}` : 'No other file depends on it directly.');
        if (im.transitive.length) lines.push(`Indirectly affected (through callers):\n${im.transitive.map((f) => `- ${f}`).join('\n')}`);
        const callers = lang.id === 'cobol' ? (m.prog ? ws.callersOf(m.prog.programId) : []) : lang.id === 'fortran' ? m.parsed.units.flatMap((u) => ws.fortranCallersOf(u.name)) : [];
        if (callers.length) lines.push(`Called by: ${[...new Set(callers)].map((c) => `\`${c}\``).join(', ')}`);
        lines.push('Changes proposed by the assistant are re-checked against generated test cases for every affected program before you review them.');
        return this.emit(onEvent, lines.join('\n\n'), { command: 'impact' });
      }
      case 'refs': case 'layout': case 'find': {
        const tools = readOnlyTools(ws, { allowRun: false });
        if (cmd.name === 'find') {
          if (!cmd.arg) return this.emit(onEvent, 'Add the text to search for, for example `/find ACCT-BALANCE`.', { command: 'find' });
          const hits = ws.search(cmd.arg, { maxResults: 60 });
          return this.emit(onEvent, hits.length ? `**${hits.length}${hits.length === 60 ? '+' : ''} ${hits.length === 1 ? 'match' : 'matches'} for \`${mdEscape(cmd.arg)}\`**\n\n${hits.map((h) => `- ${loc(h.file, h.line)} \`${h.text.trim().slice(0, 90).replace(/`/g, "'")}\``).join('\n')}` : `No matches for \`${mdEscape(cmd.arg)}\`.`, { command: 'find' });
        }
        if (cmd.name === 'refs') {
          if (!cmd.arg) return this.emit(onEvent, 'Add a name, for example `/refs ACCT-BALANCE`.', { command: 'refs' });
          const out = await tools.find((t) => t.name === 'find_references').run({ name: cmd.arg.toUpperCase(), path: ctx.file });
          const text = typeof out === 'string' ? out : out.content;
          const [head, ...rest] = text.split('\n');
          return this.emit(onEvent, rest.length ? `**${cmd.arg.toUpperCase()}**: ${head}\n\n${rest.map((r) => `- ${r}`).join('\n')}` : text, { command: 'refs' });
        }
        // layout
        const files = cmd.arg ? ws.filesOf('cobol') : ctx.file && lang?.id === 'cobol' ? [ctx.file] : [];
        if (!files.length) return need('a COBOL program or copybook (or name a record: `/layout ACCOUNT-RECORD`)');
        const want = cmd.arg.toUpperCase();
        const seen = new Set();
        const tables = [];
        for (const f of files) {
          for (const l of languageFor(f).layouts(ws, f)) {
            if (want && l.name !== want && !l.rows.some((r) => r.name === want)) continue;
            const k = `${l.file}:${l.line}`;
            if (seen.has(k)) continue;
            seen.add(k);
            tables.push(`**${l.name}** · ${l.size} bytes · ${loc(l.file, l.line)}\n\n| Level | Field | PIC | Usage | Offset | Bytes |\n|---|---|---|---|---|---|\n${l.rows.map((r) => `| ${String(r.level).padStart(2, '0')} | ${'  '.repeat(r.depth)}${mdEscape(r.name)} | ${mdEscape(r.pic)} | ${mdEscape(r.usage)} | ${r.start} | ${r.length} |`).join('\n')}`);
            if (tables.length >= 6) break;
          }
        }
        return this.emit(onEvent, tables.length ? tables.join('\n\n') : `No record named \`${mdEscape(want)}\` was found.`, { command: 'layout' });
      }
      case 'check': {
        if (!ctx.file) return need('a source file');
        if (!lang) return this.emit(onEvent, `${ctx.file} is not a source file of a supported language.`, { command: 'check' });
        const diags = await lang.diagnostics(ws, ctx.file);
        if (!diags.length) return this.emit(onEvent, `No problems found in \`${ctx.file}\`.`, { command: 'check' });
        const order = { error: 0, warning: 1, info: 2, hint: 3 };
        const rows = diags.sort((x, y) => order[x.severity] - order[y.severity] || x.line - y.line).slice(0, 80)
          .map((d) => `| ${d.severity} | ${loc(d.file || ctx.file, d.line)} | ${d.code} | ${mdEscape(d.message)} |`);
        const count = (s) => diags.filter((d) => d.severity === s).length;
        return this.emit(onEvent, `**${ctx.file}**: ${plural(count('error'), 'error')}, ${plural(count('warning'), 'warning')}, ${plural(count('info') + count('hint'), 'note')}\n\n| Severity | Location | Code | Message |\n|---|---|---|---|\n${rows.join('\n')}`, { command: 'check' });
      }
      case 'run': {
        if (!ctx.file) return need('a main program');
        if (!lang) return this.emit(onEvent, `${ctx.file} is not a program.`, { command: 'run' });
        const r = await lang.runProgram(ws, ctx.file);
        if (r.error && !r.stdout && !r.status) return this.emit(onEvent, typeof r.error === 'string' ? r.error : r.error.message, { command: 'run' });
        const head = `**${ctx.file}** finished with status \`${r.status}\`${r.returnCode !== undefined && r.returnCode !== null ? `, return code ${r.returnCode}` : ''}${r.ms !== undefined ? ` in ${r.ms} ms` : ''}${r.engine ? ` (${r.engine})` : ''}.`;
        const cov = r.coverage ? `\n\nStatement coverage of this run: ${r.coverage.percent}% (${r.coverage.covered} of ${r.coverage.executable}).` : '';
        const err = r.error ? `\n\nError: ${typeof r.error === 'string' ? r.error : r.error.message}` : '';
        const out = (r.stdout || '').trimEnd();
        return this.emit(onEvent, `${head}${err}${cov}\n\n\`\`\`text\n${out.slice(0, 12000) || '(no output)'}\n\`\`\``, { command: 'run' });
      }
      default:
        return this.emit(onEvent, `Unknown command \`/${mdEscape(cmd.name)}\`. Type \`/help\` to see the commands.`, { command: cmd.name });
    }
  }

  async testsCommand(cmd, a) {
    const { ws, ctx, onEvent, user, project, signal } = a;
    if (!ctx.file) return this.emit(onEvent, 'Open the program to test in the editor first, then run `/tests` again.', { command: 'tests' });
    const lang = languageFor(ctx.file);
    if (!lang) return this.emit(onEvent, `${ctx.file} is not a source file of a supported language.`, { command: 'tests' });
    const targets = lang.testTargets(ws, ctx.file);
    const want = cmd.arg.toUpperCase();
    const target = (want && targets.find((t) => t.unit === want)) || targets.find((t) => t.callable && t.mode !== 'run') || targets.find((t) => t.callable);
    if (!target) return this.emit(onEvent, targets.length ? `No unit in ${ctx.file} can be tested automatically: ${targets.map((t) => `${t.unit} (${t.reason})`).join('; ')}` : `${ctx.file} has no testable program or procedure.`, { command: 'tests' });
    if (!target.callable) return this.emit(onEvent, `${target.unit} cannot be tested automatically: ${target.reason}`, { command: 'tests' });
    onEvent({ type: 'tool', id: 'gen', name: 'generate_tests', status: 'running', label: `Generating cases for ${target.unit}` });
    let suite = await lang.generateTests(ws, ctx.file, target.unit, {});
    const key = await saveSuite(this.projects, user.id, project.id, suite);
    onEvent({ type: 'tool', id: 'gen', name: 'generate_tests', status: 'done', label: `Generated ${plural(suite.cases.length, 'case')} for ${target.unit}` });
    onEvent({ type: 'suite', key, unit: target.unit, file: ctx.file });
    const lines = [`**${target.unit}** · ${plural(suite.cases.length, 'regression case')}${suite.coverage ? ` · statement coverage ${suite.coverage.percent}%` : ''}`];
    lines.push(suite.mode === 'call'
      ? 'Cases come from boundary values of every comparison, 88-level conditions, sign and size extremes, plus combinations that reach statements no single case executed. Expected values are the outputs of the current code (golden master).'
      : target.kind === 'job'
        ? 'Job: the suite runs every step with the project data files and records the job log, including each step\'s return code and output.'
        : 'Main program: the suite replays a full run with the project data files and records its output.');
    let review = null;
    if (this.online) {
      try {
        onEvent({ type: 'tool', id: 'review', name: 'review_tests', status: 'running', label: `${this.ai} is reviewing the results against the business rules` });
        review = await this.reviewSuite({ ws, suite, signal, onEvent });
        suite = review.suite;
        await saveSuite(this.projects, user.id, project.id, suite);
        onEvent({ type: 'tool', id: 'review', name: 'review_tests', status: 'done', label: `Review done: ${plural(review.findings.length, 'finding')}, ${plural(review.added, 'new scenario')}` });
        onEvent({ type: 'suite', key, unit: target.unit, file: ctx.file });
      } catch (e) {
        onEvent({ type: 'tool', id: 'review', name: 'review_tests', status: 'error', label: 'Review could not run' });
        lines.push(`The AI review could not run: ${e.message}`);
      }
    }
    if (review) {
      if (review.findings.length) {
        lines.push(`**Findings** (observed behaviour that looks inconsistent with the documented rules):\n\n${review.findings.map((f) => `- **${f.case_id}** ${f.severity === 'bug' ? 'possible bug' : 'question'}: ${f.explanation} _(rule: ${f.rule})_`).join('\n')}`);
      } else lines.push(`${this.ai} found no case whose result contradicts the documented rules.`);
      if (review.added) lines.push(`Added ${plural(review.added, 'business scenario')} proposed by ${this.ai}; their expected values were computed by running the current code.`);
    }
    const shown = suite.cases.slice(0, 14).map((c) => `| ${c.id} | ${mdEscape(c.title)} | ${c.expected?.status || '-'} |`);
    lines.push(`| Case | Scenario | Status |\n|---|---|---|\n${shown.join('\n')}${suite.cases.length > 14 ? `\n\n…and ${suite.cases.length - 14} more in the Tests panel.` : ''}`);
    return { text: this.emitText(onEvent, lines.join('\n\n')), meta: { command: 'tests', suite: { key, unit: target.unit, file: ctx.file } } };
  }

  emitText(onEvent, text) { onEvent({ type: 'text', delta: text }); return text; }

  /** Claude checks observed outputs against documented rules and proposes extra business scenarios, which the engine then runs. */
  async reviewSuite({ ws, suite, signal, onEvent = () => {} }) {
    const rel = suite.target.file;
    const lang = languageFor(rel);
    const m = ws.model(rel);
    const deps = (m.deps.includes || []).map((f) => `<copybook path="${f}">\n${numbered(ws.read(f))}\n</copybook>`).join('\n');
    const observed = suite.cases.map((c) => ({ id: c.id, title: c.title, changes: c.changes || {}, status: c.expected?.status, outputs: c.expected?.outputs || (c.expected?.displays ? { DISPLAY: c.expected.displays.slice(0, 40) } : c.expected?.stdout ? { STDOUT: c.expected.stdout.slice(0, 3000) } : {}) }));
    const fields = (suite.inputs || []).map((i) => ({ field: i.key, type: i.pic ? `PIC ${i.pic}` : i.type, array: i.array || undefined, conditions: i.conditions?.length ? i.conditions.map((c) => c.name) : undefined }));
    const prompt = [
      `<program path="${rel}">\n${numbered(ws.read(rel))}\n</program>`,
      deps,
      `<input_fields>${JSON.stringify(fields)}</input_fields>`,
      `<baseline_inputs>${JSON.stringify(suite.cases[0]?.inputs || {})}</baseline_inputs>`,
      `<observed_cases>${JSON.stringify(observed)}</observed_cases>`,
      'Tasks:',
      '1. Compare every observed case with the business rules stated in comments and implied by the code. Report only cases whose outputs contradict a documented rule (severity "bug") or where the rule is ambiguous and the result would surprise a business user (severity "question"). Use the case id. Return an empty list when every case is consistent.',
      suite.mode === 'call'
        ? '2. Propose up to 6 additional business scenarios the boundary cases do not cover (realistic customer situations and interactions between rules). Express each as changes to the baseline inputs, using exact field names from input_fields and plain values (numbers without thousands separators, single characters for flags).'
        : '2. Return an empty scenarios list (this program is replayed as a whole).',
    ].filter(Boolean).join('\n\n');
    const res = await this.provider.run({
      system: systemPrompt('tests'), messages: [{ role: 'user', content: prompt }], effort: 'high', maxTokens: 32000, signal,
      format: { type: 'json_schema', schema: REVIEW_SCHEMA },
      onEvent: (ev) => { if (ev.type === 'thinking' || ev.type === 'notice') onEvent(ev); },
    });
    let parsed;
    try { parsed = JSON.parse(res.text); } catch { throw new AIError(`${this.ai} returned a review that could not be read`, { code: 'bad_output' }); }
    const ids = new Set(suite.cases.map((c) => c.id));
    const findings = (parsed.findings || []).filter((f) => ids.has(f.case_id)).slice(0, 20);
    let cases = suite.cases.map((c) => {
      const f = findings.find((x) => x.case_id === c.id);
      return f ? { ...c, review: { severity: f.severity, rule: f.rule, explanation: f.explanation } } : c;
    });
    let added = 0;
    if (suite.mode === 'call' && lang.runCustomCases) {
      const baseline = suite.cases[0]?.inputs || {};
      const byKey = new Map((suite.inputs || []).map((i) => [i.key.toUpperCase(), i]));
      const fresh = [];
      for (const s of (parsed.scenarios || []).slice(0, 6)) {
        const changes = {};
        for (const ch of s.changes || []) {
          const d = byKey.get(String(ch.field).toUpperCase());
          if (!d) continue;
          const v = coerceValue(d, baseline[d.key], ch.value);
          if (v !== undefined) changes[d.key] = v;
        }
        if (!Object.keys(changes).length) continue;
        fresh.push({ id: `A${String(fresh.length + 1).padStart(2, '0')}`, source: 'ai', title: s.title.slice(0, 120), rationale: s.rationale.slice(0, 400), changes, inputs: { ...baseline, ...changes } });
      }
      if (fresh.length) {
        const ran = await lang.runCustomCases(ws, suite, fresh);
        cases = [...cases.filter((c) => c.source !== 'ai'), ...ran];
        added = ran.length;
      }
    }
    const out = { ...suite, cases, review: { at: new Date().toISOString(), model: res.model, findings } };
    return { suite: out, findings, added };
  }

  /**
   * A short, plain-language definition of the word under the cursor, for the
   * editor hover. Uses the fast model with little reasoning and no tools, and
   * is cached per file content and word, so hovering again is instant.
   */
  async define({ ws, rel, line, col }) {
    if (!this.online) throw new AIError(`${this.ai} is not connected on this server`, { status: 503, code: 'offline' });
    const lang = languageFor(rel);
    if (!lang) throw new AIError('Definitions are available for source files of a supported language', { status: 400, code: 'unsupported' });
    const text = ws.read(rel);
    const lines = text.split('\n');
    const src = lines[line - 1];
    if (src === undefined) return { text: '', word: null };
    const word = wordAt(src, col);
    if (!word || /^\d+$/.test(word.word) || isCommentAt(lang.id, src, col)) return { text: '', word: null };
    const name = word.word.toUpperCase();
    // only names the project defines (data, paragraphs, programs, procedures);
    // language keywords already have a built-in explanation
    let defined = [];
    try { defined = lang.definition?.(ws, rel, line, col) || []; } catch { /* treat as not defined */ }
    if (!defined.length) return { text: '', word: name, keyword: true };
    const key = crypto.createHash('sha1').update(`${ws.root || ''}\0${rel}\0${text}\0${name}`).digest('hex');
    if (this.definitions.has(key)) {
      const hit = await this.definitions.get(key);
      return { ...hit, word: name, cached: true };
    }
    let facts = '';
    try { facts = lang.hover?.(ws, rel, line, col) || ''; } catch { /* analysis is optional */ }
    const from = Math.max(0, line - 13);
    const window = lines.slice(from, Math.min(lines.length, line + 12)).map((l, i) => `${String(from + i + 1).padStart(5)}  ${l}`).join('\n');
    const prompt = [
      `File ${rel} (${lang.name}). Define \`${name}\` as used on line ${line}.`,
      facts ? `<analysis>\n${facts.slice(0, 2500)}\n</analysis>` : '',
      `<code>\n${window}\n</code>`,
      'Answer in at most two short sentences (under 45 words): what it means here in business terms, then anything a maintainer must watch (rounding, truncation, units, who sets it). Plain text, no headings, no line numbers, do not repeat the PICTURE clause or the analysis.',
    ].filter(Boolean).join('\n\n');
    const job = this.provider.run({ system: systemPrompt('define'), messages: [{ role: 'user', content: prompt }], model: this.config.ai.fastModel, effort: 'low', maxTokens: 1024, signal: AbortSignal.timeout(20_000) })
      .then((res) => ({ text: res.text.replace(/\s+/g, ' ').trim().slice(0, 600), model: res.model }));
    this.definitions.set(key, job);
    try {
      const out = await job;
      if (this.definitions.size > 500) this.definitions.delete(this.definitions.keys().next().value);
      return { ...out, word: name, cached: false };
    } catch (e) {
      this.definitions.delete(key);
      throw e;
    }
  }

  /** Inline completion at the cursor (ghost text). */
  async complete({ ws, rel, content, line, col, signal }) {
    if (!this.online) throw new AIError(`${this.ai} is not connected on this server`, { status: 503, code: 'offline' });
    const lang = languageFor(rel);
    if (!lang) throw new AIError('Completions are available for source files of a supported language', { status: 400, code: 'unsupported' });
    const text = typeof content === 'string' ? content : ws.read(rel);
    const lines = text.split('\n');
    if (line < 1 || line > lines.length) throw new AIError('Cursor is outside the file', { status: 400, code: 'bad_request' });
    const cur = lines[line - 1];
    const before = lines.slice(Math.max(0, line - 80), line - 1);
    const after = lines.slice(line, line + 20);
    const marked = [...before, `${cur.slice(0, col - 1)}<CURSOR>${cur.slice(col - 1)}`, ...after].join('\n');
    let names = [];
    try {
      const m = lang.analyze(ws, rel, text);
      const prog = m.prog || m.parsed?.fragment;
      if (prog?.items) names = [...new Set(prog.items.filter((i) => !i.filler).map((i) => i.name))].slice(0, 120);
      else if (m.parsed?.units) names = [...new Set(m.parsed.units.flatMap((u) => [...u.symbols.keys()].filter((k) => !k.startsWith('%'))))].slice(0, 120);
    } catch { /* names are optional */ }
    const prompt = `File ${rel} (${lang.name}). Complete the code at <CURSOR>. Data names in scope: ${names.join(', ') || '(none)'}.\n\n<code>\n${marked}\n</code>\n\nReturn only the text to insert at <CURSOR> (at most 6 lines). Continue the current line first; start further lines with the correct column layout.`;
    const res = await this.provider.run({ system: systemPrompt('complete'), messages: [{ role: 'user', content: prompt }], model: this.config.ai.completionModel, effort: 'low', maxTokens: 4000, signal });
    let out = res.text.replace(/^```[a-z]*\n?|```\s*$/gi, '').replace(/<CURSOR>/g, '');
    const prefix = cur.slice(0, col - 1);
    if (prefix.trim() && out.startsWith(prefix)) out = out.slice(prefix.length);
    out = out.split('\n').slice(0, 6).map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
    return { text: out, model: res.model };
  }
}

/** The identifier under 1-based column col, or null. */
function wordAt(src, col) {
  const re = /[A-Za-z][A-Za-z0-9_-]*/g;
  let m;
  while ((m = re.exec(src))) if (col >= m.index + 1 && col <= m.index + m[0].length) return { word: m[0].replace(/-+$/, ''), start: m.index + 1 };
  return null;
}

/** True when column col of this source line is inside a comment. */
export function isCommentAt(langId, src, col) {
  if (langId === 'cobol') return /^.{6}[*/]/.test(src) || /\*>/.test(src.slice(0, col - 1));
  if (langId === 'fortran') return /^[cC*]/.test(src) || src.slice(0, col - 1).includes('!');
  if (langId === 'jcl') return src.startsWith('//*');
  return false;
}

function coerceValue(desc, base, raw) {
  const s = String(raw).trim();
  if (desc.array || Array.isArray(base)) {
    const parts = s.replace(/[[\]()]/g, '').split(/[,;\s]+/).filter(Boolean).map(Number);
    return parts.length && parts.every(Number.isFinite) ? parts.slice(0, 50) : undefined;
  }
  if (desc.category === 'numeric' || typeof base === 'number') {
    const n = s.replace(/[,_\s]/g, '');
    if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(n)) return undefined;
    return typeof base === 'number' ? Number(n) : n;
  }
  if (typeof base === 'boolean' || desc.type === 'LOGICAL') return /^(t|true|\.true\.|y|yes|1)$/i.test(s);
  return s.replace(/^['"]|['"]$/g, '');
}

export { suiteKey };
