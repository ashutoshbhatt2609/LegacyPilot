// Language plugins: the registry contract and the JCL example plugin working
// with the COBOL and FORTRAN engines on a copy of the sample project.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerLanguage, loadPlugins, languageFor, listLanguages, DATA_EXTENSIONS } from '../server/languages/index.js';
import { Workspace } from '../server/workspace.js';
import { validateCandidate } from '../server/ai/edits.js';
import { gfortran } from '../server/languages/fortran/testgen.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let ws;
let jcl;
let hasGfortran = false;

before(async () => {
  [jcl] = await loadPlugins('examples/plugins/jcl/plugin.js', ROOT);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-plugin-'));
  fs.cpSync(path.join(ROOT, 'samples/bank-legacy'), dir, { recursive: true });
  ws = await new Workspace(dir, { compilerChecks: false }).load();
  hasGfortran = !!(await gfortran().catch(() => null));
});

const fake = (over = {}) => ({
  id: 'toy', name: 'Toy', extensions: ['.toy'], grammar: { tokenizer: { root: [] } }, comment: '#', promptGuide: '',
  ...Object.fromEntries(['kindOf', 'analyze', 'diagnostics', 'validateText', 'hover', 'definition', 'references', 'completions', 'outline', 'facts', 'testTargets', 'generateTests', 'runTests', 'equivalence', 'runProgram'].map((k) => [k, () => null])),
  ...over,
});

test('the registry rejects incomplete or conflicting plugins', () => {
  assert.throws(() => registerLanguage(fake({ hover: undefined })), /missing: hover/);
  assert.throws(() => registerLanguage(fake({ outline: 'nope' })), /must be functions: outline/);
  assert.throws(() => registerLanguage(fake({ id: 'Bad Id' })), /lowercase/);
  assert.throws(() => registerLanguage(fake({ id: 'cobol' })), /already registered/);
  assert.throws(() => registerLanguage(fake({ extensions: ['.cbl'] })), /already belongs to COBOL/);
  assert.throws(() => registerLanguage(fake({ extensions: ['toy'] })), /extensions must look like/);
});

test('a loaded plugin owns its extension and gets defaults for optional members', async () => {
  assert.equal(jcl.id, 'jcl');
  assert.equal(languageFor('jcl/MTHEND.jcl'), jcl);
  assert.ok(!DATA_EXTENSIONS.includes('.jcl'));
  assert.deepEqual(jcl.layouts(), []);
  assert.equal(typeof jcl.renderDriver, 'function');
  const listed = listLanguages().find((l) => l.id === 'jcl');
  assert.equal(listed.builtIn, false);
  assert.equal(listed.editor.rulers[0], 71);
  assert.deepEqual(await loadPlugins('examples/plugins/jcl/plugin.js', ROOT), [], 'loading twice is a no-op');
  await assert.rejects(loadPlugins('examples/plugins/missing.js', ROOT), /not found/);
});

test('the sample job parses cleanly and links to the programs it runs', () => {
  assert.deepEqual(jcl.diagnostics(ws, 'jcl/MTHEND.jcl'), []);
  const m = ws.model('jcl/MTHEND.jcl');
  assert.equal(m.job.name, 'MTHENDJ');
  assert.deepEqual(m.steps.map((s) => [s.name, s.pgm]), [['CLEANUP', 'IEFBR14'], ['POSTING', 'MTHEND'], ['LOANRPT', 'LOANRPT']]);
  assert.equal(m.job.kw.get('NOTIFY'), '&SYSUID', 'continued operands are joined');
  const g = ws.graph();
  const runs = g.edges.filter((e) => e.from === 'jcl:MTHENDJ' && e.kind === 'runs').map((e) => e.to);
  assert.deepEqual(runs.sort(), ['cobol:MTHEND', 'f:LOANRPT', 'jcl-pgm:IEFBR14']);
  assert.ok(ws.impact('cobol/src/INTCALC.cbl').transitive.includes('jcl/MTHEND.jcl'), 'a subprogram change reaches the job through MTHEND');
  assert.ok(ws.impact('cobol/src/MTHEND.cbl').direct.includes('jcl/MTHEND.jcl'));
});

test('editor services cross into COBOL', () => {
  const text = ws.read('jcl/MTHEND.jcl').split('\n');
  const at = (needle) => { const i = text.findIndex((l) => l.includes(needle)); return { line: i + 1, col: text[i].indexOf(needle) + 1 }; };
  const pgm = at('PGM=MTHEND');
  assert.match(jcl.hover(ws, 'jcl/MTHEND.jcl', pgm.line, pgm.col + 5), /COBOL program in `cobol\/src\/MTHEND\.cbl`[\s\S]*Calls FEECALC and INTCALC/);
  assert.deepEqual(jcl.definition(ws, 'jcl/MTHEND.jcl', pgm.line, pgm.col + 5).map((d) => d.file), ['cobol/src/MTHEND.cbl']);
  const dd = at('//ACCTIN');
  const sel = jcl.definition(ws, 'jcl/MTHEND.jcl', dd.line, 4);
  assert.equal(sel[0].file, 'cobol/src/MTHEND.cbl', 'a DD name leads to the SELECT that opens it');
  assert.match(jcl.hover(ws, 'jcl/MTHEND.jcl', dd.line, 4), /SELECT ACCT-IN[\s\S]*data\/ACCTIN\.DAT/);
  const cond = at('LT,POSTING');
  assert.match(jcl.hover(ws, 'jcl/MTHEND.jcl', cond.line, 4), /Step \*\*LOANRPT\*\* runs LOANRPT[\s\S]*Skipped when POSTING returns more than 4/);
  assert.match(jcl.hover(ws, 'jcl/MTHEND.jcl', cond.line, cond.col + 4), /Step \*\*POSTING\*\* runs MTHEND/, 'a step named in COND');
  assert.ok(jcl.references(ws, 'jcl/MTHEND.jcl', cond.line, cond.col + 4).length >= 2);
  assert.equal(jcl.outline(ws, 'jcl/MTHEND.jcl')[0].children.length, 3);
});

test('JCL rules are checked', () => {
  const d = (text) => jcl.validateText(ws, 'jcl/MTHEND.jcl', text).map((x) => x.code);
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=IEFBR14,\n//S2 EXEC PGM=IEFBR14\n').includes('JCL_CONT'));
  assert.ok(d('//J1 JOB 1,CLASS=A\n//   MSGCLASS=X\n').includes('JCL_CONT_MISSING'));
  assert.ok(d('//J1 JOB 1\n//IN DD DSN=A.B,DISP=SHR\n').includes('JCL_DD_ORPHAN'));
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=IEFBR14\n//S1 EXEC PGM=IEFBR14\n').includes('JCL_DUP_STEP'));
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=IEFBR14,COND=(4,LT,NOPE)\n').includes('JCL_COND_STEP'));
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=IEFBR14,COND=(4,XX)\n').includes('JCL_COND'));
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=MTHEND\n//OUT DD DSN=A.B\n').includes('JCL_DISP'));
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=MTHEND\n').includes('JCL_DD_MISSING'), 'MTHEND opens ACCTIN');
  assert.ok(d('//J1 JOB 1\n//S1 EXEC PGM=PAYROLL\n').includes('JCL_PGM_EXTERNAL'));
  assert.ok(d(`//J1 JOB 1\n//S1 EXEC PGM=IEFBR14${' '.repeat(50)}X\n`).includes('JCL_COL72'));
  assert.ok(d('//1BAD JOB 1\n').includes('JCL_NAME'));
});

test('the job runs its steps in order and applies COND', async () => {
  const r = await jcl.runProgram(ws, 'jcl/MTHEND.jcl');
  assert.equal(r.status, 'ok');
  assert.equal(r.returnCode, 0);
  assert.match(r.stdout, /CLEANUP\s+IEFBR14\s+-\s+not run: system utility/);
  assert.match(r.stdout, /POSTING\s+MTHEND\s+0000/);
  assert.match(r.stdout, /TOTAL FEES {7}: {8}204\.00/);
  if (hasGfortran) assert.match(r.stdout, /LOANRPT\s+LOANRPT\s+0000[\s\S]*PAYMENT/);
  else assert.match(r.stdout, /LOANRPT\s+LOANRPT\s+-\s+not run/);

  const skip = ws.read('jcl/MTHEND.jcl').replace('COND=(4,LT,POSTING)', 'COND=(0,LE,POSTING)');
  const v = await validateCandidate(ws, 'jcl/MTHEND.jcl', ws.read('jcl/MTHEND.jcl'), skip);
  assert.equal(v.syntax.ok, true);
  if (hasGfortran) {
    assert.equal(v.behaviour.equivalent, false, 'LOANRPT is now skipped');
    assert.match(JSON.stringify(v.behaviour.mismatches), /FLUSH\s+skipped: COND \(0,LE,POSTING\) is true, return code 0/);
  }
});

test('a job suite is a golden master of the job log', async () => {
  const [target] = jcl.testTargets(ws, 'jcl/MTHEND.jcl');
  assert.equal(target.callable, true);
  const suite = await jcl.generateTests(ws, 'jcl/MTHEND.jcl', target.unit);
  assert.equal(suite.cases.length, 1);
  const same = await jcl.runTests(ws, suite);
  assert.equal(same.failed, 0);
  // a behaviour change in a program the job runs shows up in the job log
  const fee = ws.read('cobol/src/FEECALC.cbl');
  const changed = fee.replace('VALUE 5.00.', 'VALUE 6.00.'); // savings low-balance fee
  assert.notEqual(changed, fee);
  await ws.write('cobol/src/FEECALC.cbl', changed);
  const after = await jcl.runTests(ws, suite);
  await ws.write('cobol/src/FEECALC.cbl', fee);
  assert.equal(after.failed, 1);
  assert.ok(after.cases[0].diffs.some((d) => /TOTAL FEES/.test(d.actual)));
});
