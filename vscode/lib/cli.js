// The part of the extension that does not need VS Code: finding and running
// the legacypilot CLI, and turning its JSON into things the editor shows.
// Kept separate so it can be tested with plain Node.
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LANGUAGES = ['cobol', 'fortran', 'jcl'];

/**
 * The CLI to run: the configured path, else the repository this extension
 * sits in (vscode/ next to bin/), else the package installed globally with
 * `npm install -g` or `npm link` (found through PATH). Always runs the script
 * with Node directly: never through a shell, so instructions are passed as
 * plain arguments. Returns { command, args } to spawn.
 */
function resolveCli({ cliPath = '', nodePath = 'node', extensionDir, pathEnv = process.env.PATH || '' }) {
  const local = extensionDir ? path.join(extensionDir, '..', 'bin', 'legacypilot.js') : '';
  const script = cliPath || (local && fs.existsSync(local) ? local : '') || findGlobal(pathEnv);
  if (script) return { command: nodePath || 'node', args: ['--disable-warning=ExperimentalWarning', script] };
  return { command: 'legacypilot', args: [], missing: true };
}

/** bin/legacypilot.js of a global npm install, from the folders on PATH. */
function findGlobal(pathEnv) {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const rel of [['node_modules'], ['..', 'lib', 'node_modules']]) {
      const candidate = path.join(dir, ...rel, 'legacypilot', 'bin', 'legacypilot.js');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return '';
}

/**
 * Run the CLI with --json in a project folder. Resolves with
 * { code, stdout, stderr, json } and never rejects on a non-zero exit (the
 * CLI uses exit code 1 for "problems found"). Rejects if it cannot start.
 */
function runCli(cli, root, args, { input, signal, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli.command, [...cli.args, ...args, '-C', root, '--json', '--no-color'], {
      cwd: root, env: { ...process.env, NO_COLOR: '1', ...env }, windowsHide: true, shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', stop);
      reject(new Error(e.code === 'ENOENT' ? `Could not start "${cli.command}". Install the CLI (npm install -g, or npm link in a LegacyPilot checkout) or set legacypilot.cliPath and legacypilot.nodePath in Settings.` : e.message));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      let json = null;
      try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { /* not JSON: an error message */ }
      resolve({ code, stdout, stderr: stderr.trim(), json, aborted: !!signal?.aborted });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** The CLI's message for a failed run, without colour codes or stack noise. */
function errorText(res) {
  const text = (res.stderr || res.stdout || `legacypilot exited with code ${res.code}`).replace(/\x1b\[[0-9;]*m/g, '');
  return text.split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
}

const SEVERITY = { error: 0, warning: 1, info: 2, note: 2, hint: 3 };

/** `check --json` output → { [relativePath]: [{ line, col, severity(0-3), code, message }] } (0-based lines). */
function groupDiagnostics(check) {
  const out = {};
  for (const d of check?.diagnostics || []) {
    (out[d.file] ||= []).push({
      line: Math.max(0, (d.line || 1) - 1),
      col: Math.max(0, (d.col || 1) - 1),
      endCol: d.endCol ? d.endCol - 1 : null,
      severity: SEVERITY[d.severity] ?? 2,
      code: d.code || '',
      message: d.message,
    });
  }
  return out;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** A proposal's validation report as [status, text] lines; status is ok | bad | warn | info. */
function validationLines(v, intent) {
  const out = [];
  if (!v) return out;
  const s = v.syntax || {};
  if (s.ok === false) out.push(['bad', `Introduces ${plural(s.newErrors.length, 'error')}: ${s.newErrors.slice(0, 2).map((d) => `line ${d.line} ${d.message}`).join('; ')}`]);
  else if (s.ok) out.push(['ok', s.compiler ? `Compiles cleanly with ${s.compiler}` : 'Syntax and column rules pass']);
  if (s.newWarnings?.length) out.push(['warn', `${plural(s.newWarnings.length, 'new warning')}: ${s.newWarnings[0].message}`]);
  const b = v.behaviour;
  if (b?.equivalent === true) out.push(['ok', `Same results on all ${plural(b.total, 'generated case')}`]);
  else if (b?.equivalent === false && b.mismatches?.length) {
    const changed = `Results change in ${b.mismatches.length} of ${plural(b.total, 'case')}`;
    out.push(intent === 'refactor' ? ['bad', `${changed} although the change is described as a refactor`] : ['info', `${changed}, as the change intends`]);
  } else if (b?.error) out.push(['warn', b.error]);
  if (v.impact?.direct?.length) out.push(['info', `Also affects ${v.impact.direct.join(', ')}`]);
  return out;
}

/** True when a proposal must not be applied without a second look. */
function failsValidation(v, intent) {
  return validationLines(v, intent).some(([s]) => s === 'bad');
}

/** Markdown summary of a proposal for the results panel. */
function proposalMarkdown(p) {
  const icon = { ok: '✓', bad: '✗', warn: '!', info: '•' };
  const lines = validationLines(p.validation, p.intent).map(([s, t]) => `- ${icon[s]} ${t}`);
  return `### Proposed change · \`${p.file}\` · ${p.intent}\n\n${p.summary || ''}\n\n**Validation**\n\n${lines.join('\n') || '- No checks ran'}`;
}

/** Markdown for `test gen --json`. */
function testsMarkdown(gen) {
  const rows = (gen?.suites || []).map((s) => `| ${s.unit || s.key} | ${s.cases ?? s.caseCount ?? '-'} | ${s.coverage == null ? '-' : `${s.coverage}%`} |`);
  return rows.length ? `### Regression suites\n\n| Unit | Cases | Coverage |\n|---|---|---|\n${rows.join('\n')}\n\nSaved in \`.legacypilot/\`. Run them with **LegacyPilot: Run Tests**.` : 'No suite was generated for this file.';
}

/** Markdown for `test run --json`. */
function runMarkdown(run) {
  const rows = (run?.suites || []).map((s) => `| ${s.key || s.unit} | ${s.passed ?? '-'} / ${s.total ?? '-'} | ${s.ok === false || (s.failed ?? 0) > 0 ? '✗ differences' : '✓ pass'} |`);
  return `### Test run: ${run?.passed ? '✓ all suites pass' : '✗ differences found'}\n\n| Suite | Passed | Result |\n|---|---|---|\n${rows.join('\n')}`;
}

module.exports = { LANGUAGES, resolveCli, runCli, errorText, groupDiagnostics, validationLines, failsValidation, proposalMarkdown, testsMarkdown, runMarkdown };
