// Launches an isolated VS Code (its own profile and extensions folder, so
// your normal VS Code is untouched) with the extension loaded, the sample
// project open and the CLI talking to a local mock of the Claude API, then
// runs test/suite.js inside it.
//   node vscode/test/run-integration.mjs [path-to-Code-executable]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockClaude, toolResults } from '../../test/mock-claude.js';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.dirname(EXT);

function findCode() {
  if (process.argv[2]) return process.argv[2];
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'), 'C:\\Program Files\\Microsoft VS Code\\Code.exe']
    : process.platform === 'darwin' ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron'] : ['/usr/share/code/code', '/usr/bin/code'];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('VS Code not found; pass the path to its executable.');
  return found;
}

const FILE = 'cobol/src/INTCALC.cbl';
const WHEN_BRANCHES = '               WHEN ACCT-LOAN\n                   MOVE ZERO TO WS-TIER-BONUS\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const WHEN_MERGED = '               WHEN ACCT-LOAN\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-vscode-it-'));
const project = path.join(tmp, 'bank-legacy');
fs.cpSync(path.join(ROOT, 'samples', 'bank-legacy'), project, { recursive: true });
const result = path.join(tmp, 'result.json');

// A new request: the model proposes the merge; after the tool result: it summarises.
const mock = await startMockClaude((body) => !toolResults(body).length
  ? { content: [{ type: 'text', text: 'Merging the branches.' }, { type: 'tool_use', id: 'toolu_merge', name: 'propose_edit', input: { path: FILE, summary: 'Merge the two WHEN branches that set a zero tier bonus.', intent: 'refactor', edits: [{ search: WHEN_BRANCHES, replace: WHEN_MERGED }] } }] }
  : { content: [{ type: 'text', text: 'Merged; results are identical.' }] });

const env = { ...process.env, LP_AI: 'on', LP_AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: mock.url, GEMINI_API_KEY: '', LP_TEST_RESULT: result };
delete env.ELECTRON_RUN_AS_NODE;
const args = [
  `--extensionDevelopmentPath=${EXT}`,
  `--extensionTestsPath=${path.join(EXT, 'test', 'suite.js')}`,
  `--user-data-dir=${path.join(tmp, 'user')}`,
  `--extensions-dir=${path.join(tmp, 'extensions')}`,
  '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu',
  project,
];
const code = await new Promise((resolve) => {
  const child = spawn(findCode(), args, { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 240000);
  child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
});
await mock.close();

const steps = fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, 'utf8')) : [];
for (const s of steps) console.log(`${s.ok ? 'ok  ' : 'FAIL'} ${s.name}${s.ok ? '' : `\n     ${s.error.split('\n').slice(0, 4).join('\n     ')}`}`);
console.log(`\n${steps.filter((s) => s.ok).length}/${steps.length} steps passed, VS Code exit code ${code}, mock requests ${mock.requests.length}`);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(steps.length && steps.every((s) => s.ok) && code === 0 ? 0 : 1);
