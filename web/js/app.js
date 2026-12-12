// Bootstrap: read the session, then show sign-in or the workspace.
import { h, clear, toast } from './dom.js';
import { get, setCsrf } from './api.js';
import { state, on, emit } from './store.js';
import { renderLogin } from './login.js';
import { mountWorkspace } from './workspace.js';

const root = document.getElementById('root');
const media = window.matchMedia('(prefers-color-scheme: dark)');

export function applyTheme(theme = state.settings.theme || 'system') {
  const dark = theme === 'dark' || (theme === 'system' && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  try { localStorage.setItem('lp.themeCache', dark ? 'dark' : 'light'); } catch { /* ignore */ }
  emit('theme:changed', dark ? 'dark' : 'light');
}
media.addEventListener('change', () => applyTheme());
on('settings:changed', () => applyTheme());

let expiredShown = false;
on('auth:expired', () => {
  if (expiredShown) return;
  expiredShown = true;
  toast('Your session has ended. Sign in again to continue.', 'error', { action: { label: 'Sign in', run: () => location.reload() }, timeout: 60000 });
});

async function boot() {
  try { document.documentElement.dataset.theme = localStorage.getItem('lp.themeCache') || (media.matches ? 'dark' : 'light'); } catch { /* ignore */ }
  let s;
  try {
    s = await get('/api/session');
  } catch (e) {
    clear(root).append(h('div', { class: 'boot' }, h('div', { style: { textAlign: 'center' } }, h('p', null, e.message), h('button', { class: 'btn', onClick: () => location.reload() }, 'Retry'))));
    return;
  }
  state.session = s;
  state.ai = s.ai;
  state.features = s.features;
  state.commands = s.commands;
  setCsrf(s.csrf);
  if (!s.user) { renderLogin(root, s); return; }
  state.user = s.user;
  state.settings = s.user.settings || {};
  applyTheme();
  await mountWorkspace(root);
}

boot();
