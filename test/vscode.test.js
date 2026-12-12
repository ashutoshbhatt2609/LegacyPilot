// The VS Code extension's editor-independent logic (vscode/lib/cli.js), run
// against the real CLI and a copy of the sample project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const lp = require('../vscode/lib/cli.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'vscode');

function sampleCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-vscode-'));
  fs.cpSync(path.join(ROOT, 'samples', 'bank-legacy'), dir, { recursive: true });
  return dir;
}
const env = { LP_AI: 'off', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '' };
const cli = lp.resolveCli({ extensionDir: EXT });

test('resolves the CLI from the checkout the extension sits in', () => {
  assert.equal(cli.command, 'node');
  assert.equal(cli.args.at(-1), path.join(ROOT, 'bin', 'legacypilot.js'));
  assert.deepEqual(lp.resolveCli({ cliPath: '/x/lp.js', nodePath: '/n/node', extensionDir: EXT }).args.at(-1), '/x/lp.js');
  assert.equal(lp.resolveCli({ extensionDir: os.tmpdir(), pathEnv: '' }).missing, true);
  // A global npm install, Windows layout (<prefix>/node_modules) and Unix layout (<prefix>/lib/node_modules).
  for (const layout of [['node_modules'], ['lib', 'node_modules']]) {
    const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-npm-'));
    const bin = path.join(prefix, ...layout, 'legacypilot', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'legacypilot.js'), '');
    const shimDir = layout.length === 1 ? prefix : path.join(prefix, 'bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const found = lp.resolveCli({ extensionDir: os.tmpdir(), pathEnv: ['/nowhere', shimDir].join(path.delimiter) });
    assert.equal(found.command, 'node');
    assert.equal(found.args.at(-1), path.join(bin, 'legacypilot.js'));
  }
});

test('check output becomes 0-based diagnostics per file', async () => {
  const dir = sampleCopy();
  const res = await lp.runCli(cli, dir, ['check'], { env });
  assert.ok(res.json, res.stderr);
  const grouped = lp.groupDiagnostics(res.json);
  const intcalc = grouped['cobol/src/INTCALC.cbl'];
  assert.ok(intcalc?.length, 'INTCALC has GO TO hints');
  const d = intcalc[0];
  assert.equal(d.severity, 3);
  assert.equal(d.code, 'GOTO');
  assert.equal(d.line, res.json.diagnostics.find((x) => x.file === 'cobol/src/INTCALC.cbl').line - 1);
});

test('verify through stdin: a refactor passes, a behaviour change fails', async () => {
  const dir = sampleCopy();
  const file = 'cobol/src/INTCALC.cbl';
  const src = fs.readFileSync(path.join(dir, file), 'latin1');

  const same = await lp.runCli(cli, dir, ['verify', file, '-'], { env, input: src });
  assert.equal(same.json.changed, false);

  const broken = src.replace('VALUE 1000.00', 'VALUE 2000.00');
  assert.notEqual(broken, src);
  const res = await lp.runCli(cli, dir, ['verify', file, '-', '--diff'], { env, input: broken });
  assert.equal(res.code, 1);
  assert.equal(res.json.passed, false);
  assert.ok(lp.failsValidation(res.json.validation, res.json.intent));
  const lines = lp.validationLines(res.json.validation, res.json.intent);
  assert.ok(lines.some(([s, t]) => s === 'bad' && /Results change/.test(t)), JSON.stringify(lines));
  assert.ok(lines.some(([, t]) => /MTHEND/.test(t)), 'impact names the caller');
  assert.match(res.json.diff, /2000\.00/);
});

test('test generation and runs render as tables', async () => {
  const dir = sampleCopy();
  const gen = await lp.runCli(cli, dir, ['test', 'gen', 'cobol/src/INTCALC.cbl'], { env });
  assert.match(lp.testsMarkdown(gen.json), /\| INTCALC \| 21 \| 100% \|/);
  const run = await lp.runCli(cli, dir, ['test', 'run'], { env });
  assert.equal(run.code, 0);
  assert.match(lp.runMarkdown(run.json), /all suites pass[\s\S]*21 \/ 21/);
});

test('proposal summary lists the validation checks', () => {
  const md = lp.proposalMarkdown({
    file: 'cobol/src/INTCALC.cbl', intent: 'refactor', summary: 'Merged two WHEN branches.',
    validation: { syntax: { ok: true }, behaviour: { equivalent: true, total: 21 }, impact: { direct: ['MTHEND'] } },
  });
  assert.match(md, /✓ Syntax and column rules pass/);
  assert.match(md, /✓ Same results on all 21 generated cases/);
  assert.match(md, /Also affects MTHEND/);
});

test('a CLI that cannot start gives a clear message', async () => {
  await assert.rejects(lp.runCli({ command: 'legacypilot-does-not-exist', args: [] }, os.tmpdir(), ['info']), /legacypilot\.cliPath/);
});

test('instructions reach the CLI as one argument, never through a shell', async () => {
  const dir = sampleCopy();
  const tricky = 'merge "branches" & echo pwned > owned.txt | %PATH% $(whoami)';
  const res = await lp.runCli(cli, dir, ['search', tricky], { env });
  assert.ok(res.json !== null || res.code !== null);
  assert.equal(fs.existsSync(path.join(dir, 'owned.txt')), false);
});

test('cancelling stops the CLI', async () => {
  const dir = sampleCopy();
  const ac = new AbortController();
  const p = lp.runCli(cli, dir, ['test', 'gen', '--all'], { env, signal: ac.signal });
  ac.abort();
  const res = await p;
  assert.equal(res.aborted, true);
});

test('the manifest only declares commands the extension registers', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8'));
  const src = fs.readFileSync(path.join(EXT, 'extension.js'), 'utf8');
  const registered = [...src.matchAll(/cmd\('([\w.]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(pkg.contributes.commands.map((c) => c.command).sort(), registered);
  for (const l of pkg.contributes.languages) if (l.configuration) assert.ok(fs.existsSync(path.join(EXT, l.configuration)), l.configuration);
  for (const g of pkg.contributes.grammars) assert.ok(fs.existsSync(path.join(EXT, g.path)), g.path);
});
