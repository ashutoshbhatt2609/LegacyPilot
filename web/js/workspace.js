// Workspace layout: sidebar | editor + bottom panel | assistant, status bar.
import { h, icon, clear, resizer, toast, plural, tip } from './dom.js';
import { state, on, emit, prefs } from './store.js';
import { createSidebar } from './sidebar.js';
import { createEditor } from './editor.js';
import { createPanel } from './panels.js';
import { createAssistant } from './assistant.js';
import { aiLabel } from './checks.js';
import { loadProjects, openProject, newProjectDialog, newChat } from './project.js';
import { openSearch, openSettings, openHelp } from './dialogs.js';
import { initReview } from './review.js';

export async function mountWorkspace(root) {
  const app = h('div', { id: 'app' });
  const sidebar = createSidebar();
  const editor = createEditor();
  const panel = createPanel();
  const assistant = createAssistant();
  const center = h('main', { class: 'center' }, editor.el, panel.el);
  const status = createStatusbar();
  app.append(sidebar.el, center, assistant.el, status);
  clear(root).append(app);
  initReview();

  // sizes and visibility
  const css = document.documentElement.style;
  css.setProperty('--sidebar-w', `${prefs.get('sidebarW', 260)}px`);
  css.setProperty('--assistant-w', `${prefs.get('assistantW', 420)}px`);
  css.setProperty('--panel-h', `${prefs.get('panelH', 240)}px`);
  const setCollapsed = (v) => { app.classList.toggle('sidebar-collapsed', v); prefs.set('sidebarCollapsed', v); emit('layout:changed'); };
  const narrow = window.matchMedia('(max-width: 860px)');
  const setAssistant = (v, user = false) => {
    app.classList.toggle('assistant-hidden', !v);
    app.classList.toggle('assistant-open-mobile', !!v && user && narrow.matches);
    if (!narrow.matches) prefs.set('assistantOpen', v);
    emit('layout:changed');
    emit('assistant:visibility', v);
  };
  const setPanel = (v) => { center.classList.toggle('panel-hidden', !v); prefs.set('panelOpen', v); emit('layout:changed'); emit('panel:visibility', v); };
  setCollapsed(prefs.get('sidebarCollapsed', false));
  setAssistant(prefs.get('assistantOpen', true));
  setPanel(prefs.get('panelOpen', true));
  on('sidebar:toggle', () => setCollapsed(!app.classList.contains('sidebar-collapsed')));
  on('assistant:toggle', (v) => {
    const open = narrow.matches ? app.classList.contains('assistant-open-mobile') : !app.classList.contains('assistant-hidden');
    setAssistant(typeof v === 'boolean' ? v : !open, true);
  });
  on('panel:toggle', (v) => setPanel(typeof v === 'boolean' ? v : center.classList.contains('panel-hidden')));
  on('panel:show', () => setPanel(true));

  // resizers
  const sbR = resizer('v', {
    onDrag: (e) => { if (app.classList.contains('sidebar-collapsed')) return; const w = Math.max(200, Math.min(420, e.clientX)); css.setProperty('--sidebar-w', `${w}px`); },
    onEnd: () => prefs.set('sidebarW', parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'), 10)),
  });
  sbR.style.right = '-3px';
  sidebar.el.append(sbR);
  const asR = resizer('v', {
    onDrag: (e) => { const w = Math.max(320, Math.min(760, window.innerWidth - e.clientX)); css.setProperty('--assistant-w', `${w}px`); },
    onEnd: () => prefs.set('assistantW', parseInt(getComputedStyle(document.documentElement).getPropertyValue('--assistant-w'), 10)),
  });
  asR.style.left = '-3px';
  assistant.el.append(asR);
  const pR = resizer('h', {
    onDrag: (e) => { const top = center.getBoundingClientRect().top; const hgt = Math.max(120, Math.min(window.innerHeight * 0.7, center.getBoundingClientRect().bottom - e.clientY)); if (e.clientY > top + 120) css.setProperty('--panel-h', `${hgt}px`); },
    onEnd: () => prefs.set('panelH', parseInt(getComputedStyle(document.documentElement).getPropertyValue('--panel-h'), 10)),
  });
  pR.style.top = '-3px';
  panel.el.append(pR);

  // global shortcuts (the editor registers the same ones while it has focus)
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'p' && !e.shiftKey) { e.preventDefault(); openSearch(); }
    else if (k === 'l' && !e.shiftKey) { e.preventDefault(); emit('assistant:focus'); }
    else if (k === 'b' && !e.shiftKey) { e.preventDefault(); emit('sidebar:toggle'); }
    else if (k === 'j' && !e.shiftKey) { e.preventDefault(); emit('panel:toggle'); }
    else if (k === 's' && !e.shiftKey) { e.preventDefault(); emit('editor:save'); }
    else if (k === ',') { e.preventDefault(); openSettings(); }
  });
  on('ui:search', () => openSearch());
  on('ui:settings', (section) => openSettings(section));
  on('ui:help', () => openHelp());
  on('ui:new-project', () => newProjectDialog());

  // initial project
  await loadProjects();
  const last = prefs.get('project', null);
  const target = state.projects.find((p) => p.id === last) || state.projects[0];
  if (target) {
    try { await openProject(target.id); } catch (e) { toast(e.message, 'error'); emit('project:opened', null); }
  } else emit('project:opened', null);
  on('project:opened', (p) => { if (p) newChatIfNone(); });
  if (state.project) newChatIfNone();
}

function newChatIfNone() {
  if (state.chats.length) emit('chat:select', { id: state.chats[0].id, focus: false });
  else newChat({ focus: false });
}

function createStatusbar() {
  const el = h('footer', { class: 'statusbar' });
  const project = h('span', { class: 'si project' });
  const problems = h('button', { class: 'si', onClick: () => emit('panel:select', 'problems') });
  const tests = h('button', { class: 'si', onClick: () => emit('panel:select', 'tests') });
  // 'wide' items are dropped on phone-sized screens so the panel and assistant toggles stay reachable
  const cursor = h('span', { class: 'si wide' });
  const lang = h('span', { class: 'si wide' });
  const dirty = h('span', { class: 'si wide', hidden: true }, icon('circle-dot', 12), 'Unsaved: analysis shows the saved version');
  const ai = h('button', { class: 'si wide', onClick: () => openSettings('ai') });
  const tool = h('span', { class: 'si wide' });
  const togglePanel = h('button', { class: 'si', onClick: () => emit('panel:toggle') }, icon('panel-bottom-open', 13));
  const toggleAssistant = h('button', { class: 'si', onClick: () => emit('assistant:toggle') }, icon('panel-right-open', 13));
  tip(togglePanel, 'Toggle panel  Ctrl J');
  tip(toggleAssistant, 'Toggle assistant');
  el.append(project, problems, tests, h('span', { class: 'spacer' }), dirty, cursor, lang, h('span', { class: 'si wide' }, 'Latin-1'), tool, ai, togglePanel, toggleAssistant);

  const renderProblems = () => {
    const e = state.problems.filter((p) => p.severity === 'error').length;
    const w = state.problems.filter((p) => p.severity === 'warning').length;
    clear(problems).append(icon('circle-x', 12), String(e), icon('triangle-alert', 12), String(w));
    problems.hidden = !state.project;
  };
  const renderTests = () => {
    const runs = state.suites.filter((s) => s.lastRun);
    const failed = runs.reduce((a, s) => a + s.lastRun.failed, 0);
    clear(tests).append(icon('flask-conical', 12), state.suites.length ? `${plural(state.suites.length, 'suite')}${runs.length ? (failed ? ` · ${failed} failing` : ' · passing') : ''}` : 'No test suites');
    tests.hidden = !state.project;
  };
  const renderProject = () => { clear(project).append(icon('folder', 12), h('span', { class: 'lbl' }, state.project ? state.project.name : 'No project')); };
  const renderAi = () => {
    clear(ai).append(h('span', { class: `status-dot ${state.ai.connected ? 'on' : 'off'}` }), state.ai.connected ? aiLabel(state.ai) : 'AI offline');
  };
  const renderTool = () => { tool.hidden = !state.features.gfortran; tool.textContent = state.features.gfortran ? state.features.gfortran.replace(/^GNU Fortran \([^)]*\)\s*/, 'gfortran ') : ''; };
  on('problems:changed', renderProblems);
  on('suites:changed', renderTests);
  on('project:opened', () => { renderProject(); renderProblems(); renderTests(); });
  on('project:renamed', renderProject);
  on('cursor:changed', (c) => { cursor.textContent = c ? `Ln ${c.line}, Col ${c.col}${c.sel ? ` (${c.sel} selected)` : ''}` : ''; });
  on('active:changed', (a) => { lang.textContent = a?.language ? a.language.toUpperCase() : ''; cursor.textContent = a ? cursor.textContent : ''; });
  on('dirty:changed', (d) => { dirty.hidden = !d; });
  renderProject(); renderProblems(); renderTests(); renderAi(); renderTool();
  return el;
}
