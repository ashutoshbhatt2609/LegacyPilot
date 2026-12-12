// Shared client state and a tiny event bus.
export const state = {
  session: null,
  user: null,
  settings: {},
  projects: [],
  project: null,
  files: [],
  stats: null,
  chats: [],
  chatId: null,
  problems: [],
  suites: [],
  ai: { connected: false, model: '', fallbacks: false },
  features: {},
  commands: [],
  active: null, // { path, selection: {start,end}|null, cursorLine }
};

const listeners = new Map();
export function on(evt, fn) {
  if (!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(fn);
  return () => listeners.get(evt).delete(fn);
}
export function emit(evt, data) {
  for (const fn of listeners.get(evt) || []) {
    try { fn(data); } catch (e) { console.error(`listener for ${evt} failed`, e); }
  }
}

/** UI preferences that belong to this browser (sizes, collapsed panels). */
export const prefs = {
  get(key, fallback) { try { const v = localStorage.getItem(`lp.${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(`lp.${key}`, JSON.stringify(value)); } catch { /* private mode */ } },
};

export const pid = () => state.project?.id;
export function resolveFile(name) {
  if (!name) return null;
  const n = name.replace(/^\.\//, '');
  if (state.files.some((f) => f.path === n)) return n;
  const base = n.split('/').pop().toLowerCase();
  const hits = state.files.filter((f) => f.path.split('/').pop().toLowerCase() === base);
  return hits.length === 1 ? hits[0].path : null;
}
