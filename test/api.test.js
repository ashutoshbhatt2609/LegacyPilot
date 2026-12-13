// End-to-end API tests without AI credentials (offline provider).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startApp, parseSSE, offlineProvider } from './helpers.js';

let t;
let pid;
let cid;

before(async () => { t = await startApp({ provider: offlineProvider }); });
after(async () => { await t.close(); });

test('session is anonymous until sign-in', async () => {
  const s = await t.request('GET', '/api/session');
  assert.equal(s.status, 200);
  assert.equal(s.data.user, null);
  assert.equal(s.data.authMode, 'local');
  const denied = await t.request('GET', '/api/projects');
  assert.equal(denied.status, 401);
});

test('local sign-in creates a session with a CSRF token', async () => {
  const s = await t.signIn();
  assert.ok(s.user);
  assert.equal(s.user.provider, 'local');
  assert.ok(s.csrf && s.csrf.length > 20);
});

test('security headers are set', async () => {
  const r = await t.request('GET', '/api/session');
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
});

test('sample project can be created and listed', async () => {
  const r = await t.request('POST', '/api/projects', { body: { source: 'sample' } });
  assert.equal(r.status, 201);
  pid = r.data.id;
  const p = await t.request('GET', `/api/projects/${pid}`);
  assert.equal(p.status, 200);
  const paths = p.data.files.map((f) => f.path);
  assert.ok(paths.includes('cobol/src/INTCALC.cbl'));
  assert.ok(paths.includes('cobol/copybooks/ACCTREC.cpy'));
  assert.ok(paths.includes('fortran/amort.f'));
  assert.equal(p.data.stats.programs, 4);
});

test('state-changing requests need the CSRF token and our origin', async () => {
  t.setCsrf('wrong-token-wrong-token-wrong');
  const bad = await t.request('POST', '/api/projects', { body: { source: 'empty' } });
  assert.equal(bad.status, 403);
  const s = await t.request('GET', '/api/session');
  t.setCsrf(s.data.csrf);
  const cross = await t.request('POST', '/api/projects', { body: { source: 'empty' }, headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
});

test('foreign Host headers are rejected in local mode', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: t.port, path: '/api/session', headers: { host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 421);
});

test('health checks answer on any Host; nothing else does', async () => {
  const get = (path) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: t.port, path, headers: { host: '10.204.7.3:8080' } }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const health = await get('/healthz');
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).ok, true);
  assert.equal((await get('/')).status, 421);
  assert.equal((await get('/api/session')).status, 421);
});

test('the public address comes from PUBLIC_URL, then Render, then localhost', async () => {
  const { publicUrlFrom } = await import('../server/config.js');
  assert.equal(publicUrlFrom({ PUBLIC_URL: 'https://lp.example.com/' }, 8080), 'https://lp.example.com');
  assert.equal(publicUrlFrom({ PUBLIC_URL: '', RENDER_EXTERNAL_URL: 'https://legacypilot-ab12.onrender.com' }, 8080), 'https://legacypilot-ab12.onrender.com');
  assert.equal(publicUrlFrom({ PUBLIC_URL: 'https://mine.example', RENDER_EXTERNAL_URL: 'https://x.onrender.com' }, 8080), 'https://mine.example');
  assert.equal(publicUrlFrom({}, 9000), 'http://localhost:9000');
});

test('paths cannot escape the project', async () => {
  for (const p of ['../secret.txt', '/etc/passwd', 'cobol/../../x.cbl', '.env']) {
    const r = await t.request('GET', `/api/projects/${pid}/files/content?path=${encodeURIComponent(p)}`);
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
  }
});

test('hover and references work across copybooks', async () => {
  const hits = await t.request('GET', `/api/projects/${pid}/search?q=${encodeURIComponent('ACCT-BALANCE')}`);
  const inProgram = hits.data.find((h) => h.file === 'cobol/src/INTCALC.cbl');
  assert.ok(inProgram);
  const h = await t.request('GET', `/api/projects/${pid}/analysis/hover?path=cobol/src/INTCALC.cbl&line=${inProgram.line}&col=${inProgram.col}`);
  assert.match(h.data.markdown, /S9\(9\)V99/);
  const refs = await t.request('GET', `/api/projects/${pid}/analysis/references?path=cobol/src/INTCALC.cbl&line=${inProgram.line}&col=${inProgram.col}`);
  assert.ok(new Set(refs.data.map((r) => r.file)).size >= 3);
});

test('references for a keyword list every use of the word, outside comments', async () => {
  const src = (await t.request('GET', `/api/projects/${pid}/files/content?path=cobol/src/INTCALC.cbl`)).data.content.split('\n');
  const line = src.findIndex((l) => /IDENTIFICATION DIVISION/.test(l)) + 1;
  const col = src[line - 1].indexOf('DIVISION') + 2;
  const refs = (await t.request('GET', `/api/projects/${pid}/analysis/references?path=cobol/src/INTCALC.cbl&line=${line}&col=${col}`)).data;
  const files = new Set(refs.map((r) => r.file));
  assert.ok(files.size >= 4, 'every COBOL program has divisions');
  assert.ok(![...files].some((f) => !/\.(cbl|cpy)$/.test(f)), 'only files of the same language');
  assert.deepEqual(refs[0], { file: 'cobol/src/INTCALC.cbl', line, col: col - 1, endCol: col - 1 + 'DIVISION'.length }, 'the current file comes first');
  assert.equal(refs.filter((r) => r.file === 'cobol/src/INTCALC.cbl').length, src.filter((l) => !/^.{6}\*/.test(l) && /\bDIVISION\b/.test(l)).length);
  // a data item still uses the analysis, which knows its uses across copybooks
  const item = src.findIndex((l) => /MOVE ZERO TO INT-AMOUNT/.test(l)) + 1;
  const itemRefs = (await t.request('GET', `/api/projects/${pid}/analysis/references?path=cobol/src/INTCALC.cbl&line=${item}&col=${src[item - 1].indexOf('INT-AMOUNT') + 2}`)).data;
  assert.ok(itemRefs.some((r) => r.file === 'cobol/copybooks/INTREC.cpy'));
  assert.ok(!itemRefs.some((r) => /INT-AMOUNT-/.test(src[r.line - 1]?.slice(r.col - 1) || '')), 'no partial matches of longer names');
});

test('hover explains structure words, clauses and the program name', async () => {
  const src = (await t.request('GET', `/api/projects/${pid}/files/content?path=cobol/src/INTCALC.cbl`)).data.content.split('\n');
  const at = (re, word = re.source) => {
    const line = src.findIndex((l) => re.test(l));
    assert.ok(line >= 0, re);
    return { line: line + 1, col: src[line].search(new RegExp(word)) + 2 };
  };
  const hover = async ({ line, col }) => (await t.request('GET', `/api/projects/${pid}/analysis/hover?path=cobol/src/INTCALC.cbl&line=${line}&col=${col}`)).data.markdown || '';
  assert.match(await hover(at(/IDENTIFICATION DIVISION/, 'DIVISION')), /^IDENTIFICATION DIVISION:/);
  assert.match(await hover(at(/PROCEDURE DIVISION/, 'PROCEDURE')), /^PROCEDURE DIVISION:/);
  assert.match(await hover(at(/WORKING-STORAGE SECTION/, 'SECTION')), /^WORKING-STORAGE SECTION:/);
  assert.match(await hover(at(/PROGRAM-ID\. INTCALC/, 'INTCALC')), /PROGRAM INTCALC[\s\S]*Called by MTHEND/);
  assert.match(await hover(at(/WS-EFFECTIVE-RATE\s+PIC/, '9V9')), /^PICTURE \(PIC\)[\s\S]*WS-EFFECTIVE-RATE[\s\S]*9V9\(6\)/);
  assert.match(await hover(at(/WS-TIER-1-LIMIT\s+PIC/, 'VALUE')), /^VALUE:[\s\S]*WS-TIER-1-LIMIT/);
  assert.match(await hover(at(/01\s+WS-EFFECTIVE-RATE/, '01')), /^Level 01:[\s\S]*WS-EFFECTIVE-RATE/);
});

test('chat commands work without AI', async () => {
  const c = await t.request('POST', `/api/projects/${pid}/chats`, { body: {} });
  assert.equal(c.status, 201);
  cid = c.data.id;
  const help = parseSSE((await t.request('POST', `/api/chats/${cid}/messages`, { body: { content: '/help' } })).text);
  const done = help.find((e) => e.event === 'done');
  assert.ok(done, JSON.stringify(help));
  assert.match(done.data.text, /\/explain/);
  const ex = parseSSE((await t.request('POST', `/api/chats/${cid}/messages`, { body: { content: '/explain', context: { file: 'cobol/src/INTCALC.cbl' } } })).text);
  assert.match(ex.find((e) => e.event === 'done').data.text, /MONTHLY INTEREST CALCULATION/);
  const q = parseSSE((await t.request('POST', `/api/chats/${cid}/messages`, { body: { content: 'What does INTCALC do?' } })).text);
  assert.match(q.find((e) => e.event === 'done').data.text, /not connected/);
  const hist = await t.request('GET', `/api/chats/${cid}`);
  assert.equal(hist.data.messages.length, 6);
  assert.equal(hist.data.chat.title, 'Help');
});

test('regenerate replaces the last answer only', async () => {
  const r = parseSSE((await t.request('POST', `/api/chats/${cid}/regenerate`, { body: {} })).text);
  assert.ok(r.find((e) => e.event === 'done'));
  const hist = await t.request('GET', `/api/chats/${cid}`);
  assert.equal(hist.data.messages.length, 6);
  assert.equal(hist.data.messages[4].content, 'What does INTCALC do?');
});

test('feedback is stored per message', async () => {
  const hist = await t.request('GET', `/api/chats/${cid}`);
  const a = hist.data.messages.find((m) => m.role === 'assistant');
  const r = await t.request('POST', `/api/messages/${a.id}/feedback`, { body: { value: 1 } });
  assert.equal(r.status, 200);
  const again = await t.request('GET', `/api/chats/${cid}`);
  assert.equal(again.data.messages.find((m) => m.id === a.id).feedback, 1);
});

test('tests are generated, saved and pass on unchanged code', async () => {
  const r = parseSSE((await t.request('POST', `/api/chats/${cid}/messages`, { body: { content: '/tests', context: { file: 'cobol/src/FEECALC.cbl' } } })).text);
  const suiteEv = r.find((e) => e.event === 'suite');
  assert.ok(suiteEv);
  const list = await t.request('GET', `/api/projects/${pid}/tests`);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].coverage, 100);
  const run = await t.request('POST', `/api/projects/${pid}/tests/${suiteEv.data.key}/run`);
  assert.equal(run.data.failed, 0);
  assert.equal(run.data.passed, run.data.total);
  const drv = await t.request('GET', `/api/projects/${pid}/tests/${suiteEv.data.key}/driver`);
  assert.match(drv.data.text, /PROGRAM-ID\. TFEECALC/);
});

test('verify flags a behaviour change in an edited program', async () => {
  const f = await t.request('GET', `/api/projects/${pid}/files/content?path=cobol/src/INTCALC.cbl`);
  const changed = f.data.content.replace('VALUE 10000.00', 'VALUE 20000.00');
  assert.notEqual(changed, f.data.content);
  const v = await t.request('POST', `/api/projects/${pid}/verify`, { body: { path: 'cobol/src/INTCALC.cbl', content: changed } });
  assert.equal(v.status, 200);
  assert.equal(v.data.syntax.ok, true);
  assert.equal(v.data.behaviour.equivalent, false);
  assert.ok(v.data.impact.direct.includes('cobol/src/MTHEND.cbl'));
});

test('saving detects concurrent changes', async () => {
  const f = await t.request('GET', `/api/projects/${pid}/files/content?path=cobol/src/DATEVAL.cbl`);
  const ok = await t.request('PUT', `/api/projects/${pid}/files`, { body: { path: 'cobol/src/DATEVAL.cbl', content: `${f.data.content}\n`, baseHash: f.data.hash } });
  assert.equal(ok.status, 200);
  const stale = await t.request('PUT', `/api/projects/${pid}/files`, { body: { path: 'cobol/src/DATEVAL.cbl', content: f.data.content, baseHash: f.data.hash } });
  assert.equal(stale.status, 409);
});

test('settings are validated', async () => {
  assert.equal((await t.request('PUT', '/api/settings', { body: { effort: 'high', theme: 'dark' } })).status, 200);
  assert.equal((await t.request('PUT', '/api/settings', { body: { effort: 'extreme' } })).status, 400);
  assert.equal((await t.request('PUT', '/api/settings', { body: { isAdmin: true } })).status, 400);
});

test('projects of other users are invisible', async () => {
  const other = t.db.upsertUser({ email: 'other@example.com', name: 'Other', provider: 'google' });
  const p = t.db.createProject(other.id, 'Private', 'empty');
  const r = await t.request('GET', `/api/projects/${p.id}`);
  assert.equal(r.status, 404);
});

test('project can be deleted', async () => {
  const r = await t.request('DELETE', `/api/projects/${pid}`);
  assert.equal(r.status, 200);
  assert.equal((await t.request('GET', `/api/projects/${pid}`)).status, 404);
});
