// Editor: Monaco with COBOL/FORTRAN grammars, tabs, language services backed
// by the analysis API, diagnostics, AI inline completion and edit actions.
import { h, icon, iconBtn, clear, toast, confirmDialog, plural } from './dom.js';
import { get, post, put, q } from './api.js';
import { state, on, emit, pid } from './store.js';
import { loadProblems, newProjectDialog, createProject } from './project.js';
import { renderExplore } from './explore.js';
import { aiName } from './checks.js';

let monaco = null;
let monacoPromise = null;
export function loadMonaco() {
  if (monacoPromise) return monacoPromise;
  monacoPromise = new Promise((resolve, reject) => {
    window.MonacoEnvironment = { getWorker: () => new Worker('/vendor/monaco-worker.js') };
    window.require.config({ paths: { vs: '/vendor/monaco/vs' } });
    window.require(['vs/editor/editor.main'], () => { monaco = window.monaco; resolve(monaco); }, reject);
  });
  return monacoPromise;
}

const EXPLORE = '__explore__';
const extToLang = new Map();
const langIds = [];
const editorHints = new Map(); // language id -> { wordPattern, lineComment, rulers } from the plugin
let languagesReady = null;

function themeName() { return document.documentElement.dataset.theme === 'dark' ? 'lp-dark' : 'lp-light'; }

function defineThemes() {
  const rules = (dark) => [
    { token: 'comment', foreground: dark ? '6f7681' : '8a8f98', fontStyle: 'italic' },
    { token: 'comment.sequence', foreground: dark ? '4b5059' : 'b7bac1' },
    { token: 'keyword', foreground: dark ? '8fb0ff' : '2a4fb3' },
    { token: 'type', foreground: dark ? 'e3b072' : '8a4b0f' },
    { token: 'string', foreground: dark ? '8fd19e' : '1f7a3d' },
    { token: 'number', foreground: dark ? 'f0a27a' : '9a3412' },
    { token: 'number.label', foreground: dark ? 'c4a7ff' : '6d28d9' },
    { token: 'constant', foreground: dark ? 'f0a27a' : '9a3412' },
    { token: 'operator', foreground: dark ? 'a9a9b2' : '52525b' },
    { token: 'delimiter', foreground: dark ? '8a8a94' : '71717a' },
    { token: 'identifier', foreground: dark ? 'e6e6ea' : '17171a' },
  ];
  monaco.editor.defineTheme('lp-light', {
    base: 'vs', inherit: true, rules: rules(false),
    colors: { 'editor.background': '#ffffff', 'editorLineNumber.foreground': '#a8a8b0', 'editorLineNumber.activeForeground': '#3f3f46', 'editor.lineHighlightBackground': '#f6f6f8', 'editor.lineHighlightBorder': '#00000000', 'editorRuler.foreground': '#ececf0', 'editorIndentGuide.background1': '#efeff2', 'editor.selectionBackground': '#d6e1fa', 'editor.inactiveSelectionBackground': '#e8eefb', 'editorWidget.background': '#ffffff', 'editorWidget.border': '#d1d1d7', 'editorHoverWidget.background': '#ffffff', 'editorHoverWidget.border': '#d1d1d7', 'editorSuggestWidget.background': '#ffffff', 'editorSuggestWidget.border': '#d1d1d7', 'editorSuggestWidget.selectedBackground': '#eef2fb', 'editorGutter.background': '#ffffff', 'scrollbarSlider.background': '#d1d1d766', 'diffEditor.insertedTextBackground': '#1b7a4524', 'diffEditor.removedTextBackground': '#c4352b22', 'diffEditor.insertedLineBackground': '#1b7a4512', 'diffEditor.removedLineBackground': '#c4352b10', 'editorGhostText.foreground': '#9a9aa3' },
  });
  monaco.editor.defineTheme('lp-dark', {
    base: 'vs-dark', inherit: true, rules: rules(true),
    colors: { 'editor.background': '#111215', 'editorLineNumber.foreground': '#55565e', 'editorLineNumber.activeForeground': '#b0b0b9', 'editor.lineHighlightBackground': '#18191d', 'editor.lineHighlightBorder': '#00000000', 'editorRuler.foreground': '#1f2025', 'editorIndentGuide.background1': '#1f2025', 'editor.selectionBackground': '#2b3a63', 'editor.inactiveSelectionBackground': '#222b45', 'editorWidget.background': '#16171b', 'editorWidget.border': '#383941', 'editorHoverWidget.background': '#16171b', 'editorHoverWidget.border': '#383941', 'editorSuggestWidget.background': '#16171b', 'editorSuggestWidget.border': '#383941', 'editorSuggestWidget.selectedBackground': '#24262d', 'editorGutter.background': '#111215', 'diffEditor.insertedTextBackground': '#4fcf8626', 'diffEditor.removedTextBackground': '#ff6b5e24', 'diffEditor.insertedLineBackground': '#4fcf8612', 'diffEditor.removedLineBackground': '#ff6b5e12', 'editorGhostText.foreground': '#6c6c76' },
  });
}

export function ensureLanguages() {
  if (languagesReady) return languagesReady;
  languagesReady = (async () => {
    await loadMonaco();
    defineThemes();
    const langs = await get('/api/languages');
    const register = (id, extensions, grammar, hints) => {
      monaco.languages.register({ id, extensions });
      monaco.languages.setMonarchTokensProvider(id, grammar);
      editorHints.set(id, hints || null);
      monaco.languages.setLanguageConfiguration(id, {
        wordPattern: hints?.wordPattern ? new RegExp(hints.wordPattern) : id === 'cobol' ? /[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9]|[A-Za-z0-9]/ : /[A-Za-z_][A-Za-z0-9_]*/,
        comments: hints?.lineComment ? { lineComment: hints.lineComment } : id === 'fortran-free' ? { lineComment: '!' } : undefined,
        brackets: [['(', ')']],
        autoClosingPairs: [{ open: '(', close: ')' }, { open: '"', close: '"', notIn: ['string'] }, { open: "'", close: "'", notIn: ['string', 'comment'] }],
      });
      for (const e of extensions) extToLang.set(e.toLowerCase(), id);
      langIds.push(id);
    };
    for (const l of langs) {
      register(l.id, l.extensions, l.grammar, l.editor);
      for (const v of l.variants || []) register(v.id, v.extensions, v.grammar, v.editor);
    }
    state.languages = langs;
    registerProviders();
    monaco.editor.setTheme(themeName());
  })();
  return languagesReady;
}

export function langForPath(path) {
  const m = path.toLowerCase().match(/\.[a-z0-9]+$/);
  return (m && extToLang.get(m[0])) || 'plaintext';
}
const uriFor = (path) => monaco.Uri.from({ scheme: 'lp', path: `/${path}` });
const pathOf = (model) => (model?.uri?.scheme === 'lp' ? decodeURIComponent(model.uri.path.slice(1)) : null);

export function rulersFor(langId, path) {
  if (langId === 'cobol') return /\.(cpy|copy|cbl|cob|cobol|ccp)$/i.test(path) ? [6, 7, 11, 72] : [];
  if (langId === 'fortran') return [5, 6, 72];
  return editorHints.get(langId)?.rulers || [];
}

/** Colours a fenced code block whose language is a registered language id or file extension. */
export function colorizeInto(codeEl, text, lang) {
  if (!monaco) return;
  const l = String(lang || '').toLowerCase();
  const id = langIds.includes(l) ? l : extToLang.get(`.${l}`) || (l === 'cobol' ? 'cobol' : null);
  if (!id) return;
  monaco.editor.colorize(text, id, { tabSize: 4 }).then((html) => { codeEl.innerHTML = html; }).catch(() => {});
}

// ----- editor component -------------------------------------------------------------
const models = new Map(); // path -> { model, hash, saved, language, view }
let editor = null;
let tabs = [];
let activePath = null;

async function ensureModel(path) {
  if (models.has(path)) return models.get(path);
  const data = await get(`/api/projects/${pid()}/files/content?${q({ path })}`);
  const uri = uriFor(path);
  let model = monaco.editor.getModel(uri);
  if (model) model.setValue(data.content);
  else model = monaco.editor.createModel(data.content, langForPath(path), uri);
  model.updateOptions({ tabSize: 4, insertSpaces: true });
  const entry = { path, model, hash: data.hash, saved: model.getAlternativeVersionId(), language: data.language, view: null };
  models.set(path, entry);
  model.onDidChangeContent(() => markDirty(entry));
  applyMarkers(entry);
  return entry;
}

const isDirty = (e) => e && e.model.getAlternativeVersionId() !== e.saved;
function markDirty(entry) {
  const d = isDirty(entry);
  if (entry.lastDirty !== d) { entry.lastDirty = d; emit('dirty:set', { path: entry.path, dirty: d }); }
  if (entry.path === activePath) emit('dirty:changed', d);
  renderTabsSoon();
}

const SEV = () => ({ error: monaco.MarkerSeverity.Error, warning: monaco.MarkerSeverity.Warning, info: monaco.MarkerSeverity.Info, hint: monaco.MarkerSeverity.Hint });
function applyMarkers(entry) {
  if (!monaco) return;
  const sev = SEV();
  const list = state.problems.filter((p) => p.file === entry.path);
  monaco.editor.setModelMarkers(entry.model, 'legacypilot', list.map((d) => ({
    severity: sev[d.severity] ?? sev.info, message: d.message, code: d.code, source: d.source === 'gfortran' ? 'gfortran' : 'LegacyPilot',
    startLineNumber: d.line, startColumn: d.col || 1, endLineNumber: d.endLine || d.line, endColumn: Math.max((d.endCol || (d.col || 1) + 1), (d.col || 1) + 1),
  })));
}

export function getActiveContext() {
  if (!activePath || activePath === EXPLORE || !editor) return null;
  const sel = editor.getSelection();
  const hasSel = sel && !sel.isEmpty();
  return {
    file: activePath,
    selection: hasSel ? { start: sel.startLineNumber, end: sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber } : null,
    cursorLine: editor.getPosition()?.lineNumber || null,
  };
}
export function getEntry(path) { return models.get(path) || null; }

let renderTabsTimer = null;
function renderTabsSoon() { clearTimeout(renderTabsTimer); renderTabsTimer = setTimeout(() => emit('tabs:render'), 30); }

export function createEditor() {
  const tabsEl = h('div', { class: 'tabs', role: 'tablist' });
  const toolbar = h('div', { class: 'toolbar' });
  const tabbar = h('div', { class: 'tabbar' }, tabsEl, toolbar);
  const host = h('div', { class: 'editor-host with-crumbs' });
  const crumbs = h('div', { class: 'crumbs' });
  const emptyEl = h('div', { class: 'empty' });
  const exploreEl = h('div', { class: 'editor-host', hidden: true });
  const area = h('div', { class: 'editor-area' }, crumbs, host, exploreEl, emptyEl);
  const el = h('div', { style: { display: 'contents' } }, tabbar, area);
  let inlineAsk = null;

  const btn = {
    run: iconBtn('play', 'Run program', () => runActive()),
    tests: iconBtn('flask-conical', 'Generate tests', () => emit('assistant:command', { content: '/tests' })),
    explain: iconBtn('scan-search', 'Explain file or selection', () => emit('assistant:command', { content: '/explain' }), { shortcut: 'Ctrl Shift E' }),
    edit: iconBtn('pencil', 'Edit with AI', () => showInlineAsk(), { shortcut: 'Ctrl I' }),
    verify: iconBtn('shield-check', 'Verify unsaved changes', () => verifyActive()),
    save: iconBtn('save', 'Save', () => save(), { shortcut: 'Ctrl S' }),
  };
  toolbar.append(btn.run, btn.tests, btn.explain, btn.edit, h('span', { style: { width: '1px', height: '18px', background: 'var(--border)', margin: '0 4px' } }), btn.verify, btn.save);

  function updateToolbar() {
    const e = models.get(activePath);
    const src = !!(e && e.language);
    toolbar.hidden = !e;
    for (const k of ['run', 'tests', 'explain']) btn[k].disabled = !src;
    btn.edit.disabled = !src || !state.ai.connected;
    btn.verify.disabled = !src || !isDirty(e);
    btn.save.disabled = !isDirty(e);
  }

  function renderTabs() {
    clear(tabsEl);
    for (const p of tabs) {
      const e = models.get(p);
      const isExplore = p === EXPLORE;
      const name = isExplore ? 'Project map' : p.split('/').pop();
      const t = h('div', { class: `tab ${p === activePath ? 'active' : ''} ${isDirty(e) ? 'dirty' : ''}`, role: 'tab', title: isExplore ? 'Project map' : p, onMousedown: (ev) => { if (ev.button === 1) { ev.preventDefault(); closeTab(p); } }, onClick: () => activate(p) },
        icon(isExplore ? 'compass' : (e?.language ? 'file-code' : 'file-text'), 14), h('span', null, name), h('span', { class: 'dot' }),
        h('button', { class: 'close', 'aria-label': `Close ${name}`, onClick: (ev) => { ev.stopPropagation(); closeTab(p); } }, icon('x', 13)));
      tabsEl.append(t);
    }
    updateToolbar();
  }
  on('tabs:render', renderTabs);

  function renderCrumbs() {
    clear(crumbs);
    const e = models.get(activePath);
    if (!e) return;
    const parts = activePath.split('/');
    parts.forEach((p, i) => { if (i) crumbs.append(h('span', { class: 'sep' }, '/')); crumbs.append(h('span', { class: i === parts.length - 1 ? 'cur' : '' }, p)); });
    const f = state.files.find((x) => x.path === activePath);
    const lid = e.model.getLanguageId();
    const fmt = lid === 'cobol' ? (rulersFor(lid, activePath).length ? 'Fixed format · Area A col 8 · Area B col 12–72' : 'COBOL') : lid === 'fortran' ? 'Fixed form · statements col 7–72' : lid === 'fortran-free' ? 'Free form' : (state.languages || []).find((l) => l.id === lid)?.name || 'Data file';
    crumbs.append(h('span', { class: 'status' }, f?.kind === 'copybook' ? h('span', { class: 'badge' }, 'Copybook') : null, h('span', { class: 'fmt', title: fmt }, fmt), h('span', null, '·'), h('span', null, plural(e.model.getLineCount(), 'line'))));
  }

  async function renderEmpty() {
    clear(emptyEl);
    if (!state.project) {
      emptyEl.append(h('div', { class: 'empty-inner' },
        h('h2', null, 'Start a project'),
        h('p', null, 'LegacyPilot works on a project: a folder of COBOL programs, copybooks, FORTRAN sources and data files.'),
        h('div', { class: 'start-grid' },
          startCard('layers', 'Open the sample', 'Retail banking: a COBOL batch with copybooks, FORTRAN loan maths and its JCL job.', () => createProject('sample').catch((e) => toast(e.message, 'error'))),
          startCard('folder-open', 'Import a folder', 'Upload your source tree from this computer.', () => createProject('import-folder').catch((e) => toast(e.message, 'error'))),
          startCard('file-plus', 'Import files', 'Pick individual source and data files.', () => createProject('import-files').catch((e) => toast(e.message, 'error'))),
          startCard('folder-plus', 'Empty project', 'Name it and add files later.', () => newProjectDialog()))));
      return;
    }
    const sources = state.files.filter((f) => f.language).sort((a, b) => (a.kind === 'copybook') - (b.kind === 'copybook') || a.path.localeCompare(b.path)).slice(0, 6);
    emptyEl.append(h('div', { class: 'empty-inner' },
      h('h2', null, state.project.name),
      h('p', null, [
        plural(state.files.length, 'file'), plural(state.stats?.programs || 0, 'COBOL program'), plural(state.stats?.copybooks || 0, 'copybook'), plural(state.stats?.fortranUnits || 0, 'FORTRAN unit'),
        // languages added as plugins (JCL and others) with their file counts
        ...(state.languages || []).filter((l) => !l.builtIn && state.stats?.byLanguage?.[l.id]?.files).map((l) => plural(state.stats.byLanguage[l.id].files, `${l.name} file`)),
      ].join(' · ')),
      sources.length ? h('div', { class: 'start-grid', style: { marginBottom: '18px' } }, sources.map((f) => startCard(f.kind === 'copybook' ? 'book-open' : 'file-code', f.path.split('/').pop(), `${f.path} · ${f.lines} lines`, () => openFile(f.path)))) : null,
      h('div', { class: 'shortcut-list' },
        shortcut('Search files, symbols and chats', 'Ctrl P'), shortcut('Ask the assistant (with the selection)', 'Ctrl L'), shortcut('Edit the selection with AI', 'Ctrl I'),
        shortcut('Explain the file or selection', 'Ctrl Shift E'), shortcut('Go to definition / find references', 'F12 / Shift F12'), shortcut('Toggle the bottom panel', 'Ctrl J'))));
    // plugin languages are known once the language list has loaded; show their counts then
    if (!state.languages) ensureLanguages().then(() => { if (!emptyEl.hidden && state.project) renderEmpty(); }).catch(() => {});
  }

  function showView() {
    const isExplore = activePath === EXPLORE;
    const hasFile = !!models.get(activePath);
    host.hidden = !hasFile;
    crumbs.hidden = !hasFile;
    exploreEl.hidden = !isExplore;
    emptyEl.hidden = hasFile || isExplore;
    if (!hasFile && !isExplore) renderEmpty();
  }

  async function activate(path) {
    if (activePath && models.get(activePath) && editor) models.get(activePath).view = editor.saveViewState();
    activePath = path;
    if (path === EXPLORE) {
      showView();
      renderExplore(exploreEl);
      emit('explore:state', true);
      emit('active:changed', null);
      renderTabs();
      return;
    }
    emit('explore:state', false);
    const e = models.get(path);
    if (e && editor) {
      editor.setModel(e.model);
      editor.updateOptions({ rulers: rulersFor(e.model.getLanguageId(), path) });
      if (e.view) editor.restoreViewState(e.view);
      state.active = { path, language: e.language };
      emit('active:changed', { path, language: e.language });
      emit('dirty:changed', isDirty(e));
      const cur = editor.getPosition();
      emit('cursor:changed', cur ? { line: cur.lineNumber, col: cur.column, sel: 0 } : null);
      renderCrumbs();
    } else { state.active = null; emit('active:changed', null); emit('cursor:changed', null); }
    showView();
    renderTabs();
  }

  async function closeTab(path) {
    const e = models.get(path);
    if (isDirty(e)) {
      const ok = await confirmDialog({ title: 'Discard changes?', message: `${path} has unsaved changes. Close it and discard them?`, confirmLabel: 'Discard changes', danger: true });
      if (!ok) return;
      e.model.setValue(e.model.getValue()); // keep model; reset dirty below
    }
    const i = tabs.indexOf(path);
    tabs = tabs.filter((p) => p !== path);
    if (e) { models.delete(path); e.model.dispose(); emit('dirty:set', { path, dirty: false }); }
    if (path === EXPLORE) emit('explore:state', false);
    if (activePath === path) {
      activePath = null;
      const next = tabs[Math.min(i, tabs.length - 1)];
      if (next) await activate(next);
      else { state.active = null; emit('active:changed', null); emit('dirty:changed', false); showView(); renderTabs(); }
    } else renderTabs();
  }

  async function openFile(path, { line = null, col = null, endLine = null, focus = true } = {}) {
    if (!state.files.some((f) => f.path === path)) { toast(`${path} is not in this project`, 'error'); return; }
    await ensureLanguages();
    if (!editor) createMonaco();
    try { await ensureModel(path); } catch (err) { toast(err.message, 'error'); return; }
    if (!tabs.includes(path)) tabs.push(path);
    await activate(path);
    if (line) {
      const m = models.get(path).model;
      const l = Math.min(line, m.getLineCount());
      const el2 = endLine ? Math.min(endLine, m.getLineCount()) : null;
      editor.revealLineInCenter(l);
      editor.setSelection(el2 ? new monaco.Range(l, 1, el2, m.getLineMaxColumn(el2)) : new monaco.Range(l, col || 1, l, col || 1));
    }
    if (focus) editor.focus();
  }

  function createMonaco() {
    editor = monaco.editor.create(host, {
      model: null, theme: themeName(), automaticLayout: true, gotoLocation: { alternativeDefinitionCommand: '' }, fontFamily: "'JetBrains Mono', Consolas, monospace", fontSize: state.settings.editorFontSize || 13, lineHeight: 20,
      minimap: { enabled: !!state.settings.minimap }, wordWrap: state.settings.wordWrap ? 'on' : 'off', scrollBeyondLastLine: false, renderWhitespace: 'selection', smoothScrolling: true,
      padding: { top: 8, bottom: 8 }, fixedOverflowWidgets: true, inlineSuggest: { enabled: true, mode: 'subword' }, quickSuggestions: { other: true, comments: false, strings: false },
      'semanticHighlighting.enabled': false, renderLineHighlight: 'line', guides: { indentation: false }, stickyScroll: { enabled: false }, insertSpaces: true, detectIndentation: false, tabSize: 4,
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 }, overviewRulerBorder: false, contextmenu: true, bracketPairColorization: { enabled: false },
    });
    const K = monaco.KeyMod; const C = monaco.KeyCode;
    editor.addAction({ id: 'lp.explain', label: 'LegacyPilot: Explain selection', keybindings: [K.CtrlCmd | K.Shift | C.KeyE], contextMenuGroupId: '0_lp', contextMenuOrder: 1, run: () => emit('assistant:command', { content: '/explain' }) });
    editor.addAction({ id: 'lp.edit', label: 'LegacyPilot: Edit with AI…', keybindings: [K.CtrlCmd | C.KeyI], contextMenuGroupId: '0_lp', contextMenuOrder: 2, run: () => showInlineAsk() });
    editor.addAction({ id: 'lp.ask', label: 'LegacyPilot: Ask about selection', keybindings: [K.CtrlCmd | C.KeyL], contextMenuGroupId: '0_lp', contextMenuOrder: 3, run: () => emit('assistant:focus') });
    editor.addAction({ id: 'lp.tests', label: 'LegacyPilot: Generate tests', contextMenuGroupId: '0_lp', contextMenuOrder: 4, run: () => emit('assistant:command', { content: '/tests' }) });
    editor.addAction({ id: 'lp.impact', label: 'LegacyPilot: Show impact of changing this file', contextMenuGroupId: '0_lp', contextMenuOrder: 5, run: () => emit('assistant:command', { content: '/impact' }) });
    editor.addAction({ id: 'lp.verify', label: 'LegacyPilot: Verify unsaved changes', contextMenuGroupId: '0_lp', contextMenuOrder: 6, run: () => verifyActive() });
    editor.addAction({ id: 'lp.save', label: 'Save', keybindings: [K.CtrlCmd | C.KeyS], run: () => save() });
    editor.addAction({ id: 'lp.search', label: 'Search project', keybindings: [K.CtrlCmd | C.KeyP], run: () => emit('ui:search') });
    editor.addAction({ id: 'lp.suggest', label: 'LegacyPilot: Suggest code here', keybindings: [K.Alt | C.Backslash], contextMenuGroupId: '0_lp', contextMenuOrder: 7, run: () => editor.trigger('keyboard', 'editor.action.inlineSuggest.trigger', {}) });
    editor.addCommand(K.CtrlCmd | C.KeyB, () => emit('sidebar:toggle'));
    editor.addCommand(K.CtrlCmd | C.KeyJ, () => emit('panel:toggle'));
    editor.onDidChangeCursorSelection(() => {
      const p = editor.getPosition();
      const s = editor.getSelection();
      const n = s && !s.isEmpty() ? editor.getModel().getValueInRange(s).length : 0;
      emit('cursor:changed', p ? { line: p.lineNumber, col: p.column, sel: n } : null);
      emit('selection:changed', getActiveContext());
    });
    monaco.editor.registerEditorOpener({
      openCodeEditor(_source, resource, selectionOrPosition) {
        const path = resource.scheme === 'lp' ? decodeURIComponent(resource.path.slice(1)) : null;
        if (!path) return false;
        const line = selectionOrPosition?.startLineNumber || selectionOrPosition?.lineNumber || null;
        const col = selectionOrPosition?.startColumn || selectionOrPosition?.column || null;
        const kw = keywordJump;
        keywordJump = null;
        if (kw && kw.uri === resource.toString() && kw.line === line && kw.col === col && editor?.getModel()?.uri.toString() === kw.uri) {
          editor.setPosition({ lineNumber: line, column: col });
          editor.trigger('lp', 'editor.action.showHover', { focus: false });
          return true;
        }
        openFile(path, { line, col });
        return true;
      },
    });
  }

  function showInlineAsk() {
    const ctx = getActiveContext();
    if (!ctx) return;
    if (!state.ai.connected) { toast(`Editing with AI needs ${aiName(state.ai)}, which is not connected on this server.`, 'error'); return; }
    inlineAsk?.remove();
    const ta = h('textarea', { class: 'textarea', rows: 2, placeholder: ctx.selection ? `Describe the change to lines ${ctx.selection.start}–${ctx.selection.end}` : `Describe the change to ${ctx.file.split('/').pop()}` });
    const submit = () => {
      const v = ta.value.trim();
      if (!v) return;
      inlineAsk.remove(); inlineAsk = null;
      emit('assistant:command', { content: `/edit ${v}`, file: ctx.file, selection: ctx.selection });
      editor.focus();
    };
    inlineAsk = h('div', { class: 'inline-ask' }, ta, h('div', { class: 'meta' }, icon('git-compare', 14), h('span', null, 'The change is validated and opened as a diff for you to accept or reject.'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm', onClick: () => { inlineAsk.remove(); inlineAsk = null; editor.focus(); } }, 'Cancel'), h('button', { class: 'btn btn-sm btn-primary', onClick: submit }, 'Propose change')));
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
      if (e.key === 'Escape') { e.preventDefault(); inlineAsk.remove(); inlineAsk = null; editor.focus(); }
    });
    area.append(inlineAsk);
    ta.focus();
  }

  async function save(path = activePath, { force = false } = {}) {
    const e = models.get(path);
    if (!e || !isDirty(e)) return;
    const content = e.model.getValue();
    const version = e.model.getAlternativeVersionId();
    try {
      const r = await put(`/api/projects/${pid()}/files`, { path, content, baseHash: force ? undefined : e.hash });
      e.hash = r.hash;
      e.saved = version;
      markDirty(e);
      state.files = r.files;
      emit('files:changed');
      emit('file:saved', path);
      toast(`Saved ${path.split('/').pop()}`);
      loadProblems();
      renderCrumbs();
    } catch (err) {
      if (err.status === 409) {
        const ok = await confirmDialog({ title: 'File changed on the server', message: `${path} changed after you opened it, for example through an accepted proposal. Overwrite it with your version?`, confirmLabel: 'Overwrite', danger: true });
        if (ok) await save(path, { force: true });
      } else toast(err.message, 'error');
    }
  }

  async function verifyActive() {
    const e = models.get(activePath);
    if (!e || !isDirty(e)) { toast('There are no unsaved changes to verify.'); return; }
    const original = (await get(`/api/projects/${pid()}/files/content?${q({ path: activePath })}`)).content;
    emit('review:verify', { path: activePath, original, modified: e.model.getValue(), onSave: async (text) => { e.model.setValue(text); await save(activePath); } });
  }

  async function runActive() {
    if (!activePath || !models.get(activePath)) return;
    const e = models.get(activePath);
    if (isDirty(e)) toast('Running the saved version. Save to run your latest changes.');
    emit('panel:select', 'output');
    emit('output:running', activePath);
    try {
      const r = await post(`/api/projects/${pid()}/run`, { path: activePath });
      emit('output:result', { path: activePath, ...r });
    } catch (err) { emit('output:result', { path: activePath, status: 'error', error: err.message }); }
  }

  /** Reload a model from the server (after an accepted proposal), keeping the view. */
  async function reloadFromServer(path) {
    const e = models.get(path);
    if (!e) return;
    const data = await get(`/api/projects/${pid()}/files/content?${q({ path })}`);
    if (isDirty(e)) {
      toast(`${path.split('/').pop()} changed on the server; your unsaved edits are kept.`);
      e.hash = data.hash;
      return;
    }
    const view = activePath === path ? editor.saveViewState() : e.view;
    e.model.pushEditOperations([], [{ range: e.model.getFullModelRange(), text: data.content }], () => null);
    e.hash = data.hash;
    e.saved = e.model.getAlternativeVersionId();
    markDirty(e);
    if (activePath === path && view) editor.restoreViewState(view);
    renderCrumbs();
  }

  // ----- events ------------------------------------------------------------------
  on('open-file', ({ path, line, col, endLine, focus }) => openFile(path, { line, col, endLine, focus }).catch((e) => toast(e.message, 'error')));
  on('editor:save', () => save());
  on('editor:inline-ask', () => showInlineAsk());
  on('file:changed-on-server', (path) => reloadFromServer(path).catch(() => {}));
  on('explore:open', () => { if (!tabs.includes(EXPLORE)) tabs.push(EXPLORE); activate(EXPLORE); });
  on('explore:refresh', () => { if (activePath === EXPLORE) renderExplore(exploreEl); });
  on('problems:changed', () => { for (const e of models.values()) applyMarkers(e); });
  on('theme:changed', () => { if (monaco) monaco.editor.setTheme(themeName()); });
  on('settings:changed', () => { if (editor) editor.updateOptions({ fontSize: state.settings.editorFontSize || 13, minimap: { enabled: !!state.settings.minimap }, wordWrap: state.settings.wordWrap ? 'on' : 'off' }); });
  on('project:opened', () => {
    for (const e of models.values()) e.model.dispose();
    models.clear();
    tabs = [];
    activePath = null;
    state.active = null;
    emit('active:changed', null);
    emit('dirty:changed', false);
    showView();
    renderTabs();
  });
  on('files:changed', () => { if (!activePath) renderEmpty(); else if (activePath !== EXPLORE) renderCrumbs(); if (activePath === EXPLORE) renderExplore(exploreEl); });
  on('file:renamed', ({ from }) => { if (models.has(from)) { const e = models.get(from); tabs = tabs.filter((p) => p !== from); models.delete(from); e.model.dispose(); if (activePath === from) { activePath = null; showView(); } renderTabs(); } });
  on('file:deleted', (path) => { if (models.has(path)) { const e = models.get(path); tabs = tabs.filter((p) => p !== path); models.delete(path); e.model.dispose(); if (activePath === path) { activePath = null; const n = tabs[tabs.length - 1]; if (n) activate(n); else { emit('active:changed', null); showView(); } } renderTabs(); } });
  window.addEventListener('beforeunload', (e) => { if ([...models.values()].some(isDirty)) { e.preventDefault(); e.returnValue = ''; } });

  ensureLanguages().catch((e) => toast(`Editor failed to load: ${e.message}`, 'error'));
  showView();
  renderTabs();
  return { el, openFile };
}

function startCard(ic, title, desc, onClick) {
  return h('button', { class: 'start-card', type: 'button', onClick }, h('div', { class: 't' }, icon(ic, 16), title), h('div', { class: 'd' }, desc));
}
function shortcut(label, keys) {
  return h('div', null, h('span', null, label), h('span', { class: 'row', style: { gap: '4px' } }, keys.split(' / ').map((k, i) => [i ? h('span', { class: 'muted' }, '/') : null, ...k.split(' ').map((x) => h('span', { class: 'kbd' }, x))])));
}

// ----- language providers -------------------------------------------------------------
let keywordJump = null; // a keyword's Go to Definition: { uri, line, col }
const defineCache = new Map(); // project|file|version|word -> Promise<{ text } | { error }>
// AI text is shown as plain text: escape anything Markdown would turn into links or HTML
const escapeMd = (s) => String(s).replace(/[\\`*_{}\[\]()<>#!|]/g, '\\$&');
function registerProviders() {
  const K = monaco.languages.CompletionItemKind;
  const kindMap = { keyword: K.Keyword, field: K.Field, struct: K.Struct, enum: K.EnumMember, function: K.Function, module: K.Module, variable: K.Variable };
  for (const id of langIds) {
    // A second hover part: a short AI definition. Monaco shows the analysis at
    // once and adds this part when it arrives; providers registered earlier are
    // listed lower, so this one goes first and its text appears at the bottom.
    monaco.languages.registerHoverProvider(id, {
      provideHover: async (model, position, token) => {
        const path = pathOf(model);
        const w = model.getWordAtPosition(position);
        if (!path || !pid() || !w || !state.ai.connected || state.settings.aiHover === false || /^\d+$/.test(w.word)) return null;
        const key = `${pid()}|${path}|${model.getAlternativeVersionId()}|${w.word.toUpperCase()}`;
        let job = defineCache.get(key);
        if (!job) {
          // wait a moment so sweeping the mouse across code does not send requests
          await new Promise((r) => setTimeout(r, 250));
          if (token.isCancellationRequested) return null;
          job = defineCache.get(key) || post(`/api/projects/${pid()}/ai/define`, { path, line: position.lineNumber, col: position.column }).catch((e) => ({ error: e.message }));
          defineCache.set(key, job);
          if (defineCache.size > 300) defineCache.delete(defineCache.keys().next().value);
        }
        const r = await job;
        if (r.error) { defineCache.delete(key); return /too many|rate limit/i.test(r.error) ? { contents: [{ value: `_${aiName(state.ai)}: ${r.error}_` }] } : null; }
        if (!r.text) return null;
        return {
          contents: [{ value: `**${aiName(state.ai)}** · ${escapeMd(r.text)}` }],
          range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn),
        };
      },
    });
    monaco.languages.registerHoverProvider(id, {
      provideHover: async (model, position) => {
        const path = pathOf(model);
        if (!path || !pid()) return null;
        try {
          const r = await get(`/api/projects/${pid()}/analysis/hover?${q({ path, line: position.lineNumber, col: position.column })}`);
          if (!r.markdown) return null;
          const w = model.getWordAtPosition(position);
          return { contents: [{ value: r.markdown }], range: w ? new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn) : undefined };
        } catch { return null; }
      },
    });
    monaco.languages.registerDefinitionProvider(id, {
      provideDefinition: async (model, position) => {
        const path = pathOf(model);
        if (!path) return [];
        const locs = await get(`/api/projects/${pid()}/analysis/definition?${q({ path, line: position.lineNumber, col: position.column })}`).catch(() => []);
        const out = [];
        for (const l of locs) { try { await ensureModel(l.file); out.push({ uri: uriFor(l.file), range: new monaco.Range(l.line, l.col || 1, l.line, l.col || 1) }); } catch { /* skip */ } }
        if (out.length) return out;
        // Keywords (DIVISION, PIC, MOVE...) are defined by the language, not the
        // code: "go" to the word itself and open its explanation there.
        const w = model.getWordAtPosition(position);
        if (!w) return [];
        const h = await get(`/api/projects/${pid()}/analysis/hover?${q({ path, line: position.lineNumber, col: position.column })}`).catch(() => ({}));
        if (!h.markdown) return [];
        // the editor opener shows the explanation if the jump actually happens
        // (this provider also runs while Ctrl is held over a word)
        keywordJump = { uri: model.uri.toString(), line: position.lineNumber, col: w.startColumn };
        return [{ uri: model.uri, range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn) }];
      },
    });
    monaco.languages.registerReferenceProvider(id, {
      provideReferences: async (model, position) => {
        const path = pathOf(model);
        if (!path) return [];
        const locs = await get(`/api/projects/${pid()}/analysis/references?${q({ path, line: position.lineNumber, col: position.column })}`).catch(() => []);
        const out = [];
        for (const l of locs) { try { await ensureModel(l.file); out.push({ uri: uriFor(l.file), range: new monaco.Range(l.line, l.col || 1, l.line, l.endCol || (l.col || 1) + 1) }); } catch { /* skip */ } }
        return out;
      },
    });
    monaco.languages.registerCompletionItemProvider(id, {
      provideCompletionItems: async (model, position) => {
        const path = pathOf(model);
        if (!path) return { suggestions: [] };
        const prefix = model.getValueInRange({ startLineNumber: position.lineNumber, startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column });
        const items = await get(`/api/projects/${pid()}/analysis/completions?${q({ path, line: position.lineNumber, col: position.column, prefix })}`).catch(() => []);
        const w = model.getWordUntilPosition(position);
        const range = new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn);
        return { suggestions: items.map((it) => ({ label: it.label, kind: kindMap[it.kind] ?? K.Text, detail: it.detail, insertText: it.label, range })) };
      },
    });
    monaco.languages.registerInlineCompletionsProvider(id, {
      provideInlineCompletions: async (model, position, context, token) => {
        const mode = state.settings.inlineSuggestions || 'manual';
        const path = pathOf(model);
        if (!path || !state.ai.connected || mode === 'off') return { items: [] };
        const explicit = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit;
        if (mode === 'manual' && !explicit) return { items: [] };
        if (!explicit) {
          await new Promise((r) => setTimeout(r, 700));
          if (token.isCancellationRequested) return { items: [] };
        }
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        emit('ai:busy', 'Suggesting code…');
        try {
          const r = await post(`/api/projects/${pid()}/ai/complete`, { path, content: model.getValue(), line: position.lineNumber, col: position.column }, { signal: ac.signal });
          if (!r.text) return { items: [] };
          return { items: [{ insertText: r.text, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
        } catch (e) {
          if (e.name !== 'AbortError' && explicit) toast(e.message, 'error');
          return { items: [] };
        } finally { emit('ai:busy', null); }
      },
      freeInlineCompletions() {},
      disposeInlineCompletions() {},
    });
  }
}
