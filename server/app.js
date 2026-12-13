// HTTP application: static assets, authentication, and the JSON/SSE API.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.js';
import { authRoutes, sessionMiddleware, requireUser, cookie, SESSION_COOKIE } from './auth.js';
import { securityHeaders, hostCheck, csrfCheck, createRateLimiter, errorHandler } from './security.js';
import { ProjectManager } from './projects.js';
import { listLanguages, languageFor } from './languages/index.js';
import { safeRel } from './workspace.js';
import { setToolchainPolicy } from './languages/toolchain.js';
import { gfortran } from './languages/fortran/testgen.js';
import { describeApiError } from './ai/provider.js';
import { createProvider } from './ai/providers.js';
import { Assistant, COMMANDS, isCommentAt } from './ai/assistant.js';
import { validateCandidate } from './ai/edits.js';
import { saveSuite, loadSuite, listSuites, deleteSuite, suiteSummary } from './suites.js';
import { ICONS } from './icons.js';

const VERSION = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version;
const NM = path.join(APP_ROOT, 'node_modules');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const int = (v, min, max) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw bad('Invalid number'); return n; };
const str = (v, max = 10_000) => { if (typeof v !== 'string' || v.length > max) throw bad('Invalid text'); return v; };

function sse(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
  return {
    send(event, data) { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); },
    end() { clearInterval(ping); if (!res.writableEnded) res.end(); },
  };
}

/** First-message title: "/explain" on INTCALC.cbl becomes "Explain INTCALC.cbl". */
export function chatTitle(content, file) {
  const m = String(content).match(/^\/(\w+)\s*([\s\S]*)$/);
  let t = String(content);
  if (m) {
    const name = `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}`;
    const arg = m[2].trim();
    const base = typeof file === 'string' && !['help', 'find', 'refs', 'layout'].includes(m[1].toLowerCase()) ? file.split('/').pop() : '';
    t = [name, base].filter(Boolean).join(' ') + (arg ? `: ${arg}` : '');
  }
  t = t.replace(/\s+/g, ' ').trim();
  return (t.length > 60 ? `${t.slice(0, 59)}…` : t) || 'New chat';
}

function workerFile() {
  const dir = path.join(NM, 'monaco-editor', 'min', 'vs', 'assets');
  try { return fs.readdirSync(dir).find((f) => /^editor\.worker-.*\.js$/.test(f)) || null; } catch { return null; }
}

export function createApp({ config, db, provider = createProvider(config), fetchImpl = fetch }) {
  setToolchainPolicy({ allowNativeExec: config.allowNativeExec, paths: { gfortran: config.gfortranPath } });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ? 1 : false);
  const projects = new ProjectManager({ config, db });
  const assistant = new Assistant({ config, db, provider, projects });
  const rateLimit = createRateLimiter(config);
  const running = new Map(); // chatId -> AbortController

  app.use(securityHeaders(config));
  // Health checks (Render, Docker, Kubernetes) call the service by an internal
  // address, so this one route answers before the Host check. It reveals nothing.
  app.get('/healthz', (_req, res) => res.json({ ok: true, version: VERSION }));
  app.use(hostCheck(config));

  // ----- static assets -------------------------------------------------------
  const immutable = { maxAge: '7d', immutable: true, index: false, fallthrough: false };
  app.use('/vendor/monaco', express.static(path.join(NM, 'monaco-editor', 'min'), immutable));
  const worker = workerFile();
  app.get('/vendor/monaco-worker.js', (_req, res) => (worker ? res.sendFile(path.join(NM, 'monaco-editor', 'min', 'vs', 'assets', worker), { maxAge: '7d' }) : res.status(404).end()));
  app.get('/vendor/marked.js', (_req, res) => res.sendFile(path.join(NM, 'marked', 'lib', 'marked.umd.js'), { maxAge: '7d' }));
  app.get('/vendor/purify.js', (_req, res) => res.sendFile(path.join(NM, 'dompurify', 'dist', 'purify.min.js'), { maxAge: '7d' }));
  app.use('/vendor/fonts/inter', express.static(path.join(NM, '@fontsource-variable', 'inter', 'files'), immutable));
  app.use('/vendor/fonts/mono', express.static(path.join(NM, '@fontsource-variable', 'jetbrains-mono', 'files'), immutable));
  const iconsJs = `export const ICONS = ${JSON.stringify(ICONS)};\n`;
  app.get('/assets/icons.js', (_req, res) => res.type('application/javascript').set('Cache-Control', 'no-cache').send(iconsJs));
  app.use('/assets', express.static(path.join(APP_ROOT, 'web'), { index: false, maxAge: 0, fallthrough: false }));
  const indexHtml = path.join(APP_ROOT, 'web', 'index.html');
  app.get('/', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(indexHtml));
  app.get('/favicon.ico', (_req, res) => res.sendFile(path.join(APP_ROOT, 'web', 'favicon.svg'), { headers: { 'Content-Type': 'image/svg+xml' } }));

  // ----- body parsing, sessions, CSRF ---------------------------------------------
  const bigJson = express.json({ limit: '60mb' });
  const smallJson = express.json({ limit: '2mb' });
  app.use((req, res, next) => ((req.method === 'POST' && /^\/api\/projects(\/[^/]+\/import)?$/.test(req.path)) ? bigJson : smallJson)(req, res, next));
  app.use(sessionMiddleware(db));
  app.use(csrfCheck(config));
  authRoutes(app, { config, db, rateLimit, fetchImpl });

  app.get('/api/session', async (req, res) => {
    const g = await gfortran();
    res.set('Cache-Control', 'no-store').json({
      user: req.user ? { id: req.user.id, email: req.user.email, name: req.user.name, picture: req.user.picture, provider: req.user.provider, settings: req.user.settings } : null,
      csrf: req.session?.csrf || null,
      authMode: config.authMode,
      version: VERSION,
      ai: { ...provider.status(), defaultEffort: config.ai.defaultEffort, fastModel: config.ai.fastModel },
      features: { nativeExec: config.allowNativeExec, gfortran: g ? g.version : null, cobolRuntime: 'LegacyPilot COBOL runtime' },
      commands: COMMANDS,
    });
  });

  const api = express.Router();
  app.use('/api', requireUser, rateLimit('api'), api);

  const withProject = async (req, _res, next) => {
    if (!/^prj_[A-Za-z0-9_-]{8,40}$/.test(req.params.pid)) throw bad('Project not found', 404);
    const { project, ws } = await projects.workspace(req.user.id, req.params.pid);
    req.project = project;
    req.ws = ws;
    next();
  };
  const fileParam = (req, v = req.query.path) => {
    const rel = safeRel(str(v, 300));
    if (!req.ws.has(rel)) throw bad(`File not found: ${rel}`, 404);
    return rel;
  };
  const langOf = (rel) => { const l = languageFor(rel); if (!l) throw bad('Not a source file of a supported language'); return l; };

  api.get('/languages', (_req, res) => res.json(listLanguages()));

  // ----- settings & account ------------------------------------------------------------
  const SETTINGS = {
    effort: (v) => ['low', 'medium', 'high'].includes(v),
    inlineSuggestions: (v) => ['off', 'manual', 'auto'].includes(v),
    theme: (v) => ['light', 'dark', 'system'].includes(v),
    editorFontSize: (v) => Number.isInteger(v) && v >= 11 && v <= 20,
    wordWrap: (v) => typeof v === 'boolean',
    minimap: (v) => typeof v === 'boolean',
    showReasoning: (v) => typeof v === 'boolean',
    aiHover: (v) => typeof v === 'boolean',
  };
  api.get('/settings', (req, res) => res.json(req.user.settings || {}));
  api.put('/settings', (req, res) => {
    const next = { ...(req.user.settings || {}) };
    for (const [k, v] of Object.entries(req.body || {})) {
      if (!SETTINGS[k]) throw bad(`Unknown setting ${k}`);
      if (!SETTINGS[k](v)) throw bad(`Invalid value for ${k}`);
      next[k] = v;
    }
    db.updateSettings(req.user.id, next);
    res.json(next);
  });
  api.get('/account/activity', (req, res) => res.json(db.listAudit(req.user.id, 100)));
  api.delete('/account', async (req, res) => {
    await projects.removeUserData(req.user.id);
    db.deleteUser(req.user.id);
    res.append('Set-Cookie', cookie(SESSION_COOKIE, '', { maxAgeSec: 0, secure: config.secureCookies }));
    res.json({ ok: true });
  });

  // ----- projects & files -----------------------------------------------------------------
  api.get('/projects', (req, res) => res.json(db.listProjects(req.user.id)));
  api.post('/projects', async (req, res) => {
    const source = ['empty', 'sample', 'import'].includes(req.body?.source) ? req.body.source : 'empty';
    const name = typeof req.body?.name === 'string' ? req.body.name : source === 'sample' ? 'Retail banking (sample)' : 'Untitled project';
    const p = await projects.create(req.user.id, name, { source, files: source === 'import' ? req.body.files : null });
    res.status(201).json(p);
  });
  api.get('/projects/:pid', withProject, (req, res) => {
    db.touchProject(req.project.id);
    res.json({ project: req.project, stats: req.ws.stats(), files: req.ws.list() });
  });
  api.patch('/projects/:pid', withProject, (req, res) => {
    const name = str(req.body?.name, 80).trim();
    if (!name) throw bad('Name is required');
    db.renameProject(req.user.id, req.project.id, name);
    res.json(db.getProject(req.user.id, req.project.id));
  });
  api.delete('/projects/:pid', withProject, async (req, res) => { await projects.remove(req.user.id, req.project.id); res.json({ ok: true }); });
  api.post('/projects/:pid/import', withProject, async (req, res) => {
    const n = await projects.importInto(projects.dirOf(req.user.id, req.project.id), req.body?.files);
    await req.ws.load();
    db.audit(req.user.id, req.project.id, 'import', { files: n });
    res.json({ imported: n, files: req.ws.list() });
  });
  api.get('/projects/:pid/files/content', withProject, (req, res) => {
    const rel = fileParam(req);
    res.json({ path: rel, content: req.ws.read(rel), hash: req.ws.hash(rel), language: languageFor(rel)?.id || null });
  });
  api.get('/projects/:pid/files/raw', withProject, (req, res) => {
    const rel = fileParam(req);
    res.set('Content-Disposition', `attachment; filename="${path.basename(rel).replace(/[^A-Za-z0-9._-]/g, '_')}"`).type('application/octet-stream').send(Buffer.from(req.ws.read(rel), 'latin1'));
  });
  api.put('/projects/:pid/files', withProject, async (req, res) => {
    const rel = safeRel(str(req.body?.path, 300));
    const content = str(req.body?.content, 1_100_000);
    if (req.body?.baseHash && req.ws.has(rel) && req.ws.hash(rel) !== req.body.baseHash) throw bad('The file changed since you opened it. Reload it before saving.', 409);
    await req.ws.write(rel, content);
    db.audit(req.user.id, req.project.id, 'file_save', { file: rel });
    res.json({ path: rel, hash: req.ws.hash(rel), files: req.ws.list() });
  });
  api.post('/projects/:pid/files/rename', withProject, async (req, res) => {
    await req.ws.rename(str(req.body?.from, 300), str(req.body?.to, 300));
    db.audit(req.user.id, req.project.id, 'file_rename', { from: req.body.from, to: req.body.to });
    res.json({ files: req.ws.list() });
  });
  api.delete('/projects/:pid/files', withProject, async (req, res) => {
    const rel = fileParam(req);
    await req.ws.remove(rel);
    db.audit(req.user.id, req.project.id, 'file_delete', { file: rel });
    res.json({ files: req.ws.list() });
  });

  // ----- analysis ----------------------------------------------------------------------------
  const pos = (req) => ({ rel: fileParam(req), line: int(req.query.line, 1, 1_000_000), col: int(req.query.col, 1, 10_000) });
  api.get('/projects/:pid/analysis/hover', withProject, (req, res) => { const p = pos(req); res.json({ markdown: langOf(p.rel).hover(req.ws, p.rel, p.line, p.col) }); });
  api.get('/projects/:pid/analysis/definition', withProject, (req, res) => { const p = pos(req); res.json(langOf(p.rel).definition(req.ws, p.rel, p.line, p.col)); });
  api.get('/projects/:pid/analysis/references', withProject, (req, res) => {
    const p = pos(req);
    const lang = langOf(p.rel);
    const refs = lang.references(req.ws, p.rel, p.line, p.col);
    res.json(refs.length ? refs : wordReferences(req.ws, lang, p.rel, p.line, p.col));
  });
  api.get('/projects/:pid/analysis/completions', withProject, (req, res) => {
    const p = pos(req);
    res.json(langOf(p.rel).completions(req.ws, p.rel, p.line, p.col, typeof req.query.prefix === 'string' ? req.query.prefix.slice(0, 300) : ''));
  });
  api.get('/projects/:pid/analysis/outline', withProject, (req, res) => { const rel = fileParam(req); res.json(langOf(rel).outline(req.ws, rel)); });
  api.get('/projects/:pid/analysis/layouts', withProject, (req, res) => { const rel = fileParam(req); res.json(langOf(rel).layouts(req.ws, rel)); });
  api.get('/projects/:pid/analysis/diagnostics', withProject, async (req, res) => { const rel = fileParam(req); res.json(await langOf(rel).diagnostics(req.ws, rel)); });
  api.get('/projects/:pid/analysis/problems', withProject, async (req, res) => {
    const out = [];
    for (const f of req.ws.list()) {
      const l = languageFor(f.path);
      if (!l) continue;
      try { for (const d of await l.diagnostics(req.ws, f.path)) out.push({ ...d, file: d.file || f.path }); } catch (e) { out.push({ severity: 'error', code: 'ANALYSIS', message: `Analysis failed: ${e.message}`, file: f.path, line: 1, col: 1 }); }
    }
    res.json(out);
  });
  api.get('/projects/:pid/analysis/graph', withProject, (req, res) => res.json(req.ws.graph()));
  api.get('/projects/:pid/analysis/impact', withProject, (req, res) => { const rel = fileParam(req); res.json(req.ws.impact(rel)); });
  api.get('/projects/:pid/analysis/symbols', withProject, (req, res) => res.json(req.ws.symbols()));
  api.get('/projects/:pid/search', withProject, (req, res) => {
    const q = str(req.query.q || '', 200);
    if (!q.trim()) return res.json([]);
    res.json(req.ws.search(q, { regex: req.query.regex === '1', caseSensitive: req.query.case === '1', maxResults: 300 }));
  });
  api.post('/projects/:pid/verify', withProject, rateLimit('ai'), async (req, res) => {
    const rel = fileParam(req, req.body?.path);
    const content = str(req.body?.content, 1_100_000);
    res.json(await validateCandidate(req.ws, rel, req.ws.read(rel), content));
  });
  api.post('/projects/:pid/run', withProject, rateLimit('ai'), async (req, res) => {
    const rel = fileParam(req, req.body?.path);
    const r = await langOf(rel).runProgram(req.ws, rel);
    db.audit(req.user.id, req.project.id, 'run', { file: rel, status: r.status || 'error' });
    res.json({ ...r, error: r.error ? (typeof r.error === 'string' ? r.error : r.error.message) : null });
  });

  // ----- tests -----------------------------------------------------------------------------------
  api.get('/projects/:pid/tests', withProject, async (req, res) => res.json(await listSuites(projects, req.user.id, req.project.id)));
  api.get('/projects/:pid/tests/targets', withProject, (req, res) => { const rel = fileParam(req); res.json(langOf(rel).testTargets(req.ws, rel)); });
  api.post('/projects/:pid/tests', withProject, rateLimit('ai'), async (req, res) => {
    const rel = fileParam(req, req.body?.path);
    const unit = str(req.body?.unit, 64).toUpperCase();
    const suite = await langOf(rel).generateTests(req.ws, rel, unit, {});
    const key = await saveSuite(projects, req.user.id, req.project.id, suite);
    db.audit(req.user.id, req.project.id, 'tests_generate', { file: rel, unit, cases: suite.cases.length });
    res.status(201).json({ key, summary: suiteSummary(key, suite), suite });
  });
  const withSuite = async (req, _res, next) => {
    const s = await loadSuite(projects, req.user.id, req.project.id, req.params.key);
    if (!s) throw bad('Test suite not found', 404);
    req.suite = s;
    next();
  };
  api.get('/projects/:pid/tests/:key', withProject, withSuite, (req, res) => res.json(req.suite));
  api.post('/projects/:pid/tests/:key/run', withProject, withSuite, rateLimit('ai'), async (req, res) => {
    const l = langOf(req.suite.target.file);
    if (!req.ws.has(req.suite.target.file)) throw bad(`${req.suite.target.file} no longer exists`, 409);
    const t0 = Date.now();
    const r = await l.runTests(req.ws, req.suite);
    const result = { ...r, at: new Date().toISOString(), ms: Date.now() - t0 };
    if (!r.error) {
      req.suite.lastRun = { at: result.at, passed: r.passed, failed: r.failed, total: r.total };
      await saveSuite(projects, req.user.id, req.project.id, req.suite);
    }
    db.audit(req.user.id, req.project.id, 'tests_run', { unit: req.suite.target.unit, passed: r.passed, failed: r.failed });
    res.json(result);
  });
  api.get('/projects/:pid/tests/:key/driver', withProject, withSuite, (req, res) => {
    const d = langOf(req.suite.target.file).renderDriver(req.ws, req.suite);
    if (!d) throw bad('Standalone drivers are generated for called units (subprograms and procedures).');
    res.json(d);
  });
  api.post('/projects/:pid/tests/:key/driver', withProject, withSuite, async (req, res) => {
    const d = langOf(req.suite.target.file).renderDriver(req.ws, req.suite);
    if (!d) throw bad('Standalone drivers are generated for called units (subprograms and procedures).');
    const rel = await req.ws.write(`tests/${d.name}`, d.text);
    db.audit(req.user.id, req.project.id, 'driver_save', { file: rel });
    res.json({ path: rel, files: req.ws.list() });
  });
  api.delete('/projects/:pid/tests/:key', withProject, withSuite, async (req, res) => { await deleteSuite(projects, req.user.id, req.project.id, req.params.key); res.json({ ok: true }); });
  api.post('/projects/:pid/tests/:key/review', withProject, withSuite, rateLimit('ai'), async (req, res) => {
    if (!assistant.online) throw bad(`${provider.name || 'Claude'} is not connected on this server`, 503);
    const stream = sse(res);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const r = await assistant.reviewSuite({ ws: req.ws, suite: req.suite, signal: ac.signal, onEvent: (ev) => stream.send(ev.type, ev) });
      await saveSuite(projects, req.user.id, req.project.id, r.suite);
      stream.send('done', { findings: r.findings.length, added: r.added });
    } catch (e) {
      const err = describeApiError(e);
      stream.send('error', { message: err.message, code: err.code });
    } finally { stream.end(); }
  });

  // ----- chats ---------------------------------------------------------------------------------
  api.get('/projects/:pid/chats', withProject, (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    res.json(q ? db.searchChats(req.user.id, req.project.id, q) : db.listChats(req.user.id, req.project.id));
  });
  api.post('/projects/:pid/chats', withProject, (req, res) => {
    const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim().slice(0, 80) : 'New chat';
    res.status(201).json(db.createChat(req.user.id, req.project.id, title));
  });
  const withChat = (req, _res, next) => {
    const c = db.getChat(req.user.id, req.params.cid);
    if (!c) throw bad('Chat not found', 404);
    req.chat = c;
    next();
  };
  api.get('/chats/:cid', withChat, (req, res) => res.json({ chat: req.chat, messages: db.listMessages(req.chat.id) }));
  api.patch('/chats/:cid', withChat, (req, res) => {
    const title = str(req.body?.title, 80).trim();
    if (!title) throw bad('Title is required');
    db.renameChat(req.user.id, req.chat.id, title);
    res.json(db.getChat(req.user.id, req.chat.id));
  });
  api.delete('/chats/:cid', withChat, (req, res) => { running.get(req.chat.id)?.abort(); db.deleteChat(req.user.id, req.chat.id); res.json({ ok: true }); });
  api.post('/chats/:cid/stop', withChat, (req, res) => { const ac = running.get(req.chat.id); if (ac) ac.abort(); res.json({ stopped: !!ac }); });

  const runTurn = async (req, res, { content, replaceFrom = null, regenerate = false }) => {
    if (running.has(req.chat.id)) throw bad('The assistant is still answering in this chat', 409);
    const { project, ws } = await projects.workspace(req.user.id, req.chat.project_id);
    let messages = db.listMessages(req.chat.id);
    if (regenerate) {
      const idx = messages.map((m) => m.role).lastIndexOf('user');
      if (idx < 0) throw bad('Nothing to regenerate');
      content = messages[idx].content;
      db.deleteMessagesFrom(req.chat.id, messages[idx].id, { inclusive: false });
      messages = messages.slice(0, idx);
    } else if (replaceFrom) {
      const idx = messages.findIndex((m) => m.id === replaceFrom && m.role === 'user');
      if (idx < 0) throw bad('Message not found', 404);
      db.deleteMessagesFrom(req.chat.id, replaceFrom, { inclusive: true });
      messages = messages.slice(0, idx);
    }
    const context = req.body?.context && typeof req.body.context === 'object' ? req.body.context : {};
    let userMsgId = null;
    if (!regenerate) {
      userMsgId = db.addMessage(req.chat.id, 'user', content, { context: { file: typeof context.file === 'string' ? context.file.slice(0, 300) : null, selection: context.selection || null } });
      if (req.chat.title === 'New chat' && !messages.length) db.renameChat(req.user.id, req.chat.id, chatTitle(content, context.file));
    }
    const stream = sse(res);
    const ac = new AbortController();
    running.set(req.chat.id, ac);
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    stream.send('meta', { chatId: req.chat.id, userMessageId: userMsgId, title: db.getChat(req.user.id, req.chat.id)?.title });
    let streamed = '';
    try {
      const r = await assistant.respond({
        ws, user: req.user, project, chat: req.chat, content, context,
        history: Assistant.historyMessages(messages), signal: ac.signal,
        onEvent: (ev) => { if (ev.type === 'text') streamed += ev.delta; stream.send(ev.type, ev); },
      });
      const id = db.addMessage(req.chat.id, 'assistant', r.text, r.meta);
      db.audit(req.user.id, project.id, 'chat', { command: r.meta.command || null, proposals: r.meta.proposals?.length || 0, model: r.meta.model || null });
      stream.send('done', { messageId: id, meta: r.meta, text: r.text });
    } catch (e) {
      const err = describeApiError(e);
      const aborted = err.code === 'aborted' || ac.signal.aborted;
      const text = aborted ? `${streamed}${streamed ? '\n\n' : ''}_Stopped._` : streamed;
      const id = db.addMessage(req.chat.id, 'assistant', text, { error: aborted ? null : err.message, code: err.code, stopped: aborted });
      if (!aborted) console.error('[chat]', err.code, err.message);
      stream.send(aborted ? 'done' : 'error', { messageId: id, message: err.message, code: err.code, meta: { stopped: aborted }, text });
    } finally {
      running.delete(req.chat.id);
      stream.end();
    }
  };
  api.post('/chats/:cid/messages', withChat, rateLimit('ai'), async (req, res) => {
    const content = str(req.body?.content, 20_000).trim();
    if (!content) throw bad('Message is empty');
    await runTurn(req, res, { content, replaceFrom: typeof req.body?.replaceFrom === 'string' ? req.body.replaceFrom : null });
  });
  api.post('/chats/:cid/regenerate', withChat, rateLimit('ai'), async (req, res) => runTurn(req, res, { regenerate: true }));
  api.post('/messages/:mid/feedback', (req, res) => {
    const m = db.getMessage(String(req.params.mid));
    if (!m || !db.getChat(req.user.id, m.chat_id)) throw bad('Message not found', 404);
    const v = req.body?.value;
    if (![1, -1, 0].includes(v)) throw bad('value must be 1, -1 or 0');
    db.setFeedback(m.id, v === 0 ? null : v);
    db.audit(req.user.id, null, 'feedback', { message: m.id, value: v });
    res.json({ ok: true });
  });

  // ----- proposals -----------------------------------------------------------------------------
  const proposalView = (p, ws) => ({ ...p, stale: p.status === 'pending' && (p.base_hash === 'new' ? ws.has(p.file) : !ws.has(p.file) || ws.hash(p.file) !== p.base_hash) });
  api.get('/projects/:pid/proposals', withProject, (req, res) => res.json(db.listProposals(req.user.id, req.project.id)));
  api.get('/proposals/:id', async (req, res) => {
    const p = db.getProposal(req.user.id, String(req.params.id));
    if (!p) throw bad('Proposal not found', 404);
    const { ws } = await projects.workspace(req.user.id, p.project_id);
    res.json(proposalView(p, ws));
  });
  api.post('/proposals/:id/accept', async (req, res) => {
    const p = db.getProposal(req.user.id, String(req.params.id));
    if (!p) throw bad('Proposal not found', 404);
    if (p.status !== 'pending') throw bad(`This proposal was already ${p.status}`, 409);
    const { ws } = await projects.workspace(req.user.id, p.project_id);
    if (proposalView(p, ws).stale) throw bad('The file changed after this proposal was made. Ask the assistant to redo the change.', 409);
    const content = typeof req.body?.content === 'string' ? str(req.body.content, 1_100_000) : p.proposed;
    await ws.write(p.file, content);
    db.updateProposal(p.id, { status: 'accepted', ...(content !== p.proposed ? { proposed: content } : {}) });
    db.audit(req.user.id, p.project_id, 'proposal_accept', { id: p.id, file: p.file, edited: content !== p.proposed });
    res.json({ ok: true, file: p.file, hash: ws.hash(p.file), files: ws.list() });
  });
  api.post('/proposals/:id/reject', (req, res) => {
    const p = db.getProposal(req.user.id, String(req.params.id));
    if (!p) throw bad('Proposal not found', 404);
    if (p.status !== 'pending') throw bad(`This proposal was already ${p.status}`, 409);
    db.updateProposal(p.id, { status: 'rejected' });
    db.audit(req.user.id, p.project_id, 'proposal_reject', { id: p.id, file: p.file });
    res.json({ ok: true });
  });

  // ----- definition on hover ----------------------------------------------------------------
  api.post('/projects/:pid/ai/define', withProject, rateLimit('define'), async (req, res) => {
    const rel = fileParam(req, req.body?.path);
    try {
      // not cancelled when the hover closes: the answer is cached for the next hover
      res.json(await assistant.define({ ws: req.ws, rel, line: int(req.body?.line, 1, 1_000_000), col: int(req.body?.col, 1, 10_000) }));
    } catch (e) { throw describeApiError(e); }
  });

  // ----- inline completion -------------------------------------------------------------------
  api.post('/projects/:pid/ai/complete', withProject, rateLimit('ai'), async (req, res) => {
    const rel = fileParam(req, req.body?.path);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      res.json(await assistant.complete({ ws: req.ws, rel, content: typeof req.body?.content === 'string' ? str(req.body.content, 1_100_000) : null, line: int(req.body?.line, 1, 1_000_000), col: int(req.body?.col, 1, 10_000), signal: ac.signal }));
    } catch (e) { throw describeApiError(e); }
  });

  api.use((_req, _res, next) => next(bad('Not found', 404)));
  app.use(errorHandler());
  return { app, projects, assistant };
}

/**
 * Every whole-word use of the word under the cursor in files of the same
 * language, outside comments. The fallback for words the analysis does not
 * track as symbols, such as keywords (DIVISION, MOVE, PIC) and literals.
 */
export function wordReferences(ws, lang, rel, line, col, limit = 1000) {
  const src = ws.read(rel).split('\n')[line - 1] || '';
  const wordRe = /[A-Za-z0-9][A-Za-z0-9_-]*/g;
  let m;
  let word = null;
  while ((m = wordRe.exec(src))) if (col >= m.index + 1 && col <= m.index + m[0].length) { word = m[0].replace(/-+$/, ''); break; }
  if (!word || isCommentAt(lang.id, src, col)) return [];
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_]|-[A-Za-z0-9])`, 'gi');
  const files = [rel, ...ws.filesOf(lang.id).filter((f) => f !== rel).sort()];
  const out = [];
  for (const f of files) {
    const lines = ws.read(f).split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const hit of lines[i].matchAll(re)) {
        if (isCommentAt(lang.id, lines[i], hit.index + 1)) continue;
        out.push({ file: f, line: i + 1, col: hit.index + 1, endCol: hit.index + 1 + word.length });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

