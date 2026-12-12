// The assistant on Gemini, against a local stand-in for the Gemini API
// (streamGenerateContent over SSE): the requests LegacyPilot sends, the
// function-calling loop with thought signatures, edits through the validation
// pipeline, structured review output and error messages. Needs no key or
// network; requests can only reach the stand-in.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { copySample, runCli, startApp, parseSSE } from './helpers.js';
import { toGeminiSchema } from '../server/ai/gemini.js';

const FILE = 'cobol/src/INTCALC.cbl';
const WHEN_BRANCHES = '               WHEN ACCT-LOAN\n                   MOVE ZERO TO WS-TIER-BONUS\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const WHEN_MERGED = '               WHEN ACCT-LOAN\n               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT\n                   MOVE ZERO TO WS-TIER-BONUS\n';
const KEY = 'test-gemini-key';

/** Gemini's streamGenerateContent, answering from a queue of replies. */
async function startMockGemini(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') });
      const r = replies.shift() || { status: 500, error: { code: 500, message: 'unexpected request', status: 'INTERNAL' } };
      if (r.status) { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: r.error })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // one chunk per part, text split in two, finish reason and usage on the last chunk
      const chunks = [];
      for (const p of r.parts) {
        if (p.text && !p.thoughtSignature && p.text.length > 4) { const h = Math.floor(p.text.length / 2); chunks.push({ ...p, text: p.text.slice(0, h) }, { ...p, text: p.text.slice(h) }); }
        else chunks.push(p);
      }
      chunks.forEach((p, i) => {
        const last = i === chunks.length - 1;
        const data = { candidates: [{ content: { role: 'model', parts: [p] }, ...(last ? { finishReason: r.finishReason || 'STOP' } : {}) }], ...(last ? { usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, thoughtsTokenCount: 40, totalTokenCount: 1320 } } : {}) };
        res.write(`data: ${JSON.stringify(data)}\r\n\r\n`);
      });
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const call = (name, args, extra = {}) => ({ functionCall: { name, args, id: `fc_${name}` }, ...extra });
const mergeCall = (extra) => call('propose_edit', { path: FILE, summary: 'Merge the two WHEN branches that set a zero tier bonus.', intent: 'refactor', edits: [{ search: WHEN_BRANCHES, replace: WHEN_MERGED }] }, extra);
const walk = (o, fn) => { if (o && typeof o === 'object') { fn(o); for (const v of Object.values(o)) walk(v, fn); } };

let dir;
let original;
before(() => { dir = copySample('lp-gemini-'); original = fs.readFileSync(path.join(dir, FILE), 'utf8'); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function withMock(replies, fn) {
  const mock = await startMockGemini(replies);
  try {
    return await fn(mock, { LP_AI: 'on', GEMINI_API_KEY: KEY, GEMINI_BASE_URL: mock.url });
  } finally {
    await mock.close();
    fs.writeFileSync(path.join(dir, FILE), original);
  }
}

test('schemas are reduced to what function declarations accept', () => {
  const s = toGeminiSchema({ type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: ['string', 'null'], minLength: 1, pattern: 'x' }, b: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { c: { type: 'integer', enum: [1, 2] } } } } } });
  assert.deepEqual(s, { type: 'object', required: ['a'], properties: { a: { type: 'string', nullable: true }, b: { type: 'array', items: { type: 'object', properties: { c: { type: 'integer', enum: [1, 2] } } } } } });
});

test('ask: Gemini is chosen by the key, calls a tool, and gets its signed turn back unchanged', async () => {
  const signed = [{ text: 'Looking at the tier rules.', thought: true }, call('read_file', { path: FILE, start_line: 40, end_line: 55 }, { thoughtSignature: 'sig-A' })];
  await withMock([{ parts: signed }, { parts: [{ text: 'The overdraft fee is set in FEECALC at line 30.' }, { text: '', thoughtSignature: 'sig-B' }] }], async (mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'Where is the overdraft fee computed?'], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /The overdraft fee is set in FEECALC at line 30\./);
    assert.equal(mock.requests.length, 2);
    const [first, second] = mock.requests;
    assert.equal(first.url, '/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse');
    assert.equal(first.headers['x-goog-api-key'], KEY);
    assert.equal(first.headers.authorization, undefined);
    assert.ok(first.body.systemInstruction.parts[0].text.length > 200);
    assert.deepEqual(first.body.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: true }, 'Gemini answers on low reasoning unless the user picks more');
    const names = first.body.tools[0].functionDeclarations.map((f) => f.name);
    for (const n of ['read_file', 'search_code', 'find_references', 'describe_data', 'propose_edit']) assert.ok(names.includes(n), n);
    walk(first.body.tools, (o) => assert.ok(!('additionalProperties' in o) && !('eager_input_streaming' in o), 'only Gemini schema keywords'));
    assert.match(first.body.contents.at(-1).parts[0].text, /<request>\nWhere is the overdraft fee computed\?\n<\/request>/);
    // the model's turn goes back verbatim, followed by the function response with the same id
    const echoed = second.body.contents.at(-2);
    assert.equal(echoed.role, 'model');
    assert.deepEqual(echoed.parts.at(-1), signed[1], 'the signed function call part is returned unchanged');
    assert.equal(echoed.parts.filter((p) => p.thought).map((p) => p.text).join(''), signed[0].text, 'streamed parts are returned as received');
    const fr = second.body.contents.at(-1);
    assert.equal(fr.role, 'user');
    assert.equal(fr.parts[0].functionResponse.name, 'read_file');
    assert.equal(fr.parts[0].functionResponse.id, 'fc_read_file');
    assert.match(fr.parts[0].functionResponse.response.result, /cobol\/src\/INTCALC\.cbl \(lines 40-55 of \d+\)/);
  });
});

test('edit: a Gemini proposal goes through the same validation and is applied', async () => {
  await withMock([{ parts: [{ text: 'Merging the branches.' }, mergeCall({ thoughtSignature: 'sig-E' })] }, { parts: [{ text: 'Merged; results are identical.' }] }], async (mock, env) => {
    const r = await runCli(['edit', '-C', dir, FILE, 'merge the WHEN branches that set a zero bonus', '--yes'], { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Applied to/);
    assert.ok(fs.readFileSync(path.join(dir, FILE), 'utf8').includes(WHEN_MERGED));
    assert.deepEqual(mock.requests[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
    assert.match(mock.requests[1].body.contents.at(-1).parts[0].functionResponse.response.result, /identical results/i);
  });
});

test('suite review asks Gemini for JSON with the review schema', async () => {
  const review = { findings: [], scenarios: [] };
  await withMock([{ parts: [{ text: JSON.stringify(review) }] }], async (mock, env) => {
    const r = await runCli(['test', 'gen', '-C', dir, 'cobol/src/FEECALC.cbl', '--review'], { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const g = mock.requests[0].body.generationConfig;
    assert.equal(g.responseMimeType, 'application/json');
    assert.deepEqual(g.responseJsonSchema.required, ['findings', 'scenarios']);
    assert.equal(mock.requests[0].body.tools, undefined);
  });
  fs.rmSync(path.join(dir, '.legacypilot'), { recursive: true, force: true });
});

test('rate limits, a bad key and a blocked answer become readable messages', async () => {
  await withMock([{ status: 429, error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }], async (_m, env) => {
    const r = await runCli(['ask', '-C', dir, 'hello?'], { env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Gemini is rate limiting requests \(the free tier has per-minute and per-day limits\)/);
  });
  await withMock([{ status: 400, error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }], async (mock, env) => {
    const r = await runCli(['ask', '-C', dir, 'hello?'], { env });
    assert.match(r.stderr, /Gemini rejected the API key\. Check GEMINI_API_KEY/);
    assert.equal(mock.requests.length, 1, 'client errors are not retried');
  });
  await withMock([{ parts: [{ text: '' }], finishReason: 'SAFETY' }], async (_m, env) => {
    const r = await runCli(['ask', '-C', dir, 'hello?'], { env });
    assert.match(r.stderr, /Gemini declined this request \(SAFETY\)/);
  });
});

test('info and the web app name Gemini and warn about free-tier data use', async () => {
  await withMock([{ parts: [{ text: 'Hello from ' }, { text: 'Gemini.' }] }], async (mock, env) => {
    const info = await runCli(['info', '-C', dir], { env });
    assert.match(info.stdout, /AI\s+Gemini 4 Hydrogen \(free-tier requests may be used by Google to improve its products\)/);
    const offline = await runCli(['ask', '-C', dir, 'x'], { env: { ...env, GEMINI_API_KEY: '', LP_AI_PROVIDER: 'gemini' } });
    assert.match(offline.stderr, /needs Gemini\. Set GEMINI_API_KEY/);

    const t = await startApp({ env: { ...env, LP_AI_PROVIDER: '', ANTHROPIC_API_KEY: '' } });
    try {
      await t.signIn();
      const ai = (await t.request('GET', '/api/session')).data.ai;
      assert.deepEqual(ai, { connected: true, provider: 'gemini', name: 'Gemini', model: 'gemini-4-hydrogen', fallbacks: false, defaultEffort: 'low', fastModel: 'gemini-3.5-flash-lite' });
      assert.ok(!JSON.stringify(ai).includes(KEY), 'the key never reaches the browser');
      const pid = (await t.request('POST', '/api/projects', { body: { source: 'sample' } })).data.id;
      const cid = (await t.request('POST', `/api/projects/${pid}/chats`, { body: {} })).data.id;
      const r = await t.request('POST', `/api/chats/${cid}/messages`, { body: { content: 'Say hello', context: { file: FILE } } });
      const events = parseSSE(r.text);
      assert.equal(events.at(-1).event, 'done', r.text);
      assert.equal(events.at(-1).data.text, 'Hello from Gemini.');
      assert.equal(events.at(-1).data.meta.model, 'gemini-4-hydrogen');
      assert.deepEqual(events.at(-1).data.meta.usage, { input: 1200, output: 120, cacheRead: 0, cacheWrite: 0 });
    } finally {
      await t.close();
    }
  });
});

test('hover definitions use the fast model, are cached, and skip comments', async () => {
  const answer = 'The annual interest rate applied to this account after the tier bonus; six implied decimals, so 0.0275 is stored as 0027500.';
  await withMock([{ parts: [{ text: answer }] }], async (mock, env) => {
    const t = await startApp({ env: { ...env, LP_AI_PROVIDER: '', ANTHROPIC_API_KEY: '' } });
    try {
      await t.signIn();
      const pid = (await t.request('POST', '/api/projects', { body: { source: 'sample' } })).data.id;
      const src = (await t.request('GET', `/api/projects/${pid}/files/content?path=${FILE}`)).data.content.split('\n');
      const line = src.findIndex((l) => /01\s+WS-EFFECTIVE-RATE/.test(l)) + 1;
      const col = src[line - 1].indexOf('WS-EFFECTIVE-RATE') + 3;
      const define = (l, c) => t.request('POST', `/api/projects/${pid}/ai/define`, { body: { path: FILE, line: l, col: c } });

      const first = await define(line, col);
      assert.equal(first.status, 200, JSON.stringify(first.data));
      assert.deepEqual({ text: first.data.text, word: first.data.word, cached: first.data.cached }, { text: answer, word: 'WS-EFFECTIVE-RATE', cached: false });
      const req = mock.requests[0];
      assert.equal(req.url, '/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse');
      assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: true });
      assert.equal(req.body.tools, undefined, 'no tools, one round trip');
      const prompt = req.body.contents[0].parts[0].text;
      assert.match(prompt, /Define `WS-EFFECTIVE-RATE`/);
      assert.match(prompt, /<analysis>[\s\S]*9V9\(6\)/, 'the static analysis is given as facts');

      // the same name again (here from another line) is answered from the cache
      const usedAt = src.findIndex((l, i) => i !== line - 1 && l.includes('WS-EFFECTIVE-RATE')) + 1;
      const again = await define(usedAt, src[usedAt - 1].indexOf('WS-EFFECTIVE-RATE') + 2);
      assert.deepEqual({ text: again.data.text, cached: again.data.cached }, { text: answer, cached: true });

      // comments and language keywords send nothing
      const comment = src.findIndex((l) => /^.{6}\*.*[A-Z]{4}/.test(l)) + 1;
      assert.equal((await define(comment, 12)).data.text, '');
      const division = src.findIndex((l) => /PROCEDURE DIVISION/.test(l)) + 1;
      assert.equal((await define(division, src[division - 1].indexOf('PROCEDURE') + 2)).data.text, '');
      assert.equal(mock.requests.length, 1, 'one model call in total');

      const off = await t.request('PUT', '/api/settings', { body: { aiHover: false } });
      assert.equal(off.data.aiHover, false);
    } finally {
      await t.close();
    }
  });
});
