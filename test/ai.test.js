// The assistant end to end against a local mock of the Claude Messages API:
// the requests LegacyPilot sends, the tool loop, validation of proposed edits,
// review in the CLI and over HTTP, fallbacks, refusals and API errors. Needs no
// credentials or network; requests can only reach the mock.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { startMockClaude, toolResults, resultText } from './mock-claude.js';
import { copySample, runCli, startApp, parseSSE } from './helpers.js';
import { ClaudeProvider } from '../server/ai/provider.js';
import { aiConfig } from '../server/config.js';

const FILE = 'cobol/src/INTCALC.cbl';
const WHEN_BRANCHES = '               WHEN ACCT-LOAN\n                   MOVE ZERO TO WS-TIER-BONUS\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const WHEN_MERGED = '               WHEN ACCT-LOAN\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';

const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const proposeMerge = (id = 'toolu_merge') => toolUse(id, 'propose_edit', {
  path: FILE, summary: 'Merge the two WHEN branches that set a zero tier bonus.', intent: 'refactor', edits: [{ search: WHEN_BRANCHES, replace: WHEN_MERGED }],
});
const proposeRate = (id = 'toolu_rate', intent = 'refactor') => toolUse(id, 'propose_edit', {
  path: FILE, summary: 'Raise the top tier bonus to 0.0060.', intent,
  edits: [{ search: '                   MOVE 0.0050 TO WS-TIER-BONUS\n', replace: '                   MOVE 0.0060 TO WS-TIER-BONUS\n' }],
});

let dir;
let original;
before(() => {
  dir = copySample();
  original = fs.readFileSync(path.join(dir, FILE), 'utf8');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run fn with a mock answering `script` and the CLI environment that points at it. */
async function withMock(script, fn) {
  const mock = await startMockClaude(script);
  try {
    return await fn(mock, { LP_AI: 'on', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: mock.url });
  } finally {
    await mock.close();
    fs.writeFileSync(path.join(dir, FILE), original);
  }
}

// ----- CLI -------------------------------------------------------------------------------------

test('ask streams the answer from a well-formed request', async () => {
  await withMock([{ content: [{ type: 'thinking', thinking: 'The fee rules live in FEECALC.' }, text('The overdraft fee is computed in `cobol/src/FEECALC.cbl`.')] }], async (mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'Where is the overdraft fee computed?'], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /The overdraft fee is computed in `cobol\/src\/FEECALC\.cbl`\./);
    assert.equal(mock.requests.length, 1);
    const { url, headers, body } = mock.requests[0];
    assert.match(url, /^\/v1\/messages/);
    assert.equal(headers.authorization, 'Bearer test-key', 'only the dummy key is sent');
    assert.match(headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(body.stream, true);
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.equal(body.output_config.effort, 'medium');
    assert.equal(body.fallbacks, 'default');
    assert.deepEqual(body.cache_control, { type: 'ephemeral' });
    const names = body.tools.map((t) => t.name);
    for (const n of ['list_files', 'read_file', 'search_code', 'find_symbol', 'find_references', 'describe_data', 'get_diagnostics', 'run_tests', 'propose_edit']) assert.ok(names.includes(n), `tool ${n}`);
    assert.ok(body.tools.every((t) => t.eager_input_streaming === true));
    const prompt = body.messages.at(-1).content;
    assert.match(prompt, /<project name="lp-sample-/);
    assert.match(prompt, /<request>\nWhere is the overdraft fee computed\?\n<\/request>/);
  });
});

test('edit applies a refactor that passes validation; the model sees the report', async () => {
  await withMock([{ content: [text('Merging the branches.'), proposeMerge()] }, { content: [text('Merged; results are identical.')] }], async (mock, env) => {
    const r = await runCli(['edit', '-C', dir, FILE, 'merge the WHEN branches that set a zero bonus', '--yes'], { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Proposed change/);
    assert.match(r.stdout, /Applied to/);
    assert.ok(fs.readFileSync(path.join(dir, FILE), 'utf8').includes(WHEN_MERGED));
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].body.output_config.effort, 'high');
    const [res] = toolResults(mock.requests[1].body);
    assert.equal(res.tool_use_id, 'toolu_merge');
    assert.equal(res.is_error, undefined);
    assert.match(resultText(res), /is ready for the developer to review/);
    assert.match(resultText(res), /BEHAVIOUR: identical results on all \d+ generated cases/);
    assert.match(resultText(res), /IMPACT: also affects cobol\/src\/MTHEND\.cbl/);
  });
});

test('edit does not apply a "refactor" that changes results', async () => {
  await withMock([{ content: [proposeRate()] }, { content: [text('That changes results, so it is a behaviour change.')] }], async (mock, env) => {
    const r = await runCli(['edit', '-C', dir, FILE, 'tidy the tier table', '--yes'], { env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Not applied: the change did not pass validation/);
    assert.equal(fs.readFileSync(path.join(dir, FILE), 'utf8'), original);
    const [res] = toolResults(mock.requests[1].body);
    assert.equal(res.is_error, true);
    assert.match(resultText(res), /^VALIDATION FAILED/);
    assert.match(resultText(res), /results differ in 3 of \d+ cases although intent is "refactor"/);
  });
});

test('invalid tool input goes back to the model as an error', async () => {
  await withMock([{ content: [toolUse('toolu_bad', 'propose_edit', { path: FILE, intent: 'refactor' })] }, { content: [text('The summary was missing.')] }], async (mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'Simplify the tier logic'], { env });
    assert.equal(r.code, 0, r.stderr);
    const [res] = toolResults(mock.requests[1].body);
    assert.equal(res.is_error, true);
    assert.deepEqual(JSON.parse(resultText(res)), { INVALID_JSON: 'summary is required' });
  });
});

test('a server-side fallback keeps the answer and is reported', async () => {
  const reply = {
    content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal' } }, text('Answer from the fallback model.')],
    iterations: [{ type: 'message' }, { type: 'fallback_message' }],
  };
  await withMock([reply], async (_mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'Summarise MTHEND'], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Answer from the fallback model\./);
    assert.match(r.stderr, /claude-opus-5-5 declined; claude-opus-5 continued/);
    assert.match(r.stderr, /answered by fallback/);
  });
});

test('refusals and API errors become readable messages', async () => {
  await withMock([{ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', explanation: 'Declined by policy.' } }], async (_mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'A question'], { env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Claude declined this request: Declined by policy\./);
  });
  await withMock(() => ({ status: 401, error: { type: 'authentication_error', message: 'invalid x-api-key' } }), async (mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'A question'], { env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Claude rejected the credentials/);
    assert.equal(mock.requests.length, 1, 'authentication errors are not retried');
  });
});

// ----- HTTP API --------------------------------------------------------------------------------

test('web API: chat with tool steps, review, accept, staleness and inline completion', async () => {
  let replies = [];
  const mock = await startMockClaude(() => replies.shift() || { status: 500, error: { type: 'api_error', message: 'unexpected request' } });
  const provider = new ClaudeProvider({ ai: aiConfig({}) });
  provider._client = new Anthropic({ apiKey: 'test-key', baseURL: mock.url, maxRetries: 0 });
  const t = await startApp({ provider, env: { LP_COMPLETION_MODEL: 'claude-haiku-5-5' } });
  try {
    await t.signIn();
    assert.equal((await t.request('GET', '/api/session')).data.ai.connected, true);
    const pid = (await t.request('POST', '/api/projects', { body: { source: 'sample' } })).data.id;
    const send = async (content, context = { file: FILE }) => {
      const cid = (await t.request('POST', `/api/projects/${pid}/chats`, { body: {} })).data.id;
      const r = await t.request('POST', `/api/chats/${cid}/messages`, { body: { content, context } });
      assert.equal(r.status, 200);
      return { cid, events: parseSSE(r.text) };
    };

    // 1. a turn that reads a file, proposes a change and answers
    replies = [
      { content: [text('Let me read the tier logic.'), toolUse('toolu_read', 'read_file', { path: FILE, start_line: 40, end_line: 55 })] },
      { content: [proposeMerge()] },
      { content: [text('I merged the two branches; the results are identical on every generated case.')] },
    ];
    let from = mock.requests.length;
    const { cid, events } = await send('Merge the WHEN branches that set a zero bonus');
    assert.equal(events[0].event, 'meta');
    assert.equal(events.at(-1).event, 'done');
    const steps = events.filter((e) => e.event === 'tool').map((e) => `${e.data.name}:${e.data.status}`);
    assert.deepEqual(steps, ['read_file:running', 'read_file:done', 'propose_edit:running', 'propose_edit:done']);
    const proposal = events.find((e) => e.event === 'proposal').data.proposal;
    assert.equal(proposal.file, FILE);
    assert.equal(proposal.validation.behaviour.equivalent, true);
    const done = events.at(-1).data;
    assert.match(done.text, /^Let me read the tier logic\.\n\nI merged the two branches/);
    assert.equal(done.meta.model, 'claude-opus-5-5');
    assert.equal(done.meta.proposals.length, 1);
    assert.match(mock.requests[from].body.messages.at(-1).content, /<active_file path="cobol\/src\/INTCALC\.cbl" language="cobol"/);
    assert.match(resultText(toolResults(mock.requests[from + 1].body)[0]), /cobol\/src\/INTCALC\.cbl \(lines 40-55 of \d+\)/);

    const view = await t.request('GET', `/api/proposals/${proposal.id}`);
    assert.deepEqual([view.data.status, view.data.stale], ['pending', false]);
    assert.equal((await t.request('POST', `/api/proposals/${proposal.id}/accept`, { body: {} })).status, 200);
    const saved = await t.request('GET', `/api/projects/${pid}/files/content?path=${encodeURIComponent(FILE)}`);
    assert.ok(saved.data.content.includes(WHEN_MERGED));
    assert.equal((await t.request('POST', `/api/proposals/${proposal.id}/accept`, { body: {} })).status, 409);
    const chat = await t.request('GET', `/api/chats/${cid}`);
    assert.deepEqual(chat.data.messages.map((m) => m.role), ['user', 'assistant']);

    // 2. a proposal goes stale when the file changes before review
    replies = [{ content: [proposeRate('toolu_rate2', 'behavior_change')] }, { content: [text('Proposed the new rate.')] }];
    const second = await send('Raise the top tier bonus to 0.0060');
    const stale = second.events.find((e) => e.event === 'proposal').data.proposal;
    assert.equal(stale.validation.behaviour.equivalent, false);
    await t.request('PUT', `/api/projects/${pid}/files`, { body: { path: FILE, content: `${saved.data.content}      * edited by hand\n` } });
    assert.equal((await t.request('GET', `/api/proposals/${stale.id}`)).data.stale, true);
    const refused = await t.request('POST', `/api/proposals/${stale.id}/accept`, { body: {} });
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /changed after this proposal was made/);
    assert.equal((await t.request('POST', `/api/proposals/${stale.id}/reject`, { body: {} })).status, 200);

    // 3. inline completion uses LP_COMPLETION_MODEL, low effort and no tools
    replies = [{ content: [text('MOVE ZERO TO WS-TIER-BONUS')] }];
    from = mock.requests.length;
    const comp = await t.request('POST', `/api/projects/${pid}/ai/complete`, { body: { path: FILE, line: 47, col: 20 } });
    assert.equal(comp.status, 200, comp.text);
    assert.equal(comp.data.text, 'MOVE ZERO TO WS-TIER-BONUS');
    const req = mock.requests[from].body;
    assert.deepEqual([req.model, req.output_config.effort, req.max_tokens, req.tools], ['claude-haiku-5-5', 'low', 4000, undefined]);
  } finally {
    await t.close();
    await mock.close();
  }
});

test('edit clean-up keeps the file ending exactly as it was', async () => {
  const { languageById } = await import('../server/languages/index.js');
  const cobol = languageById('cobol');
  const fortran = languageById('fortran');
  const cbl = '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. X.\n';
  assert.equal(cobol.normalizeEdit(cbl, 'x.cbl', cbl).text, cbl);
  assert.equal(cobol.normalizeEdit(cbl.trimEnd(), 'x.cbl', cbl).text, cbl.trimEnd());
  assert.equal(cobol.normalizeEdit(cbl.replace(/\n/g, '\r\n'), 'x.cbl', cbl).text, cbl, 'CRLF becomes LF, one final newline');
  const f = '      PROGRAM X\n      END\n';
  assert.equal(fortran.normalizeEdit(f, 'x.f').text, f);
  assert.equal(fortran.normalizeEdit('program x\nend program x\n', 'x.f90').text, 'program x\nend program x\n');
});

