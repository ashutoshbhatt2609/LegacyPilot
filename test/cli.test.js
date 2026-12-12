// The legacypilot CLI end to end, without Claude: each command runs in a child
// process on a throw-away copy of the sample project, and the interactive
// session runs in-process with injected streams.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { copySample, runCli } from './helpers.js';

process.env.LP_AI = 'off';
delete process.env.LP_PLUGINS;

let dir;
let cand;
const C = () => ['-C', dir];
const JCL = { LP_PLUGINS: 'examples/plugins/jcl/plugin.js' };

/** Replace text in a project file; returns a function that restores it. */
function change(rel, from, to) {
  const f = path.join(dir, rel);
  const text = fs.readFileSync(f, 'utf8');
  assert.ok(text.includes(from), `${rel} contains ${from}`);
  fs.writeFileSync(f, text.replace(from, to));
  return () => fs.writeFileSync(f, text);
}

const WHEN_BRANCHES = '               WHEN ACCT-LOAN\n                   MOVE ZERO TO WS-TIER-BONUS\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const WHEN_MERGED = '               WHEN ACCT-LOAN\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';

before(() => {
  dir = copySample();
  cand = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-cand-'));
  const src = fs.readFileSync(path.join(dir, 'cobol/src/INTCALC.cbl'), 'utf8');
  fs.writeFileSync(path.join(cand, 'refactor.cbl'), src.replace(WHEN_BRANCHES, WHEN_MERGED));
  fs.writeFileSync(path.join(cand, 'rate.cbl'), src.replace('MOVE 0.0050 TO WS-TIER-BONUS', 'MOVE 0.0060 TO WS-TIER-BONUS'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cand, { recursive: true, force: true });
});

test('help lists the commands and usage errors exit with 2', async () => {
  const h = await runCli(['help']);
  assert.equal(h.code, 0);
  for (const cmd of ['check', 'graph', 'explain', 'edit', 'verify', 'test', 'run']) assert.match(h.stdout, new RegExp(`\\b${cmd}\\b`));
  const v = await runCli(['help', 'verify']);
  assert.equal(v.code, 0);
  assert.match(v.stdout, /--base <git-ref>/);
  assert.equal((await runCli(['frobnicate'])).code, 2);
  assert.equal((await runCli(['verify', ...C(), 'cobol/src/INTCALC.cbl', path.join(cand, 'refactor.cbl'), '--intent', 'tidy'])).code, 2);
  assert.equal((await runCli(['run', ...C(), 'NOSUCHPROG'])).code, 2);
});

test('info reports the project as JSON', async () => {
  const r = await runCli(['info', ...C(), '--json']);
  assert.equal(r.code, 0, r.stderr);
  const info = JSON.parse(r.stdout);
  assert.equal(info.programs, 4);
  assert.equal(info.copybooks, 3);
  assert.equal(info.suites, 0);
  assert.deepEqual([info.ai.enabled, info.ai.connected], [false, false]);
});

test('check exits with 1 on errors and writes GitHub annotations', async () => {
  const clean = await runCli(['check', ...C()]);
  assert.equal(clean.code, 0, clean.stdout);
  const restore = change('cobol/src/INTCALC.cbl', 'MOVE 0.0025 TO WS-TIER-BONUS', 'MOVE 0.0025 TO WS-TIER-BONUX');
  try {
    const gh = await runCli(['check', ...C(), '--format', 'github']);
    assert.equal(gh.code, 1);
    assert.match(gh.stdout, /^::error file=cobol\/src\/INTCALC\.cbl,line=50,col=35,title=UNDEFINED::WS-TIER-BONUX is not defined/m);
    const js = await runCli(['check', ...C(), 'cobol/src/INTCALC.cbl', '--format', 'json']);
    assert.equal(js.code, 1);
    const report = JSON.parse(js.stdout);
    assert.equal(report.errors, 1);
    assert.equal(report.diagnostics.find((d) => d.severity === 'error').code, 'UNDEFINED');
  } finally { restore(); }
});

test('graph renders JSON and Mermaid', async () => {
  const js = await runCli(['graph', ...C(), '--format', 'json']);
  assert.equal(js.code, 0, js.stderr);
  const g = JSON.parse(js.stdout);
  assert.ok(g.edges.some((e) => e.from === 'cobol:MTHEND' && e.to === 'cobol:INTCALC' && e.kind === 'calls'));
  assert.ok(g.edges.some((e) => e.from === 'cobol:MTHEND' && e.to === 'copy:ACCTREC' && e.kind === 'includes'));
  const mm = await runCli(['graph', ...C(), '--format', 'mermaid']);
  assert.equal(mm.code, 0);
  assert.match(mm.stdout, /^flowchart LR$/m);
  assert.match(mm.stdout, /INTCALC/);
  assert.equal((await runCli(['graph', ...C(), '--format', 'svg'])).code, 2);
});

test('find exits with 1 when nothing matches', async () => {
  const hit = await runCli(['find', ...C(), 'PERFORM 2000']);
  assert.equal(hit.code, 0);
  assert.match(hit.stdout, /INTCALC\.cbl/);
  assert.equal((await runCli(['find', ...C(), 'ZZZ-NOT-IN-THE-CODE'])).code, 1);
});

test('run executes a main program on the COBOL runtime', async () => {
  const r = await runCli(['run', ...C(), 'MTHEND.cbl']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /TOTAL FEES/);
  const js = await runCli(['run', ...C(), 'MTHEND.cbl', '--json']);
  const out = JSON.parse(js.stdout);
  assert.equal(out.status, 'ok');
  assert.equal(out.returnCode, 0);
});

test('suites: generate, run with a JUnit report, and catch a behaviour change', async () => {
  const gen = await runCli(['test', 'gen', ...C(), 'cobol/src/FEECALC.cbl']);
  assert.equal(gen.code, 0, gen.stderr);
  assert.ok(fs.readdirSync(path.join(dir, '.legacypilot')).includes('suite-cobol-FEECALC.json'));
  const junit = path.join(dir, 'reports', 'legacy.xml');
  const ok = await runCli(['test', 'run', ...C(), '--junit', junit]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const xml = fs.readFileSync(junit, 'utf8');
  assert.match(xml, /<testsuites[^>]*failures="0"/);
  const restore = change('cobol/src/FEECALC.cbl', 'VALUE 5.00.', 'VALUE 6.00.');
  try {
    const bad = await runCli(['test', 'run', ...C(), '--json']);
    assert.equal(bad.code, 1);
    const res = JSON.parse(bad.stdout);
    assert.equal(res.passed, false);
    const diffs = res.suites[0].cases.flatMap((x) => x.diffs || []);
    assert.ok(diffs.length > 0);
    assert.ok(diffs.every((d) => d.expected !== d.actual));
  } finally { restore(); }
  const list = await runCli(['test', 'list', ...C(), '--json']);
  assert.equal(JSON.parse(list.stdout)[0].unit, 'FEECALC');
});

test('verify passes a refactor and stops one that changes results', async () => {
  const ok = await runCli(['verify', ...C(), 'cobol/src/INTCALC.cbl', path.join(cand, 'refactor.cbl')]);
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /Same results on all \d+ generated cases/);
  const bad = await runCli(['verify', ...C(), 'cobol/src/INTCALC.cbl', path.join(cand, 'rate.cbl')]);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /Results change in 3 of \d+ cases/);
  const intended = await runCli(['verify', ...C(), 'cobol/src/INTCALC.cbl', path.join(cand, 'rate.cbl'), '--intent', 'behavior_change']);
  assert.equal(intended.code, 0, intended.stdout);
  // the candidate can also come from stdin
  const piped = await runCli(['verify', ...C(), 'cobol/src/INTCALC.cbl', '-', '--json'], { input: fs.readFileSync(path.join(cand, 'refactor.cbl'), 'utf8') });
  assert.equal(piped.code, 0, piped.stderr);
  const v = JSON.parse(piped.stdout);
  assert.equal(v.passed, true);
  assert.equal(v.validation.behaviour.equivalent, true);
  assert.deepEqual(v.validation.impact.direct, ['cobol/src/MTHEND.cbl']);
});

test('commands that need Claude say so; explain falls back to static analysis', async () => {
  const ask = await runCli(['ask', ...C(), 'Where is the overdraft fee computed?']);
  assert.equal(ask.code, 1);
  assert.match(ask.stderr, /needs Claude/);
  const ex = await runCli(['explain', ...C(), 'INTCALC.cbl']);
  assert.equal(ex.code, 0, ex.stderr);
  assert.match(ex.stdout, /INTCALC/);
  assert.match(ex.stdout, /MTHEND/);
});

test('the JCL plugin loads from LP_PLUGINS and runs the month-end job', async () => {
  const langs = await runCli(['languages'], { env: JCL });
  assert.equal(langs.code, 0);
  assert.match(langs.stdout, /JCL\s+jcl\s+\.jcl\s+plugin/);
  const job = await runCli(['run', ...C(), 'MTHENDJ'], { env: JCL });
  assert.equal(job.code, 0, job.stdout + job.stderr);
  assert.match(job.stdout, /POSTING\s+MTHEND\s+0000/);
  assert.match(job.stdout, /Highest return code 0000/);
  const missing = await runCli(['languages'], { env: { LP_PLUGINS: 'plugins/does-not-exist.js' } });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /not found/);
});

test('chat: an interactive session with slash commands', async () => {
  const { openFolder } = await import('../cli/local.js');
  const { createUi, chat } = await import('../cli/commands.js');
  const ctx = await openFolder(dir);
  const out = new PassThrough();
  const err = new PassThrough();
  let text = '';
  out.setEncoding('utf8').on('data', (d) => { text += d; });
  err.setEncoding('utf8').on('data', (d) => { text += d; });
  const input = new PassThrough();
  const ui = createUi({}, { stdout: out, stderr: err });
  const session = chat(ctx, {}, ui, { input, output: out, terminal: false });
  const prompts = () => (text.match(/❯/g) || []).length;
  const send = async (line) => {
    const n = prompts();
    input.write(`${line}\n`);
    for (let i = 0; i < 400 && prompts() <= n; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(prompts() > n, `no prompt after ${line}`);
  };
  await send('/files');
  assert.match(text, /cobol\/src\/INTCALC\.cbl/);
  await send('/open INTCALC.cbl');
  assert.match(text, /In focus: cobol\/src\/INTCALC\.cbl/);
  assert.match(text, /INTCALC\.cbl ❯/);
  await send('/impact');
  assert.match(text, /MTHEND\.cbl/);
  await send('/check');
  assert.match(text, /GOTO/);
  await send('Where is the overdraft fee computed?');
  assert.match(text, /Claude is not connected/);
  input.write('/exit\n');
  assert.equal(await session, 0);
});
