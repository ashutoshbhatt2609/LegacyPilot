// vscode/extension.js end to end without VS Code: a small stand-in for the
// `vscode` module records what the extension shows, and the commands run the
// real CLI on a copy of the sample, with the AI pointed at the local mock of
// the Claude API. (vscode/test/run-integration.mjs runs the same flows in a
// real VS Code.)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { startMockClaude, toolResults } from './mock-claude.js';
import { copySample } from './helpers.js';

const require = createRequire(import.meta.url);
const FILE = 'cobol/src/INTCALC.cbl';
const WHEN_BRANCHES = '               WHEN ACCT-LOAN\n                   MOVE ZERO TO WS-TIER-BONUS\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const WHEN_MERGED = '               WHEN ACCT-LOAN\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';

function fakeVscode(root) {
  const log = { info: [], warn: [], error: [], diffs: [], panels: [], commands: new Map(), diagnostics: new Map(), lenses: [], inputs: [] };
  class Uri {
    constructor(scheme, p, query = '') { this.scheme = scheme; this.fsPath = p; this.path = p; this.query = query; }
    static file(p) { return new Uri('file', path.resolve(p)); }
    static from({ scheme, path: p, query }) { return new Uri(scheme, p, query); }
    toString() { return `${this.scheme}:${this.fsPath}${this.query ? `?${this.query}` : ''}`; }
  }
  const docs = new Map();
  function doc(uri) {
    if (!docs.has(uri.fsPath)) {
      let text = fs.readFileSync(uri.fsPath, 'latin1');
      docs.set(uri.fsPath, {
        uri, languageId: uri.fsPath.endsWith('.cbl') ? 'cobol' : 'fortran', isDirty: false, eol: 1,
        getText: () => text, positionAt: (o) => o, _set(t) { text = t; this.isDirty = true; },
        async save() { fs.writeFileSync(uri.fsPath, text, 'latin1'); this.isDirty = false; return true; },
      });
    }
    return docs.get(uri.fsPath);
  }
  const vscode = {
    Uri,
    Range: class { constructor(...a) { this.a = a; } },
    Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
    CodeLens: class { constructor(range, command) { Object.assign(this, { range, command }); } },
    WorkspaceEdit: class { constructor() { this.edits = []; } replace(uri, range, text) { this.edits.push({ uri, text }); } },
    EndOfLine: { LF: 1, CRLF: 2 }, ProgressLocation: { Notification: 15 }, ViewColumn: { Beside: -2 }, StatusBarAlignment: { Left: 1 },
    workspace: {
      workspaceFolders: [{ uri: Uri.file(root) }],
      getWorkspaceFolder: (uri) => (uri.fsPath.startsWith(root) ? { uri: Uri.file(root) } : undefined),
      getConfiguration: () => ({ get: (k, d) => d }),
      openTextDocument: async (uri) => doc(uri),
      applyEdit: async (e) => { for (const x of e.edits) doc(x.uri)._set(x.text); return true; },
      registerTextDocumentContentProvider: (scheme, p) => { log.provider = p; return { dispose() {} }; },
      onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    window: {
      activeTextEditor: null,
      showInformationMessage: async (m, ...items) => { log.info.push(m); return log.answer?.(m, items.filter((i) => typeof i === 'string')); },
      showWarningMessage: async (m) => { log.warn.push(m); },
      showErrorMessage: async (m) => { log.error.push(m); },
      showInputBox: async (o) => { log.inputs.push(o.prompt); return log.input; },
      setStatusBarMessage: () => ({ dispose() {} }),
      withProgress: (o, fn) => fn({ report() {} }, { onCancellationRequested() {} }),
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() { log.status = this.text; }, hide() {}, dispose() {} }),
      createWebviewPanel: () => {
        const panel = { webview: { cspSource: 'vscode-resource:', set html(h) { log.panels.push(h); } }, reveal() {}, onDidDispose() {} };
        return panel;
      },
    },
    commands: {
      registerCommand: (id, fn) => { log.commands.set(id, fn); return { dispose() {} }; },
      executeCommand: async (id, ...a) => {
        if (id === 'markdown.api.render') return `<pre>${a[0].replace(/</g, '&lt;')}</pre>`;
        if (id === 'vscode.diff') { log.diffs.push({ left: a[0], right: a[1], content: log.provider.provideTextDocumentContent(a[1]) }); return; }
        return log.commands.get(id)?.(...a);
      },
    },
    languages: {
      createDiagnosticCollection: () => {
        const m = log.diagnostics;
        return { set: (u, d) => m.set(u.fsPath, d), delete: (u) => m.delete(u.fsPath), [Symbol.iterator]: () => [...m.keys()].map((k) => [Uri.file(k)])[Symbol.iterator](), dispose() {} };
      },
      registerCodeLensProvider: (sel, p) => { log.lensProvider = p; return { dispose() {} }; },
    },
  };
  const open = (rel) => { const d = doc(Uri.file(path.join(root, rel))); vscode.window.activeTextEditor = { document: d, selection: { isEmpty: true } }; return d; };
  return { vscode, log, open, run: (id, ...a) => log.commands.get(id)(...a) };
}

let root;
let mock;
let host;
let api;
const savedEnv = {};
const origLoad = Module._load;

before(async () => {
  root = copySample();
  mock = await startMockClaude((body) => !toolResults(body).length
    ? { content: [{ type: 'text', text: 'Merging the branches.' }, { type: 'tool_use', id: 'toolu_merge', name: 'propose_edit', input: { path: FILE, summary: 'Merge the two WHEN branches that set a zero tier bonus.', intent: 'refactor', edits: [{ search: WHEN_BRANCHES, replace: WHEN_MERGED }] } }] }
    : { content: [{ type: 'text', text: 'Merged; results are identical.' }] });
  // The extension passes its own environment on to the CLI.
  for (const [k, v] of Object.entries({ LP_AI: 'on', LP_AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: mock.url, GEMINI_API_KEY: '' })) { savedEnv[k] = process.env[k]; process.env[k] = v; }
  host = fakeVscode(root);
  Module._load = function (request, ...rest) { return request === 'vscode' ? host.vscode : origLoad.call(this, request, ...rest); };
  const ext = require('../vscode/extension.js');
  api = ext.activate({ extensionPath: path.resolve('vscode'), subscriptions: [] });
});

after(async () => {
  Module._load = origLoad;
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await mock?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const last = () => api.lastResult();

test('activation registers every command in the manifest', () => {
  const pkg = JSON.parse(fs.readFileSync('vscode/package.json', 'utf8'));
  for (const c of pkg.contributes.commands) assert.ok(host.log.commands.has(c.command), c.command);
});

test('Check Project fills Problems', async () => {
  host.open(FILE);
  await host.run('legacypilot.check');
  const d = host.log.diagnostics.get(path.join(root, FILE));
  assert.ok(d?.some((x) => x.code === 'GOTO' && x.source === 'LegacyPilot'));
  assert.match(host.log.status, /LegacyPilot/);
});

test('code lenses sit on the PROGRAM-ID line', () => {
  const d = host.open(FILE);
  const lenses = host.log.lensProvider.provideCodeLenses(d);
  assert.deepEqual(lenses.map((l) => l.command.command), ['legacypilot.explain', 'legacypilot.impact', 'legacypilot.generateTests', 'legacypilot.edit']);
});

test('explain, impact and tests render in the results panel', async () => {
  host.open(FILE);
  await host.run('legacypilot.impact');
  assert.match(last(), /Impact of cobol\/src\/INTCALC\.cbl[\s\S]*MTHEND/);
  await host.run('legacypilot.generateTests');
  assert.match(last(), /\| INTCALC \| 21 \| 100% \|/);
  await host.run('legacypilot.runTests');
  assert.match(last(), /all suites pass/);
  assert.match(host.log.panels.at(-1), /Content-Security-Policy/);
});

test('verify flags an unsaved behaviour change', async () => {
  const d = host.open(FILE);
  const original = d.getText();
  d._set(original.replace('VALUE 1000.00', 'VALUE 2000.00'));
  await host.run('legacypilot.verify');
  assert.match(last(), /Behaviour or syntax changed[\s\S]*Results change in \d+ of/);
  d._set(original); d.isDirty = false;
});

test('Edit with AI: prompts, shows the diff, and Reject writes nothing', async () => {
  host.open(FILE);
  host.log.input = 'Merge the WHEN branches that set a zero tier bonus';
  host.log.answer = () => 'Reject';
  const before = fs.readFileSync(path.join(root, FILE), 'latin1');
  await host.run('legacypilot.edit');
  assert.equal(host.log.inputs.length, 1);
  const diff = host.log.diffs.at(-1);
  assert.equal(diff.right.scheme, 'legacypilot-proposal');
  assert.ok(diff.content.includes(WHEN_MERGED));
  assert.match(host.log.info.at(-1), /passed validation\. Apply it\?/);
  assert.equal(fs.readFileSync(path.join(root, FILE), 'latin1'), before);
});

test('Edit with AI with arguments applies a validated refactor', async () => {
  const d = host.open(FILE);
  await host.run('legacypilot.edit', { instruction: 'Merge the WHEN branches that set a zero tier bonus', apply: true });
  assert.match(last(), /Proposed change · `cobol\/src\/INTCALC\.cbl` · refactor[\s\S]*✓ Same results on all \d+ generated cases/);
  const saved = fs.readFileSync(path.join(root, FILE), 'latin1');
  assert.ok(saved.includes(WHEN_MERGED.trimEnd()), 'merged on disk');
  assert.equal(d.isDirty, false);
  assert.match(host.log.info.at(-1), /Applied to cobol\/src\/INTCALC\.cbl/);
  assert.deepEqual(host.log.error, []);
});

test('a right-click (Uri argument) still prompts for the instruction', async () => {
  host.open(FILE);
  host.log.input = undefined; // the user presses Escape
  const n = host.log.inputs.length;
  await host.run('legacypilot.edit', host.vscode.Uri.file(path.join(root, FILE)));
  assert.equal(host.log.inputs.length, n + 1);
});
