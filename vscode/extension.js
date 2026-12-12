// LegacyPilot for VS Code: the LegacyPilot engine inside the editor.
// Problems from the COBOL/FORTRAN analysis, explanations, impact, AI edits
// reviewed in VS Code's diff view, regression tests and change verification.
// Every command runs the legacypilot CLI, so the editor, the CLI and the web
// IDE share one engine and one AI configuration.
'use strict';

const vscode = require('vscode');
const path = require('path');
const lp = require('./lib/cli');

const PROPOSAL_SCHEME = 'legacypilot-proposal';
let diagnostics;
let status;
let output;
let panel;
let panelLog = [];
const proposals = new Map(); // uri.toString() → proposal

function settings() {
  const c = vscode.workspace.getConfiguration('legacypilot');
  return { cliPath: c.get('cliPath', ''), nodePath: c.get('nodePath', 'node'), checkOnSave: c.get('checkOnSave', true) };
}

function cli(context) {
  const s = settings();
  return lp.resolveCli({ cliPath: s.cliPath, nodePath: s.nodePath, extensionDir: context.extensionPath });
}

/** The project root for a document: its workspace folder. */
function rootFor(uri) {
  const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath;
}

function activeFile() {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.uri.scheme !== 'file') { vscode.window.showWarningMessage('Open a COBOL, FORTRAN or JCL file first.'); return null; }
  const root = rootFor(ed.document.uri);
  if (!root) { vscode.window.showWarningMessage('Open the project folder (File → Open Folder) so LegacyPilot can see its copybooks and callers.'); return null; }
  return { ed, root, rel: path.relative(root, ed.document.uri.fsPath).split(path.sep).join('/') };
}

/** Run the CLI with a progress notification that can be cancelled. */
async function run(context, root, args, title, opts = {}) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `LegacyPilot: ${title}`, cancellable: true }, async (_p, token) => {
    const ac = new AbortController();
    token.onCancellationRequested(() => ac.abort());
    output.appendLine(`> legacypilot ${args.join(' ')}`);
    const res = await lp.runCli(cli(context), root, args, { ...opts, signal: ac.signal });
    if (res.stderr) output.appendLine(res.stderr);
    return res;
  });
}

function fail(res) {
  if (res.aborted) return;
  vscode.window.showErrorMessage(`LegacyPilot: ${lp.errorText(res)}`);
}

// ----- results panel -------------------------------------------------------------------------------

async function show(markdown, title) {
  panelLog.unshift(`## ${title}\n\n${markdown}`);
  panelLog = panelLog.slice(0, 20);
  if (!panel) {
    panel = vscode.window.createWebviewPanel('legacypilot', 'LegacyPilot', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: false, enableFindWidget: true });
    panel.onDidDispose(() => { panel = undefined; });
  }
  const body = await vscode.commands.executeCommand('markdown.api.render', panelLog.join('\n\n---\n\n'));
  panel.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${panel.webview.cspSource} https: data:;">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 4px 18px 24px; line-height: 1.55; }
  h2 { font-size: 1.15em; margin: 18px 0 8px; }
  h3 { font-size: 1.05em; }
  code, pre { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  pre { background: var(--vscode-textCodeBlock-background); padding: 10px 12px; overflow: auto; border-radius: 4px; }
  table { border-collapse: collapse; } th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 10px; text-align: left; }
  hr { border: 0; border-top: 1px solid var(--vscode-panel-border); margin: 22px 0; }
  a { color: var(--vscode-textLink-foreground); }
</style></head><body>${body}</body></html>`;
  panel.reveal(vscode.ViewColumn.Beside, true);
}

// ----- diagnostics ----------------------------------------------------------------------------------

async function check(context, uri, quiet = true) {
  const root = rootFor(uri);
  if (!root) return;
  const res = await lp.runCli(cli(context), root, ['check']).catch((e) => ({ error: e }));
  if (res.error || !res.json) { if (!quiet) vscode.window.showErrorMessage(`LegacyPilot: ${res.error?.message || lp.errorText(res)}`); return; }
  const grouped = lp.groupDiagnostics(res.json);
  for (const [u] of diagnostics) if (rootFor(u) === root) diagnostics.delete(u);
  for (const [rel, list] of Object.entries(grouped)) {
    const fileUri = vscode.Uri.file(path.join(root, rel));
    diagnostics.set(fileUri, list.map((d) => {
      const range = new vscode.Range(d.line, d.col, d.line, d.endCol ?? d.col + 1);
      const diag = new vscode.Diagnostic(range, d.message, d.severity);
      diag.source = 'LegacyPilot';
      diag.code = d.code;
      return diag;
    }));
  }
  if (!quiet) vscode.window.setStatusBarMessage(`LegacyPilot: ${res.json.errors} errors, ${res.json.warnings} warnings, ${res.json.notes} notes`, 4000);
}

async function refreshStatus(context) {
  const root = rootFor();
  if (!root) { status.hide(); return; }
  const res = await lp.runCli(cli(context), root, ['info']).catch(() => null);
  const ai = res?.json?.ai;
  if (!ai) { status.text = '$(warning) LegacyPilot'; status.tooltip = 'LegacyPilot CLI not found. Set legacypilot.cliPath.'; status.show(); return; }
  const model = ai.model || '';
  status.text = ai.connected ? `$(sparkle) LegacyPilot · ${ai.name}` : '$(circle-slash) LegacyPilot · AI offline';
  status.tooltip = ai.connected
    ? `${ai.name} (${model}). ${res.json.programs} COBOL programs, ${res.json.copybooks} copybooks, ${res.json.fortranUnits} FORTRAN units.`
    : `AI is not connected: set GEMINI_API_KEY or ANTHROPIC_API_KEY for the CLI. Analysis, tests and verification still work.`;
  status.show();
}

// ----- commands -------------------------------------------------------------------------------------

async function explain(context) {
  const f = activeFile(); if (!f) return;
  const sel = f.ed.selection;
  const args = ['explain', f.rel];
  if (!sel.isEmpty) args.push('--lines', `${sel.start.line + 1}-${sel.end.line + 1}`);
  const res = await run(context, f.root, args, `explaining ${path.basename(f.rel)}`);
  if (!res.json) return fail(res);
  show(res.json.text, `Explain ${f.rel}${sel.isEmpty ? '' : ` (lines ${sel.start.line + 1}-${sel.end.line + 1})`}`);
}

async function impact(context) {
  const f = activeFile(); if (!f) return;
  const res = await run(context, f.root, ['impact', f.rel], 'impact analysis');
  if (!res.json) return fail(res);
  show(res.json.text, `Impact of ${f.rel}`);
}

async function ask(context) {
  const root = rootFor(vscode.window.activeTextEditor?.document.uri);
  if (!root) { vscode.window.showWarningMessage('Open the project folder first.'); return; }
  const q = await vscode.window.showInputBox({ prompt: 'Ask LegacyPilot about this codebase', placeHolder: 'Where is the overdraft fee computed?', ignoreFocusOut: true });
  if (!q) return;
  const res = await run(context, root, ['ask', q], 'thinking…');
  if (!res.json) return fail(res);
  show(res.json.text, q);
}

async function editWithAI(context, opts) {
  // opts ({ instruction, apply }) lets keybindings and tests run it without prompts.
  opts = opts && typeof opts.instruction === 'string' ? opts : {};
  const f = activeFile(); if (!f) return;
  if (f.ed.document.isDirty) { vscode.window.showWarningMessage('Save the file first, so the proposal is made against what is on disk.'); return; }
  const instruction = opts.instruction || await vscode.window.showInputBox({ prompt: `Describe the change to ${path.basename(f.rel)}`, placeHolder: 'Merge the WHEN branches that set a zero tier bonus', ignoreFocusOut: true });
  if (!instruction) return;
  const sel = f.ed.selection;
  const args = ['edit', f.rel, instruction];
  if (!sel.isEmpty) args.push('--lines', `${sel.start.line + 1}-${sel.end.line + 1}`);
  const res = await run(context, f.root, args, 'proposing and validating a change…');
  if (!res.json) return fail(res);
  const p = (res.json.proposals || [])[0];
  if (!p) { show(res.json.text || 'No change was proposed.', `Edit ${f.rel}`); return; }
  const target = vscode.Uri.file(path.join(f.root, p.file));
  const proposed = vscode.Uri.from({ scheme: PROPOSAL_SCHEME, path: `/${p.file}`, query: String(Date.now()) });
  proposals.set(proposed.toString(), p);
  await show(`${lp.proposalMarkdown(p)}${res.json.text ? `\n\n${res.json.text}` : ''}`, `Edit ${f.rel}: ${instruction}`);
  await vscode.commands.executeCommand('vscode.diff', target, proposed, `${path.basename(p.file)} ↔ LegacyPilot proposal`, { preview: true });
  const failed = lp.failsValidation(p.validation, p.intent);
  const choice = typeof opts.apply === 'boolean' ? (opts.apply ? 'Apply' : 'Reject') : await vscode.window.showInformationMessage(
    failed ? 'The proposed change did not pass validation. Apply it anyway?' : 'The proposed change passed validation. Apply it?',
    { modal: false }, failed ? 'Apply anyway' : 'Apply', 'Reject');
  if (!choice || choice === 'Reject') { vscode.window.setStatusBarMessage('LegacyPilot: proposal rejected; nothing was written.', 4000); return; }
  const doc = await vscode.workspace.openTextDocument(target);
  if (doc.getText().replace(/\r\n/g, '\n') !== p.original) { vscode.window.showErrorMessage(`${p.file} changed after the proposal was made; nothing was written.`); return; }
  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const edit = new vscode.WorkspaceEdit();
  edit.replace(target, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), p.proposed.replace(/\n/g, eol));
  await vscode.workspace.applyEdit(edit);
  await doc.save();
  vscode.window.showInformationMessage(`Applied to ${p.file}.`);
  await check(context, target);
}

async function verify(context) {
  const f = activeFile(); if (!f) return;
  const changed = f.ed.document.getText();
  let res;
  if (f.ed.document.isDirty) res = await run(context, f.root, ['verify', f.rel, '-', '--diff'], 'verifying your unsaved change…', { input: changed });
  else res = await run(context, f.root, ['verify', f.rel, '--base', 'HEAD', '--diff'], 'verifying against the last commit…');
  if (!res.json) {
    if (!f.ed.document.isDirty) vscode.window.showWarningMessage('Edit the file (without saving) to verify the change against the saved version, or commit the original with git.');
    return fail(res);
  }
  const j = res.json;
  if (!j.changed) { show('No change to verify: the file is the same as the saved version.', `Verify ${f.rel}`); return; }
  const lines = lp.validationLines(j.validation, j.intent).map(([s, t]) => `- ${{ ok: '✓', bad: '✗', warn: '!', info: '•' }[s]} ${t}`);
  show(`### ${j.passed ? '✓ Safe to keep' : '✗ Behaviour or syntax changed'}\n\n${lines.join('\n')}\n\n\`\`\`diff\n${j.diff || ''}\n\`\`\``, `Verify ${f.rel} (${j.intent})`);
}

async function genTests(context) {
  const f = activeFile(); if (!f) return;
  const res = await run(context, f.root, ['test', 'gen', f.rel], 'generating regression tests…');
  if (!res.json) return fail(res);
  show(lp.testsMarkdown(res.json), `Tests for ${f.rel}`);
}

async function runTests(context) {
  const root = rootFor(vscode.window.activeTextEditor?.document.uri);
  if (!root) return;
  const res = await run(context, root, ['test', 'run'], 'running regression suites…');
  if (!res.json) return fail(res);
  show(lp.runMarkdown(res.json), 'Test run');
}

// ----- CodeLens on the first line of a program -------------------------------------------------

class Lens {
  provideCodeLenses(doc) {
    const text = doc.getText();
    const m = /PROGRAM-ID\.|^\s*(program|subroutine|module|function)\b|\/\/\S+\s+JOB\b/im.exec(text);
    const line = m ? doc.positionAt(m.index).line : 0;
    const range = new vscode.Range(line, 0, line, 0);
    return [
      new vscode.CodeLens(range, { title: '$(book) Explain', command: 'legacypilot.explain' }),
      new vscode.CodeLens(range, { title: '$(type-hierarchy) Impact', command: 'legacypilot.impact' }),
      new vscode.CodeLens(range, { title: '$(beaker) Generate tests', command: 'legacypilot.generateTests' }),
      new vscode.CodeLens(range, { title: '$(sparkle) Edit with AI', command: 'legacypilot.edit' }),
    ];
  }
}

// ----- activation -----------------------------------------------------------------------------------

function activate(context) {
  diagnostics = vscode.languages.createDiagnosticCollection('legacypilot');
  output = vscode.window.createOutputChannel('LegacyPilot');
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'legacypilot.check';
  const selector = lp.LANGUAGES.map((language) => ({ language, scheme: 'file' }));
  const cmd = (id, fn) => vscode.commands.registerCommand(id, (...args) => fn(context, ...args).catch((e) => vscode.window.showErrorMessage(`LegacyPilot: ${e.message}`)));

  context.subscriptions.push(
    diagnostics, output, status,
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, { provideTextDocumentContent: (uri) => proposals.get(uri.toString())?.proposed ?? '' }),
    vscode.languages.registerCodeLensProvider(selector, new Lens()),
    cmd('legacypilot.explain', explain),
    cmd('legacypilot.impact', impact),
    cmd('legacypilot.ask', ask),
    cmd('legacypilot.edit', editWithAI),
    cmd('legacypilot.verify', verify),
    cmd('legacypilot.generateTests', genTests),
    cmd('legacypilot.runTests', runTests),
    cmd('legacypilot.check', async (ctx) => { await check(ctx, vscode.window.activeTextEditor?.document.uri, false); await refreshStatus(ctx); }),
    vscode.workspace.onDidSaveTextDocument((doc) => { if (settings().checkOnSave && lp.LANGUAGES.includes(doc.languageId)) check(context, doc.uri); }),
  );
  check(context);
  refreshStatus(context);
  return { lastResult: () => panelLog[0] || '' };
}

function deactivate() {}

module.exports = { activate, deactivate };
