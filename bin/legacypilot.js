#!/usr/bin/env node
// LegacyPilot command line: the web IDE's analysis, test and validation
// engines (and Claude or Gemini, when connected) on a folder of COBOL and FORTRAN.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setColor, colorDefault, c, mark } from '../cli/term.js';
import { CliError, openFolder, loadEnvironment } from '../cli/local.js';
import * as cmd from '../cli/commands.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const OPTIONS = {
  dir: { type: 'string', short: 'C' },
  json: { type: 'boolean' },
  'no-color': { type: 'boolean' },
  markdown: { type: 'boolean' },
  effort: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  lines: { type: 'string', short: 'l' },
  file: { type: 'string', short: 'f' },
  format: { type: 'string' },
  strict: { type: 'boolean' },
  regex: { type: 'boolean' },
  'case-sensitive': { type: 'boolean' },
  all: { type: 'boolean' },
  review: { type: 'boolean' },
  junit: { type: 'string' },
  write: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  force: { type: 'boolean' },
  intent: { type: 'string' },
  base: { type: 'string' },
  diff: { type: 'boolean' },
  port: { type: 'string' },
};

// usage, summary, options, examples
const HELP = {
  info: ['info', 'Project summary: files, programs, copybooks, saved suites, gfortran and AI status.', [], ['legacypilot info', 'legacypilot info -C ../payroll --json']],
  languages: ['languages', 'Supported languages and file extensions.', [], []],
  check: ['check [file...]', 'Static analysis and compiler checks for the whole project or the given files. Exits with 1 when errors are found.',
    [['--format <f>', 'text (default), json, or github for GitHub Actions annotations'], ['--strict', 'Also exit with 1 on warnings']],
    ['legacypilot check', 'legacypilot check INTCALC.cbl --strict', 'legacypilot check --format github']],
  graph: ['graph', 'Which programs call which, the copybooks they copy and the files they read or write.',
    [['--format <f>', 'text (default), json, dot (Graphviz) or mermaid']], ['legacypilot graph', 'legacypilot graph --format mermaid > docs/map.md']],
  layout: ['layout <file|program|record>', 'Byte layout of COBOL records: level, PICTURE, usage, offset and size of every field.', [], ['legacypilot layout ACCOUNT-RECORD', 'legacypilot layout cobol/copybooks/ACCTREC.cpy']],
  refs: ['refs <name>', 'Every definition, read and write of a data item, paragraph or procedure.', [['-f, --file <file>', 'Resolve the name in this file first']], ['legacypilot refs ACCT-BALANCE']],
  impact: ['impact <file>', 'Programs and units affected if <file> changes, directly and through callers.', [], ['legacypilot impact ACCTREC.cpy']],
  find: ['find <text>', 'Search every file. Exits with 1 when nothing matches.', [['--regex', 'Treat the text as a regular expression'], ['--case-sensitive', 'Match case']], ['legacypilot find "PERFORM 2000"', 'legacypilot find --regex "GO TO \\w+"']],
  explain: ['explain <file> [focus]', 'Explain a program, or a line range, in business terms with file:line references. Uses the AI when connected, the built-in analysis otherwise.',
    [['-l, --lines <a-b>', 'Explain only these lines'], ['--markdown', 'Print Markdown instead of formatted text']],
    ['legacypilot explain INTCALC.cbl', 'legacypilot explain INTCALC.cbl --lines 40-58', 'legacypilot explain MTHEND "fee handling" > MTHEND.md']],
  ask: ['ask "<question>"', 'One question about the code, answered by the AI with the project\'s files, copybooks and analysis.',
    [['-f, --file <file>', 'The file in focus'], ['-l, --lines <a-b>', 'Lines in focus'], ['--effort <level>', 'low, medium or high (default: low on Gemini, medium on Claude)']],
    ['legacypilot ask "Where is the overdraft fee computed?"', 'legacypilot ask "Can WS-INT-AMOUNT overflow?" -f INTCALC.cbl']],
  chat: ['chat', 'Interactive session: questions with history, every slash command, and change review in the terminal.',
    [['-f, --file <file>', 'Start with a file in focus'], ['-l, --lines <a-b>', 'Start with lines in focus']], ['legacypilot chat -f INTCALC.cbl']],
  edit: ['edit <file> "<instruction>"', 'The AI proposes a change. LegacyPilot checks syntax and columns, compiles FORTRAN, compares behaviour on generated cases and lists affected programs. You see the diff and accept or reject it.',
    [['-l, --lines <a-b>', 'Focus the change on these lines'], ['-y, --yes', 'Apply changes that pass validation without asking'], ['--force', 'With --yes, also apply changes that fail validation'], ['--json', 'Print the proposal and its diff; nothing is written']],
    ['legacypilot edit INTCALC.cbl "add a 0.0075 bonus tier for balances of 50,000.00 or more"', 'legacypilot edit amort.f "replace the GO TO loop with DO WHILE" --yes']],
  verify: ['verify <file> [<changed-file> | -]', 'Check a changed version of <file>: syntax and column rules, compiler, results on generated boundary cases compared with the current code, and impact. Exits with 1 when the check fails, which makes it a CI gate for behaviour-preserving changes.',
    [['--base <git-ref>', 'Compare the working copy with the version at this git revision'], ['--intent <i>', 'refactor (default: results must not change), behavior_change, fix or new_code'], ['--diff', 'Also print the diff']],
    ['legacypilot verify INTCALC.cbl INTCALC.new.cbl', 'legacypilot verify cobol/src/INTCALC.cbl --base origin/main', 'legacypilot verify INTCALC.cbl - --intent fix < INTCALC.fixed.cbl']],
  test: ['test <gen|run|list|show|driver|rm> ...', 'Regression suites. Cases come from boundary values of every comparison, condition names and PICTURE limits; expected values are the outputs of the current code. Suites are saved in .legacypilot/ in the same format as the web IDE, so they can be committed and run in CI.',
    [['gen <file|unit> | --all', 'Generate suites (--review: the AI checks the results against the documented rules and adds business scenarios)'],
      ['run [suite...]', 'Run saved suites; exits with 1 on any difference (--junit <file> writes a JUnit report)'],
      ['list', 'Saved suites with coverage and last result'], ['show <suite>', 'Cases and review findings'],
      ['driver <suite>', 'Print a standalone COBOL or FORTRAN driver (--write saves it under tests/)'], ['rm <suite>', 'Delete a suite']],
    ['legacypilot test gen --all', 'legacypilot test run --junit reports/legacy.xml', 'legacypilot test driver INTCALC --write']],
  run: ['run <file>', 'Run a main program: COBOL on the built-in runtime (with statement coverage), FORTRAN with gfortran, plugin languages with their own runner (the JCL example runs every step of a job). The exit code is the return code.', [], ['legacypilot run MTHEND.cbl', 'legacypilot run loanrpt.f90 --json']],
  serve: ['serve', 'Start the web IDE (same as npm start). Configuration comes from .env; see the README.', [['--port <n>', 'Port to listen on (default 8080)']], ['legacypilot serve --port 3000']],
};

const GROUPS = [
  ['Understand', ['info', 'check', 'graph', 'layout', 'refs', 'impact', 'find', 'explain', 'ask', 'chat']],
  ['Change', ['edit', 'verify']],
  ['Test and run', ['test', 'run']],
  ['Other', ['languages', 'serve', 'help']],
];

function mainHelp() {
  const line = (u, d) => `  ${u.padEnd(34)}${c.dim(d)}`;
  const out = [`${c.bold('LegacyPilot')} ${VERSION}: an assistant for COBOL and FORTRAN codebases`, '', `Usage: ${c.bold('legacypilot')} <command> [arguments] [options]`, ''];
  for (const [title, names] of GROUPS) {
    out.push(c.bold(title));
    for (const n of names) out.push(n === 'help' ? line('help [command]', 'Help for a command') : line(HELP[n][0], HELP[n][1].split('. ')[0].replace(/\.$/, '')));
    out.push('');
  }
  out.push(c.bold('Options'),
    line('-C, --dir <path>', 'Project folder (default: the current folder)'),
    line('--json', 'Machine-readable output'),
    line('--no-color', 'Plain output (also NO_COLOR=1)'),
    line('-h, --help', 'Help for a command'),
    line('-v, --version', 'Version'),
    '',
    `AI features (ask, chat, edit, explain with AI) need Claude (${c.bold('ant auth login')} or ${c.bold('ANTHROPIC_API_KEY')}) or Gemini (${c.bold('GEMINI_API_KEY')}; ${c.bold('LP_AI_PROVIDER')} picks one).`,
    'Everything else runs locally on the built-in engines. Exit codes: 0 ok, 1 problems found, 2 usage error.');
  return out.join('\n');
}

function commandHelp(name) {
  const h = HELP[name];
  if (!h) return null;
  const [usage, text, options, examples] = h;
  const out = [`Usage: ${c.bold(`legacypilot ${usage}`)}`, '', text];
  if (options.length) { out.push('', c.bold('Options')); for (const [o, d] of options) out.push(`  ${o.padEnd(26)}${c.dim(d)}`); }
  out.push('', c.dim('Common options: -C/--dir <path>, --json, --no-color'));
  if (examples.length) { out.push('', c.bold('Examples')); for (const e of examples) out.push(`  ${e}`); }
  return out.join('\n');
}

async function flushAndExit(code) {
  await new Promise((r) => process.stdout.write('', r));
  await new Promise((r) => process.stderr.write('', r));
  process.exit(code);
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(`${e.message.replace(/\. To specify a positional argument.*$/s, '')}\nSee: legacypilot help`, 2);
  }
  const opts = parsed.values;
  const [name, ...args] = parsed.positionals;
  setColor(!opts['no-color'] && !opts.json && colorDefault(process.stdout));
  if (opts.version) { process.stdout.write(`${VERSION}\n`); return 0; }
  if (!name || name === 'help') {
    const topic = name === 'help' ? args[0] : null;
    const text = topic ? commandHelp(topic) : mainHelp();
    if (!text) throw new CliError(`No help for "${topic}". Commands: ${Object.keys(HELP).join(', ')}`, 2);
    process.stdout.write(`${text}\n`);
    return 0;
  }
  if (opts.help) {
    const text = commandHelp(name);
    if (!text) throw new CliError(`Unknown command "${name}". See: legacypilot help`, 2);
    process.stdout.write(`${text}\n`);
    return 0;
  }
  if (!HELP[name]) throw new CliError(`Unknown command "${name}". See: legacypilot help`, 2);
  if (opts.effort && !['low', 'medium', 'high'].includes(opts.effort)) throw new CliError('--effort is low, medium or high', 2);

  if (name === 'serve') {
    if (opts.port) process.env.PORT = opts.port;
    process.removeAllListeners('warning');
    process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') process.stderr.write(`${w.name}: ${w.message}\n`); });
    await import('../server/index.js');
    return null; // the server keeps the process alive and exits on SIGINT/SIGTERM
  }

  const ui = cmd.createUi(opts);
  if (name === 'languages') { await loadEnvironment(); return cmd.languages(null, opts, ui); }
  const ctx = await openFolder(opts.dir, { effort: opts.effort });
  if (!ctx.sources().length && !['info', 'test'].includes(name)) ui.err(`${mark.warn()} No source files of a supported language in ${ctx.root}`);
  switch (name) {
    case 'info': return cmd.info(ctx, opts, ui);
    case 'check': return cmd.check(ctx, args, opts, ui);
    case 'graph': return cmd.graph(ctx, opts, ui);
    case 'find': return cmd.find(ctx, args, opts, ui);
    case 'layout': case 'refs': case 'impact': return cmd.builtin(name, ctx, args, opts, ui);
    case 'explain': return cmd.explain(ctx, args, opts, ui);
    case 'ask': return cmd.ask(ctx, args, opts, ui);
    case 'chat': return cmd.chat(ctx, opts, ui);
    case 'edit': return cmd.edit(ctx, args, opts, ui);
    case 'verify': return cmd.verify(ctx, args, opts, ui);
    case 'test': return cmd.test(ctx, args, opts, ui);
    case 'run': return cmd.run(ctx, args, opts, ui);
    default: throw new CliError(`Unknown command "${name}"`, 2);
  }
}

main(process.argv.slice(2)).then(
  (code) => { if (code !== null) return flushAndExit(code ?? 0); return undefined; },
  (e) => {
    if (e instanceof CliError) process.stderr.write(`${mark.bad()} ${e.message}\n`);
    else process.stderr.write(`${mark.bad()} ${e?.stack || e}\n`);
    return flushAndExit(e?.exitCode || 1);
  },
);
