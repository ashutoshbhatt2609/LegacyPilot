// Search palette, settings and help.
import { h, icon, clear, toast, modal, confirmDialog, formatDateTime, plural, initials } from './dom.js';
import { get, put, del, q } from './api.js';
import { state, on, emit, pid } from './store.js';
import { modelName } from './assistant.js';
import { aiName, aiLabel } from './checks.js';
import { newProjectDialog, newChat } from './project.js';

// ----- search palette ---------------------------------------------------------------------
let symbolCache = { key: null, list: [] };
on('files:changed', () => { symbolCache = { key: null, list: [] }; });
on('file:saved', () => { symbolCache = { key: null, list: [] }; });

async function symbols() {
  const key = pid();
  if (!key) return [];
  if (symbolCache.key === key) return symbolCache.list;
  const list = await get(`/api/projects/${key}/analysis/symbols`).catch(() => []);
  symbolCache = { key, list };
  return list;
}

function score(text, query) {
  const t = text.toLowerCase();
  const qv = query.toLowerCase();
  if (!qv) return 1;
  if (t === qv) return 100;
  const base = t.split('/').pop();
  if (base === qv) return 90;
  if (base.startsWith(qv)) return 80;
  if (t.startsWith(qv)) return 70;
  const i = t.indexOf(qv);
  if (i >= 0) return 60 - Math.min(i, 30);
  let j = 0;
  for (const ch of t) if (ch === qv[j]) j++;
  return j === qv.length ? 20 - Math.min(t.length - qv.length, 19) : 0;
}

const ACTIONS = () => [
  { label: 'New chat', icon: 'square-pen', run: () => newChat() },
  { label: 'New project', icon: 'folder-plus', run: () => newProjectDialog() },
  { label: 'Show the project map', icon: 'compass', run: () => emit('explore:open') },
  { label: 'Toggle sidebar', icon: 'panel-left-close', hint: 'Ctrl B', run: () => emit('sidebar:toggle') },
  { label: 'Toggle bottom panel', icon: 'panel-bottom-open', hint: 'Ctrl J', run: () => emit('panel:toggle') },
  { label: 'Toggle assistant', icon: 'panel-right-open', run: () => emit('assistant:toggle') },
  { label: 'Show problems', icon: 'triangle-alert', run: () => emit('panel:select', 'problems') },
  { label: 'Show test suites', icon: 'flask-conical', run: () => emit('panel:select', 'tests') },
  { label: 'Theme: light', icon: 'sun', run: () => saveSetting('theme', 'light') },
  { label: 'Theme: dark', icon: 'moon', run: () => saveSetting('theme', 'dark') },
  { label: 'Theme: follow the system', icon: 'monitor', run: () => saveSetting('theme', 'system') },
  { label: 'Settings', icon: 'settings', hint: 'Ctrl ,', run: () => openSettings() },
  { label: 'Keyboard shortcuts and help', icon: 'keyboard', run: () => openHelp() },
];

let paletteOpen = null;
export function openSearch(initial = '') {
  if (paletteOpen) { paletteOpen.input.focus(); return; }
  const input = h('input', { placeholder: 'Search files, symbols, chats and code. Type > for actions', 'aria-label': 'Search', value: initial });
  const res = h('div', { class: 'res', role: 'listbox' });
  const foot = h('div', { class: 'foot' },
    h('span', null, h('span', { class: 'kbd' }, '↑'), ' ', h('span', { class: 'kbd' }, '↓'), ' to move'),
    h('span', null, h('span', { class: 'kbd' }, 'Enter'), ' to open'),
    h('span', null, h('span', { class: 'kbd' }, 'Esc'), ' to close'),
    h('span', { class: 'spacer' }),
    h('span', null, state.project ? state.project.name : 'No project'));
  const box = h('div', { class: 'palette', role: 'dialog', 'aria-label': 'Search' }, h('div', { class: 'q' }, icon('search', 16), input), res, foot);
  const overlay = h('div', { class: 'overlay' }, box);
  let items = [];
  let sel = 0;
  let seq = 0;
  let timer = null;
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); paletteOpen = null; };
  const run = (it) => { close(); it.run(); };

  const paint = (sections) => {
    clear(res);
    items = [];
    for (const [title, list] of sections) {
      if (!list.length) continue;
      res.append(h('div', { class: 'sec' }, title));
      for (const it of list) {
        const idx = items.length;
        items.push(it);
        res.append(h('div', { class: `it ${idx === sel ? 'sel' : ''}`, role: 'option', onMousemove: () => { if (sel !== idx) { sel = idx; mark(); } }, onClick: () => run(it) },
          icon(it.icon, 15), h('span', { class: 'main' }, it.label), it.sub ? h('span', { class: 'sub' }, it.sub) : null));
      }
    }
    if (!items.length) res.append(h('div', { class: 'panel-empty small', style: { padding: '24px' } }, input.value.trim() ? 'No matches.' : 'Type to search.'));
  };
  const mark = () => res.querySelectorAll('.it').forEach((n, i) => n.classList.toggle('sel', i === sel));

  const local = async (query) => {
    if (query.startsWith('>')) {
      const qv = query.slice(1).trim();
      return [['Actions', ACTIONS().map((a) => ({ ...a, s: score(a.label, qv) })).filter((a) => a.s > 0).sort((a, b) => b.s - a.s).map((a) => ({ icon: a.icon, label: a.label, sub: a.hint || '', run: a.run }))]];
    }
    if (!state.project) return [['Actions', ACTIONS().slice(0, 2).map((a) => ({ icon: a.icon, label: a.label, run: a.run }))]];
    const files = state.files.map((f) => ({ f, s: score(f.path, query) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, query ? 8 : 6)
      .map(({ f }) => ({ icon: f.kind === 'copybook' ? 'book-open' : f.language ? 'file-code' : 'file-text', label: f.path.split('/').pop(), sub: f.path, run: () => emit('open-file', { path: f.path }) }));
    const out = [['Files', files]];
    if (query) {
      const syms = (await symbols()).map((x) => ({ x, s: score(x.name, query) })).filter((x) => x.s >= 20).sort((a, b) => b.s - a.s).slice(0, 10)
        .map(({ x }) => ({ icon: x.kind === 'paragraph' ? 'hash' : x.kind === 'record' || x.kind === 'field' ? 'table' : x.kind === 'condition' ? 'circle-dot' : 'braces', label: x.name, sub: `${x.kind}${x.container ? ` in ${x.container}` : ''} · ${x.file.split('/').pop()}:${x.line}`, run: () => emit('open-file', { path: x.file, line: x.line }) }));
      out.push(['Symbols', syms]);
    } else {
      out.push(['Recent chats', state.chats.slice(0, 5).map((c) => ({ icon: 'message-square', label: c.title, sub: formatDateTime(c.updated_at), run: () => emit('chat:select', { id: c.id, focus: true }) }))]);
    }
    return out;
  };

  const update = async () => {
    const query = input.value.trim();
    const my = ++seq;
    sel = 0;
    const sections = await local(query);
    if (my !== seq) return;
    paint(sections);
    clearTimeout(timer);
    if (!state.project || query.length < 2 || query.startsWith('>')) return;
    timer = setTimeout(async () => {
      const [chats, code] = await Promise.all([
        get(`/api/projects/${pid()}/chats?${q({ q: query })}`).catch(() => []),
        get(`/api/projects/${pid()}/search?${q({ q: query })}`).catch(() => []),
      ]);
      if (my !== seq) return;
      const keep = items[sel];
      sections.push(['Chats', chats.slice(0, 5).map((c) => ({ icon: 'message-square', label: c.title, sub: c.snippet ? c.snippet.replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : formatDateTime(c.updated_at), run: () => emit('chat:select', { id: c.id, focus: true }) }))]);
      sections.push([`Code (${code.length}${code.length >= 300 ? '+' : ''})`, code.slice(0, 30).map((m) => ({ icon: 'text-search', label: m.text.trim() || '(blank line)', sub: `${m.file.split('/').pop()}:${m.line}`, run: () => emit('open-file', { path: m.file, line: m.line, col: m.col }) }))]);
      paint(sections);
      const i = items.indexOf(keep);
      sel = i >= 0 ? i : 0;
      mark();
    }, 180);
  };

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); if (items.length) { sel = (sel + 1) % items.length; mark(); res.querySelectorAll('.it')[sel]?.scrollIntoView({ block: 'nearest' }); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { sel = (sel - 1 + items.length) % items.length; mark(); res.querySelectorAll('.it')[sel]?.scrollIntoView({ block: 'nearest' }); } }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) run(items[sel]); }
  };
  input.addEventListener('input', update);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  paletteOpen = { input };
  input.focus();
  update();
}

// ----- settings ---------------------------------------------------------------------------
export async function saveSetting(key, value) {
  try {
    const next = await put('/api/settings', { [key]: value });
    state.settings = next;
    state.user.settings = next;
    emit('settings:changed', key);
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

function seg(key, options, fallback = options[0][0]) {
  const el = h('div', { class: 'seg', role: 'radiogroup' });
  const paint = () => {
    clear(el);
    const cur = state.settings[key] ?? fallback;
    for (const [v, label] of options) el.append(h('button', { type: 'button', class: cur === v ? 'on' : '', role: 'radio', 'aria-checked': String(cur === v), onClick: async () => { if (await saveSetting(key, v)) paint(); } }, label));
  };
  paint();
  return el;
}
function sw(key, fallback = false) {
  const b = h('button', { type: 'button', class: 'switch', role: 'switch' });
  const paint = () => { const v = state.settings[key] ?? fallback; b.classList.toggle('on', !!v); b.setAttribute('aria-checked', String(!!v)); };
  b.addEventListener('click', async () => { const v = !(state.settings[key] ?? fallback); if (await saveSetting(key, v)) paint(); });
  paint();
  return b;
}
let rowSeq = 0;
/** A settings row; a form control (switch, select, option group) is named and described by the row's text. */
function row(title, desc, control) {
  const id = `set-${++rowSeq}`;
  if (control.matches('select, [role=switch], [role=radiogroup]')) {
    control.setAttribute('aria-labelledby', `${id}-t`);
    if (desc) control.setAttribute('aria-describedby', `${id}-d`);
  }
  return h('div', { class: 'set-row' }, h('div', { class: 'l' }, h('div', { class: 't', id: `${id}-t` }, title), desc ? h('div', { class: 'd', id: `${id}-d` }, desc) : null), control);
}

const ACTION_LABEL = {
  login: 'Signed in', logout: 'Signed out', project_create: 'Created a project', project_delete: 'Deleted a project', import: 'Imported files', file_save: 'Saved a file',
  file_rename: 'Renamed a file', file_delete: 'Deleted a file', run: 'Ran a program', tests_generate: 'Generated tests', tests_run: 'Ran a test suite', driver_save: 'Saved a test driver',
  chat: 'Asked the assistant', feedback: 'Rated an answer', proposal_create: 'Received a proposal', proposal_accept: 'Accepted a change', proposal_reject: 'Rejected a change',
};
function auditDetail(a) {
  const d = a.detail || {};
  return [d.file, d.unit, d.files !== undefined ? plural(d.files, 'file') : null, d.name, d.command ? `/${d.command}` : null].filter(Boolean).join(' · ');
}

export function openSettings(section = 'general') {
  const sections = [
    ['general', 'settings', 'General'],
    ['ai', 'message-square-text', 'Assistant'],
    ['account', 'user', 'Account'],
    ['about', 'info', 'About'],
  ];
  if (!sections.some(([k]) => k === section)) section = 'general';
  const nav = h('nav');
  const body = h('section');
  let navFocus = false;
  const render = async () => {
    clear(nav);
    for (const [k, ic, label] of sections) nav.append(h('button', { class: `nav-item ${k === section ? 'active' : ''}`, type: 'button', 'aria-current': k === section ? 'page' : null, onClick: () => { section = k; navFocus = true; render(); } }, icon(ic, 15), label));
    const active = nav.querySelector('.active');
    if (navFocus) { active.focus(); navFocus = false; }
    clear(body);
    if (section === 'general') {
      const size = h('select', { class: 'select', style: { width: '90px' }, onChange: (e) => saveSetting('editorFontSize', Number(e.target.value)) },
        Array.from({ length: 10 }, (_, i) => i + 11).map((n) => h('option', { value: n, selected: (state.settings.editorFontSize || 13) === n ? true : null }, `${n} px`)));
      body.append(h('h4', null, 'General'),
        row('Theme', 'Follow the operating system or pick one.', seg('theme', [['light', 'Light'], ['dark', 'Dark'], ['system', 'System']], 'system')),
        row('Font size', 'Applies to the editor and the diff review.', size),
        row('Word wrap', 'Wrap long lines. Fixed-format sources usually read better without it.', sw('wordWrap')),
        row('Minimap', 'Show an overview of the file at the right edge.', sw('minimap')));
    } else if (section === 'ai') {
      const ai = state.ai;
      body.append(h('h4', null, 'Assistant'),
        h('div', { class: `notice ${ai.connected ? '' : 'warn'}`, style: { margin: '10px 0 6px' } }, h('span', { class: `status-dot ${ai.connected ? 'on' : 'off'}`, style: { marginTop: '5px' } }),
          h('span', null, ai.connected
            ? `Connected to ${aiLabel(ai)}${ai.fallbacks ? '. Server-side fallbacks are on: if the model declines a request, the API retries it with a fallback model.' : '.'}${ai.provider === 'gemini' ? ` ${'Source code in your requests is sent to Google. On the Gemini API free tier, Google may use that content to improve its products; use a paid key for code that must not leave your control.'}` : ''}`
            : ai.provider === 'gemini'
              ? ['Gemini is not connected on this server. The administrator sets ', h('code', null, 'GEMINI_API_KEY'), ', then restarts LegacyPilot. Commands that run on the built-in engines keep working.']
              : ['Claude is not connected on this server. The administrator signs in with ', h('code', null, 'ant auth login'), ' or sets ', h('code', null, 'ANTHROPIC_API_KEY'), ', then restarts LegacyPilot. Commands that run on the built-in engines keep working.'])),
        row('Effort', `How much reasoning ${aiName(ai)} spends per answer. Low answers fastest. Edits always use at least High.`, seg('effort', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], ai.defaultEffort || 'medium')),
        row('Definitions on hover', `Add a one-line ${aiName(ai)} definition under the hover text for any name in the code. Answers are cached, so a second hover is instant.`, sw('aiHover', true)),
        row('Inline suggestions', 'Ghost-text code completion in the editor. On request uses Alt+\\.', seg('inlineSuggestions', [['off', 'Off'], ['manual', 'On request'], ['auto', 'As you type']], 'manual')),
        row('Show reasoning', `Show a summary of ${aiName(ai)}’s reasoning while it answers.`, sw('showReasoning', true)));
    } else if (section === 'account') {
      const u = state.user;
      body.append(h('h4', null, 'Account'),
        h('div', { class: 'row', style: { margin: '12px 0 16px', gap: '12px' } }, h('span', { class: 'avatar', style: { width: '40px', height: '40px', fontSize: '14px' } }, u.picture ? h('img', { src: u.picture, alt: '', referrerpolicy: 'no-referrer' }) : initials(u.name)),
          h('div', null, h('div', { style: { fontWeight: 600 } }, u.name), h('div', { class: 'muted small' }, u.email))),
        h('dl', { class: 'kv' }, h('dt', null, 'Sign-in'), h('dd', null, u.provider === 'google' ? 'Google account' : 'Local single-user mode'), h('dt', null, 'Projects'), h('dd', null, String(state.projects.length))),
        h('h4', { style: { marginTop: '22px' } }, 'Recent activity'));
      const act = h('div', { class: 'panel-empty small' }, icon('loader-circle', 16, 'spin'), 'Loading…');
      body.append(act);
      get('/api/account/activity').then((list) => {
        const projects = new Map(state.projects.map((p) => [p.id, p.name]));
        act.replaceWith(list.length ? h('div', { class: 'table-box', style: { maxHeight: '260px', overflow: 'auto', marginTop: '8px' } }, h('table', { class: 'ptable' },
          h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Activity'), h('th', null, 'Project'), h('th', null, 'Details'))),
          h('tbody', null, list.map((a) => h('tr', null, h('td', { style: { whiteSpace: 'nowrap' } }, formatDateTime(a.at)), h('td', null, ACTION_LABEL[a.action] || a.action), h('td', null, projects.get(a.project_id) || (a.project_id ? 'Deleted project' : '–')), h('td', { class: 'cellcode' }, auditDetail(a) || '–'))))))
          : h('div', { class: 'muted small' }, 'No activity yet.'));
      }).catch((e) => act.replaceWith(h('div', { class: 'muted small' }, e.message)));
      body.append(h('h4', { style: { marginTop: '22px', color: 'var(--danger)' } }, 'Delete account'),
        row('Delete your account and data', 'Removes your projects, chats, test suites, proposals and settings from this server. This cannot be undone.',
          h('button', { class: 'btn btn-danger', onClick: async () => {
            const ok = await confirmDialog({ title: 'Delete account', message: `Delete your account and ${plural(state.projects.length, 'project')} permanently? This cannot be undone.`, confirmLabel: 'Delete everything', danger: true });
            if (!ok) return;
            try { await del('/api/account'); location.href = '/'; } catch (e) { toast(e.message, 'error'); }
          } }, 'Delete account')));
    } else {
      const f = state.features;
      body.append(h('h4', null, 'About LegacyPilot'),
        h('p', { class: 'muted', style: { margin: '4px 0 16px' } }, 'An assistant for maintaining COBOL and FORTRAN: explanations grounded in the project, validated edits reviewed as diffs, and generated regression suites.'),
        h('dl', { class: 'kv' },
          h('dt', null, 'Version'), h('dd', null, state.session.version),
          h('dt', null, 'Languages'), h('dd', null, (state.languages || []).map((l) => `${l.name} (${[...new Set(l.extensions.concat(...(l.variants || []).map((v) => v.extensions)))].join(' ')})`).join(', ') || 'COBOL, FORTRAN'),
          h('dt', null, 'COBOL runtime'), h('dd', null, `${f.cobolRuntime}: decimal arithmetic, PICTURE editing, CALL/USING, sequential files`),
          h('dt', null, 'FORTRAN compiler'), h('dd', null, f.gfortran ? f.gfortran : 'gfortran is not installed; FORTRAN is checked statically and tests cannot run'),
          h('dt', null, 'Native execution'), h('dd', null, f.nativeExec ? 'Allowed (compiled test drivers run on this server)' : 'Disabled by the administrator'),
          h('dt', null, 'AI model'), h('dd', null, state.ai.connected ? aiLabel(state.ai) : 'Not connected'),
          h('dt', null, 'Your data'), h('dd', null, `Projects, chats and suites are stored on this LegacyPilot server. ${state.ai.provider === 'gemini' ? 'Source code in your requests is sent to Google. On the Gemini API free tier, Google may use that content to improve its products; use a paid key for code that must not leave your control.' : 'Source code is sent to Anthropic only when you use a Claude feature.'}`)));
    }
    // the nav is a horizontal strip on narrow screens; measured once the section is filled
    if (nav.scrollWidth > nav.clientWidth) active.scrollIntoView({ block: 'nearest', inline: 'center' });
  };
  render();
  modal({ title: 'Settings', body: h('div', { class: 'settings' }, nav, body), size: 'wide', flush: true });
}

// ----- help -------------------------------------------------------------------------------
export function openHelp() {
  const keys = [
    ['Search files, symbols, chats and code', 'Ctrl P'], ['Run an action', 'Ctrl P then >'], ['Ask the assistant about the selection', 'Ctrl L'],
    ['Edit the selection with AI', 'Ctrl I'], ['Explain the file or selection', 'Ctrl Shift E'], ['Suggest code at the cursor', 'Alt \\'],
    ['Go to definition', 'F12'], ['Find all references', 'Shift F12'], ['Save', 'Ctrl S'], ['Toggle sidebar', 'Ctrl B'], ['Toggle bottom panel', 'Ctrl J'], ['Settings', 'Ctrl ,'],
  ];
  const kbd = (s) => s.split(' ').map((k) => (k === 'then' ? h('span', { class: 'muted' }, ' then ') : h('span', { class: 'kbd' }, k)));
  const steps = [
    ['Static checks', 'Column rules (sequence area, Area A/B, column 72), divisions, data definitions, undefined names and paragraph flow.'],
    ['Compiler', 'FORTRAN is compiled with gfortran when it is installed; COBOL is parsed by the built-in front end.'],
    ['Behaviour', 'Boundary cases are generated from PICTURE clauses, conditions and comparisons, then run through the original and the changed code. Any difference in outputs is listed per case.'],
    ['Impact', 'Programs that copy a changed copybook or call a changed program are re-checked too.'],
  ];
  modal({
    title: 'Help', size: 'wide',
    body: h('div', { class: 'help' },
      h('div', null, h('h4', null, 'Keyboard shortcuts'), h('div', { class: 'shortcut-list' }, keys.map(([l, k]) => h('div', null, h('span', null, l), h('span', { class: 'row', style: { gap: '4px' } }, kbd(k)))))),
      h('div', null,
        h('h4', null, 'Assistant commands'),
        h('div', { class: 'table-box' }, h('table', { class: 'ptable' }, h('tbody', null, state.commands.map((c) => h('tr', null, h('td', { class: 'num', style: { whiteSpace: 'nowrap' } }, c.usage), h('td', null, c.description), h('td', { class: 'muted', style: { whiteSpace: 'nowrap' } }, c.ai === 'required' ? 'Claude' : c.ai === 'optional' ? 'Claude or built-in' : 'Built-in')))))),
        h('h4', { style: { marginTop: '18px' } }, 'How a proposed change is validated'),
        h('ol', { class: 'steps-list' }, steps.map(([t, d]) => h('li', null, h('b', null, t), h('span', null, d)))),
        h('p', { class: 'muted small', style: { marginTop: '12px' } }, 'Nothing is written to a file until you accept the change in the diff review.'))),
  });
}
