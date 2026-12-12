// Sidebar: project switcher, navigation, file tree and chat history.
import { h, icon, iconBtn, clear, menu, logoMark, tip, dayGroup, initials, promptDialog, confirmDialog, toast, pressKey, refocus } from './dom.js';
import { patch, del, post } from './api.js';
import { state, on, emit, prefs } from './store.js';
import { openProject, newProjectDialog, renameProject, deleteProject, importIntoProject, newFile, renameFile, deleteFile, downloadFile, newChat, loadChats } from './project.js';

const fileIcon = (f) => (f.kind === 'copybook' ? 'book-open' : f.language ? 'file-code' : 'file-text');

export function createSidebar() {
  const el = h('aside', { class: 'sidebar', 'aria-label': 'Sidebar' });
  const collapseBtn = iconBtn('panel-left-close', 'Collapse sidebar', () => emit('sidebar:toggle'), { shortcut: 'Ctrl B' });
  const head = h('div', { class: 'sb-head' }, h('div', { class: 'logo hide-collapsed' }, logoMark(24), 'LegacyPilot'), h('div', { class: 'spacer hide-collapsed' }), collapseBtn);

  const projectBtn = h('button', { class: 'sb-project hide-collapsed', type: 'button', 'aria-label': 'Switch or manage projects' });
  projectBtn.addEventListener('click', () => {
    menu(projectBtn, [
      { header: 'Projects' },
      ...state.projects.map((p) => ({ label: p.name, icon: 'folder', checked: p.id === state.project?.id, onClick: () => p.id !== state.project?.id && openProject(p.id).catch((e) => toast(e.message, 'error')) })),
      { separator: true },
      { label: 'New project…', icon: 'folder-plus', onClick: newProjectDialog },
      state.project ? { label: 'Import files into project…', icon: 'upload', onClick: () => importIntoProject().catch((e) => toast(e.message, 'error')) } : null,
      state.project ? { label: 'Rename project…', icon: 'pencil', onClick: () => renameProject().catch((e) => toast(e.message, 'error')) } : null,
      state.project ? { label: 'Delete project…', icon: 'trash-2', danger: true, onClick: () => deleteProject().catch((e) => toast(e.message, 'error')) } : null,
    ]);
  });

  const navNew = navItem('square-pen', 'New chat', () => newChat().catch((e) => toast(e.message, 'error')));
  const navSearch = navItem('search', 'Search', () => emit('ui:search'), 'Ctrl P');
  const navExplore = navItem('compass', 'Explore', () => emit('explore:open'));
  const nav = h('div', { class: 'sb-nav' }, navNew, navSearch, navExplore);
  on('explore:state', (open) => navExplore.classList.toggle('active', !!open));

  // files
  const filesBody = h('div');
  let filesOpen = prefs.get('filesOpen', true);
  const filesCount = h('span', { class: 'count' });
  const filesToggle = h('button', { class: 'toggle', type: 'button', onClick: () => { filesOpen = !filesOpen; prefs.set('filesOpen', filesOpen); renderFiles(); } });
  const filesSection = h('div', { class: 'sb-section hide-collapsed' },
    h('div', { class: 'sb-section-head' }, filesToggle, filesCount, h('div', { class: 'actions' },
      iconBtn('file-plus', 'New file', () => newFile().catch((e) => toast(e.message, 'error')), { cls: 'sm', size: 14 }),
      iconBtn('upload', 'Import files', () => importIntoProject().catch((e) => toast(e.message, 'error')), { cls: 'sm', size: 14 }))),
    filesBody);

  // chats
  const chatsBody = h('div');
  let chatsOpen = prefs.get('chatsOpen', true);
  const chatsCount = h('span', { class: 'count' });
  const chatsToggle = h('button', { class: 'toggle', type: 'button', onClick: () => { chatsOpen = !chatsOpen; prefs.set('chatsOpen', chatsOpen); renderChats(); } });
  const chatsSection = h('div', { class: 'sb-section hide-collapsed' },
    h('div', { class: 'sb-section-head' }, chatsToggle, chatsCount, h('div', { class: 'actions' }, iconBtn('plus', 'New chat', () => newChat().catch((e) => toast(e.message, 'error')), { cls: 'sm', size: 14 }))),
    chatsBody);

  const scroll = h('div', { class: 'sb-scroll' }, filesSection, chatsSection);

  // collapsed rail shortcuts
  const railFiles = navItem('folder', 'Files', () => emit('sidebar:toggle'));
  const railChats = navItem('message-square', 'Chats', () => emit('sidebar:toggle'));
  const rail = h('div', { class: 'sb-nav rail' }, railFiles, railChats);

  const userBtn = h('button', { class: 'user-row', type: 'button' });
  const foot = h('div', { class: 'sb-foot' }, navItem('settings', 'Settings', () => emit('ui:settings'), 'Ctrl ,'), navItem('circle-help', 'Help', () => emit('ui:help')), userBtn);
  userBtn.addEventListener('click', () => menu(userBtn, [
    { header: state.user.email },
    { label: 'Account and activity', icon: 'user', onClick: () => emit('ui:settings', 'account') },
    { label: 'Sign out', icon: 'log-out', onClick: signOut },
  ], { above: true }));

  el.append(head, projectBtn, nav, rail, scroll, foot);

  const renderProject = () => {
    clear(projectBtn).append(icon('folder', 16), h('div', { class: 'name' }, state.project ? state.project.name : 'No project'), h('span', { class: 'meta' }, state.project ? `${state.files.length} files` : ''), icon('chevron-down', 14));
  };
  const renderUser = () => {
    const u = state.user;
    const av = h('span', { class: 'avatar' }, u.picture ? h('img', { src: u.picture, alt: '', referrerpolicy: 'no-referrer' }) : initials(u.name));
    clear(userBtn).append(av, h('div', { class: 'hide-collapsed', style: { minWidth: 0, flex: 1 } }, h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, u.name), h('div', { class: 'muted small', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, u.provider === 'local' ? 'Local mode' : u.email)));
  };

  // ----- file tree -----
  const expanded = new Set(prefs.get('expandedDirs', null) || []);
  let activePath = null;
  const dirtySet = new Set();
  function buildTree(files) {
    const root = { dirs: new Map(), files: [] };
    for (const f of files) {
      const parts = f.path.split('/');
      let node = root;
      for (const p of parts.slice(0, -1)) {
        if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
        node = node.dirs.get(p);
      }
      node.files.push(f);
    }
    return root;
  }
  function renderFiles() {
    clear(filesToggle).append(icon(filesOpen ? 'chevron-down' : 'chevron-right', 12), 'Files');
    filesCount.textContent = String(state.files.length);
    clear(filesBody);
    if (!filesOpen) return;
    if (!state.project) { filesBody.append(h('div', { class: 'muted small', style: { padding: '4px 8px' } }, 'Create or open a project to see its files.')); return; }
    if (!state.files.length) { filesBody.append(h('div', { class: 'muted small', style: { padding: '4px 8px 8px' } }, 'This project has no files yet.'), h('button', { class: 'btn btn-sm', style: { margin: '0 8px' }, onClick: () => importIntoProject() }, icon('upload', 14), 'Import files')); return; }
    if (!expanded.size && !prefs.get('expandedDirs', null)) for (const f of state.files) { const parts = f.path.split('/'); for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join('/')); }
    const walk = (node, prefix, depth) => {
      for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const full = prefix ? `${prefix}/${name}` : name;
        const open = expanded.has(full);
        filesBody.append(h('div', { class: 'tree-item', style: { paddingLeft: `${8 + depth * 14}px` }, tabindex: 0, role: 'button', onKeydown: pressKey, 'aria-expanded': String(open), dataset: { key: full }, onClick: (e) => { if (open) expanded.delete(full); else expanded.add(full); prefs.set('expandedDirs', [...expanded]); renderFiles(); if (!e.detail) refocus(filesBody, full); } },
          icon(open ? 'chevron-down' : 'chevron-right', 12), icon(open ? 'folder-open' : 'folder', 15), h('span', { class: 'label' }, name)));
        if (open) walk(child, full, depth + 1);
      }
      for (const f of node.files.sort((a, b) => a.path.localeCompare(b.path))) {
        const more = iconBtn('ellipsis', 'File actions', (e) => {
          e.stopPropagation();
          menu(more, [
            { label: 'Open', icon: 'file', onClick: () => emit('open-file', { path: f.path }) },
            f.language ? { label: 'Explain in chat', icon: 'scan-search', onClick: () => { emit('open-file', { path: f.path }); setTimeout(() => emit('assistant:command', { content: '/explain', file: f.path }), 50); } } : null,
            f.language ? { label: 'Show impact', icon: 'network', onClick: () => { emit('open-file', { path: f.path }); setTimeout(() => emit('assistant:command', { content: '/impact', file: f.path }), 50); } } : null,
            { separator: true },
            { label: 'Rename…', icon: 'pencil', onClick: () => renameFile(f.path).catch((err) => toast(err.message, 'error')) },
            { label: 'Download', icon: 'download', onClick: () => downloadFile(f.path) },
            { label: 'Delete…', icon: 'trash-2', danger: true, onClick: () => deleteFile(f.path).catch((err) => toast(err.message, 'error')) },
          ], { align: 'right' });
        }, { cls: 'sm more', size: 14 });
        const item = h('div', { class: `tree-item ${f.path === activePath ? 'active' : ''}`, style: { paddingLeft: `${8 + depth * 14 + 16}px` }, title: `${f.path} · ${f.lines} lines`, tabindex: 0, role: 'button', onKeydown: pressKey, 'aria-label': f.path, 'aria-current': f.path === activePath ? 'true' : null, onClick: () => emit('open-file', { path: f.path }) },
          icon(fileIcon(f), 15), h('span', { class: 'label' }, f.path.split('/').pop()), dirtySet.has(f.path) ? h('span', { class: 'dirty' }) : null, more);
        filesBody.append(item);
      }
    };
    walk(buildTree(state.files), '', 0);
  }

  // ----- chats -----
  function renderChats() {
    clear(chatsToggle).append(icon(chatsOpen ? 'chevron-down' : 'chevron-right', 12), 'Chats');
    chatsCount.textContent = String(state.chats.length);
    clear(chatsBody);
    if (!chatsOpen || !state.project) return;
    if (!state.chats.length) { chatsBody.append(h('div', { class: 'muted small', style: { padding: '4px 8px' } }, 'No chats yet.')); return; }
    let group = null;
    for (const c of state.chats) {
      const g = dayGroup(c.updated_at);
      if (g !== group) { group = g; chatsBody.append(h('div', { class: 'group-label' }, g)); }
      const more = iconBtn('ellipsis', 'Chat actions', (e) => {
        e.stopPropagation();
        menu(more, [
          { label: 'Rename…', icon: 'pencil', onClick: () => renameChat(c) },
          { label: 'Delete', icon: 'trash-2', danger: true, onClick: () => deleteChat(c) },
        ], { align: 'right' });
      }, { cls: 'sm more', size: 14 });
      chatsBody.append(h('div', { class: `chat-item ${c.id === state.chatId ? 'active' : ''}`, title: c.title, tabindex: 0, role: 'button', onKeydown: pressKey, 'aria-label': c.title, 'aria-current': c.id === state.chatId ? 'true' : null, onClick: () => emit('chat:select', { id: c.id, focus: true }) },
        icon('message-square', 14), h('span', { class: 'label' }, c.title), more));
    }
  }
  async function renameChat(c) {
    const v = await promptDialog({ title: 'Rename chat', label: 'Title', value: c.title });
    if (!v) return;
    try { await patch(`/api/chats/${c.id}`, { title: v }); await loadChats(); emit('chat:renamed', c.id); } catch (e) { toast(e.message, 'error'); }
  }
  async function deleteChat(c) {
    const ok = await confirmDialog({ title: 'Delete chat', message: `Delete “${c.title}” and its messages?`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      await del(`/api/chats/${c.id}`);
      await loadChats();
      if (state.chatId === c.id) { if (state.chats[0]) emit('chat:select', { id: state.chats[0].id }); else newChat({ focus: false }); }
    } catch (e) { toast(e.message, 'error'); }
  }
  async function signOut() {
    try { await post('/auth/logout'); } finally { location.href = '/'; }
  }

  on('projects:changed', renderProject);
  on('project:opened', () => { renderProject(); renderFiles(); renderChats(); });
  on('project:renamed', renderProject);
  on('files:changed', () => { renderProject(); renderFiles(); });
  on('chats:changed', renderChats);
  on('chat:selected', renderChats);
  on('active:changed', (a) => {
    activePath = a?.path || null;
    if (activePath) { const parts = activePath.split('/'); for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join('/')); }
    renderFiles();
  });
  on('dirty:set', ({ path, dirty }) => { if (dirty) dirtySet.add(path); else dirtySet.delete(path); renderFiles(); });
  on('layout:changed', () => {
    const collapsed = document.getElementById('app')?.classList.contains('sidebar-collapsed');
    clear(collapseBtn).append(icon(collapsed ? 'panel-left-open' : 'panel-left-close', 16));
    collapseBtn.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    rail.hidden = !collapsed;
  });
  renderProject(); renderUser(); renderFiles(); renderChats();
  rail.hidden = true;
  return { el };
}

function navItem(ic, label, onClick, kbd = '') {
  const b = h('button', { class: 'nav-item', type: 'button', onClick, 'aria-label': label }, icon(ic, 16), h('span', { class: 'hide-collapsed' }, label), kbd ? h('span', { class: 'kbd hide-collapsed' }, kbd) : null);
  tip(b, () => (document.getElementById('app')?.classList.contains('sidebar-collapsed') ? label : ''));
  return b;
}
