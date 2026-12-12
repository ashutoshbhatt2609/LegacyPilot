// SQLite storage (node:sqlite). All statements are parameterised.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, picture TEXT,
  provider TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, last_login INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_user ON projects(user_id);
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chats_project ON chats(project_id, updated_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}',
  feedback INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, created_at);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  chat_id TEXT, file TEXT NOT NULL, base_hash TEXT NOT NULL, original TEXT NOT NULL, proposed TEXT NOT NULL,
  summary TEXT NOT NULL, intent TEXT NOT NULL, status TEXT NOT NULL, validation TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS proposals_project ON proposals(project_id, created_at);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, project_id TEXT, action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, at);
`;

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function openDb(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'legacypilot.db'));
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);
  const json = (s, d = {}) => { try { return JSON.parse(s); } catch { return d; } };
  const now = () => Date.now();

  const api = {
    raw: db,
    // users
    upsertUser({ email, name, picture, provider }) {
      const existing = q('SELECT * FROM users WHERE email = ?').get(email);
      if (existing) {
        q('UPDATE users SET name = ?, picture = ?, last_login = ? WHERE id = ?').run(name, picture || null, now(), existing.id);
        return api.getUser(existing.id);
      }
      const id = newId('usr');
      q('INSERT INTO users (id, email, name, picture, provider, created_at, last_login) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, email, name, picture || null, provider, now(), now());
      return api.getUser(id);
    },
    getUser(id) {
      const u = q('SELECT * FROM users WHERE id = ?').get(id);
      return u ? { ...u, settings: json(u.settings) } : null;
    },
    updateSettings(id, settings) { q('UPDATE users SET settings = ? WHERE id = ?').run(JSON.stringify(settings), id); },
    deleteUser(id) { q('DELETE FROM users WHERE id = ?').run(id); },
    // sessions
    createSession(userId, userAgent, ttlMs) {
      const token = crypto.randomBytes(32).toString('base64url');
      const csrf = crypto.randomBytes(24).toString('base64url');
      q('INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)').run(sha256(token), userId, csrf, now(), now() + ttlMs, (userAgent || '').slice(0, 200));
      return { token, csrf };
    },
    getSession(token) {
      if (!token || token.length > 100) return null;
      const s = q('SELECT * FROM sessions WHERE id_hash = ?').get(sha256(token));
      if (!s) return null;
      if (s.expires_at < now()) { q('DELETE FROM sessions WHERE id_hash = ?').run(s.id_hash); return null; }
      return s;
    },
    deleteSession(token) { if (token) q('DELETE FROM sessions WHERE id_hash = ?').run(sha256(token)); },
    purgeSessions() { q('DELETE FROM sessions WHERE expires_at < ?').run(now()); },
    // projects
    createProject(userId, name, source) {
      const id = newId('prj');
      q('INSERT INTO projects (id, user_id, name, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, name, source, now(), now());
      return api.getProject(userId, id);
    },
    getProject(userId, id) { return q('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(id, userId) || null; },
    listProjects(userId) { return q('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC').all(userId); },
    touchProject(id) { q('UPDATE projects SET updated_at = ? WHERE id = ?').run(now(), id); },
    renameProject(userId, id, name) { q('UPDATE projects SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(name, now(), id, userId); },
    deleteProject(userId, id) { q('DELETE FROM projects WHERE id = ? AND user_id = ?').run(id, userId); },
    // chats
    createChat(userId, projectId, title) {
      const id = newId('cht');
      q('INSERT INTO chats (id, user_id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, projectId, title, now(), now());
      return api.getChat(userId, id);
    },
    getChat(userId, id) { return q('SELECT * FROM chats WHERE id = ? AND user_id = ?').get(id, userId) || null; },
    listChats(userId, projectId) {
      return q(`SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS message_count FROM chats c WHERE c.user_id = ? AND c.project_id = ? ORDER BY c.updated_at DESC`).all(userId, projectId);
    },
    searchChats(userId, projectId, query) {
      const like = `%${String(query).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return q(`SELECT c.*, (SELECT COUNT(*) FROM messages m2 WHERE m2.chat_id = c.id) AS message_count,
                  (SELECT substr(m.content, 1, 160) FROM messages m WHERE m.chat_id = c.id AND m.content LIKE ? ESCAPE '\\' ORDER BY m.created_at LIMIT 1) AS snippet
                FROM chats c WHERE c.user_id = ? AND c.project_id = ?
                  AND (c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.content LIKE ? ESCAPE '\\'))
                ORDER BY c.updated_at DESC LIMIT 50`).all(like, userId, projectId, like, like);
    },
    renameChat(userId, id, title) { q('UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(title, now(), id, userId); },
    touchChat(id) { q('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), id); },
    deleteChat(userId, id) { q('DELETE FROM chats WHERE id = ? AND user_id = ?').run(id, userId); },
    // messages
    addMessage(chatId, role, content, meta = {}) {
      const id = newId('msg');
      q('INSERT INTO messages (id, chat_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, chatId, role, content, JSON.stringify(meta), now());
      api.touchChat(chatId);
      return id;
    },
    listMessages(chatId) { return q('SELECT * FROM messages WHERE chat_id = ? ORDER BY rowid').all(chatId).map((m) => ({ ...m, meta: json(m.meta) })); },
    getMessage(id) { const m = q('SELECT * FROM messages WHERE id = ?').get(id); return m ? { ...m, meta: json(m.meta) } : null; },
    setFeedback(id, value) { q('UPDATE messages SET feedback = ? WHERE id = ?').run(value, id); },
    deleteMessagesFrom(chatId, messageId, { inclusive = true } = {}) {
      q(`DELETE FROM messages WHERE chat_id = ? AND rowid ${inclusive ? '>=' : '>'} (SELECT rowid FROM messages WHERE id = ? AND chat_id = ?)`).run(chatId, messageId, chatId);
    },
    // proposals
    createProposal(p) {
      const id = newId('prp');
      q(`INSERT INTO proposals (id, user_id, project_id, chat_id, file, base_hash, original, proposed, summary, intent, status, validation, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(id, p.userId, p.projectId, p.chatId || null, p.file, p.baseHash, p.original, p.proposed, p.summary, p.intent, JSON.stringify(p.validation || {}), now());
      return api.getProposal(p.userId, id);
    },
    getProposal(userId, id) { const p = q('SELECT * FROM proposals WHERE id = ? AND user_id = ?').get(id, userId); return p ? { ...p, validation: json(p.validation) } : null; },
    listProposals(userId, projectId) { return q('SELECT id, file, summary, intent, status, created_at, decided_at, chat_id FROM proposals WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 200').all(userId, projectId); },
    updateProposal(id, fields) {
      if (fields.proposed !== undefined) q('UPDATE proposals SET proposed = ? WHERE id = ?').run(fields.proposed, id);
      if (fields.validation !== undefined) q('UPDATE proposals SET validation = ? WHERE id = ?').run(JSON.stringify(fields.validation), id);
      if (fields.status !== undefined) q('UPDATE proposals SET status = ?, decided_at = ? WHERE id = ?').run(fields.status, fields.status === 'pending' ? null : now(), id);
    },
    // audit
    audit(userId, projectId, action, detail = {}) {
      q('INSERT INTO audit (user_id, project_id, action, detail, at) VALUES (?, ?, ?, ?, ?)').run(userId || null, projectId || null, action, JSON.stringify(detail).slice(0, 4000), now());
    },
    listAudit(userId, limit = 100) { return q('SELECT action, project_id, detail, at FROM audit WHERE user_id = ? ORDER BY at DESC LIMIT ?').all(userId, limit).map((a) => ({ ...a, detail: json(a.detail) })); },
    close() { db.close(); },
  };
  return api;
}
