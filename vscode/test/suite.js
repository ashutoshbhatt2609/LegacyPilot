// Runs inside a real VS Code extension host (see run-integration.mjs) with
// the sample project open and the CLI pointed at a local mock of the Claude API.
'use strict';

const vscode = require('vscode');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FILE = 'cobol/src/INTCALC.cbl';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function run() {
  const results = [];
  const step = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, error: e.stack || String(e) }); }
  };
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const uri = vscode.Uri.file(path.join(root, FILE));
  let api;

  await step('activates and registers every command', async () => {
    const ext = vscode.extensions.getExtension('legacypilot.legacypilot');
    assert.ok(ext, 'extension found');
    api = await ext.activate();
    const all = await vscode.commands.getCommands(true);
    for (const c of ext.packageJSON.contributes.commands) assert.ok(all.includes(c.command), c.command);
  });

  let editor;
  await step('opens COBOL files with the cobol language', async () => {
    editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    assert.equal(editor.document.languageId, 'cobol');
    assert.equal((await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'fortran/amort.f')))).languageId, 'fortran');
  });

  await step('shows the analysis in Problems', async () => {
    const diags = await until(() => { const d = vscode.languages.getDiagnostics(uri); return d.length ? d : null; }, 30000, 'diagnostics');
    assert.ok(diags.some((d) => d.source === 'LegacyPilot' && d.code === 'GOTO'), JSON.stringify(diags.map((d) => d.message)));
  });

  await step('offers code lenses on the program', async () => {
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri);
    const titles = lenses.map((l) => l.command?.title || '');
    for (const t of ['Explain', 'Impact', 'Generate tests', 'Edit with AI']) assert.ok(titles.some((x) => x.includes(t)), `${t} in ${titles}`);
  });

  await step('explain shows the program in the results panel', async () => {
    await vscode.window.showTextDocument(editor.document);
    await vscode.commands.executeCommand('legacypilot.explain');
    const out = api.lastResult();
    assert.match(out, /Explain cobol\/src\/INTCALC\.cbl/);
    assert.match(out, /MONTHLY INTEREST CALCULATION/);
  });

  await step('impact names the caller', async () => {
    await vscode.commands.executeCommand('legacypilot.impact');
    assert.match(api.lastResult(), /MTHEND/);
  });

  await step('generates and runs regression tests', async () => {
    await vscode.commands.executeCommand('legacypilot.generateTests');
    assert.match(api.lastResult(), /\| INTCALC \| 21 \| 100% \|/);
    await vscode.commands.executeCommand('legacypilot.runTests');
    assert.match(api.lastResult(), /all suites pass/);
  });

  await step('verify flags an unsaved behaviour change', async () => {
    const doc = editor.document;
    const text = doc.getText();
    const at = text.indexOf('VALUE 1000.00');
    assert.ok(at > 0);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(doc.positionAt(at), doc.positionAt(at + 'VALUE 1000.00'.length)), 'VALUE 2000.00');
    await vscode.workspace.applyEdit(edit);
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('legacypilot.verify');
    const out = api.lastResult();
    assert.match(out, /Behaviour or syntax changed/);
    assert.match(out, /Results change in \d+ of/);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    assert.equal(doc.isDirty, false);
  });

  await step('AI edit opens a diff and applies a validated refactor', async () => {
    await vscode.window.showTextDocument(editor.document);
    await vscode.commands.executeCommand('legacypilot.edit', { instruction: 'Merge the WHEN branches that set a zero tier bonus', apply: true });
    const out = api.lastResult();
    assert.match(out, /Proposed change · `cobol\/src\/INTCALC\.cbl` · refactor/);
    assert.match(out, /✓ Same results on all \d+ generated cases/);
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    assert.ok(tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.scheme === 'legacypilot-proposal'), 'diff tab open');
    const saved = fs.readFileSync(uri.fsPath, 'latin1');
    assert.ok(!/WHEN ACCT-LOAN\r?\n\s+MOVE ZERO TO WS-TIER-BONUS/.test(saved), 'branches merged on disk');
  });

  fs.writeFileSync(process.env.LP_TEST_RESULT, JSON.stringify(results, null, 2));
  if (results.some((r) => !r.ok)) throw new Error('integration steps failed');
}

module.exports = { run };
