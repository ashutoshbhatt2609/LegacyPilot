// Project controller: loading projects, files, chats, problems and suites.
import { h, icon, modal, toast, confirmDialog, promptDialog, plural } from './dom.js';
import { get, post, put, patch, del, q } from './api.js';
import { state, emit, prefs, pid } from './store.js';

export async function loadProjects() {
  state.projects = await get('/api/projects');
  emit('projects:changed');
  return state.projects;
}

export async function openProject(id) {
  const data = await get(`/api/projects/${id}`);
  state.project = data.project;
  state.files = data.files;
  state.stats = data.stats;
  state.chats = [];
  state.chatId = null;
  state.problems = [];
  state.suites = [];
  prefs.set('project', id);
  emit('project:opened', state.project);
  emit('files:changed');
  await Promise.all([loadChats(), loadSuites()]);
  loadProblems();
}

export async function refreshFiles(files = null) {
  if (!pid()) return;
  if (files) state.files = files;
  else { const data = await get(`/api/projects/${pid()}`); state.files = data.files; state.stats = data.stats; }
  emit('files:changed');
}

export async function loadChats() {
  if (!pid()) return;
  state.chats = await get(`/api/projects/${pid()}/chats`);
  emit('chats:changed');
}

let problemsSeq = 0;
export async function loadProblems() {
  if (!pid()) return;
  const seq = ++problemsSeq;
  emit('problems:loading');
  try {
    const list = await get(`/api/projects/${pid()}/analysis/problems`);
    if (seq === problemsSeq) { state.problems = list; emit('problems:changed'); }
  } catch (e) { if (seq === problemsSeq) emit('problems:error', e.message); }
}

export async function loadSuites() {
  if (!pid()) return;
  state.suites = await get(`/api/projects/${pid()}/tests`);
  emit('suites:changed');
}

/** Read files chosen by the user as latin1 text (legacy sources are single-byte). */
async function readFiles(fileList) {
  const out = [];
  const dec = new TextDecoder('latin1');
  for (const f of fileList) {
    if (f.size > 1_000_000) continue;
    out.push({ path: (f.webkitRelativePath || f.name).replace(/\\/g, '/'), text: dec.decode(await f.arrayBuffer()) });
  }
  return out;
}

function pickFiles({ folder = false } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', multiple: true, style: { display: 'none' } });
    if (folder) input.webkitdirectory = true;
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

export async function createProject(source, name) {
  let files = null;
  if (source === 'import-folder' || source === 'import-files') {
    const picked = await pickFiles({ folder: source === 'import-folder' });
    if (!picked.length) return null;
    files = await readFiles(picked);
    if (!name) name = (picked[0].webkitRelativePath || '').split('/')[0] || 'Imported project';
  }
  const p = await post('/api/projects', { source: files ? 'import' : source, name, files: files || undefined });
  await loadProjects();
  await openProject(p.id);
  toast(`Project “${p.name}” is ready`);
  return p;
}

export function newProjectDialog() {
  const name = h('input', { class: 'input', placeholder: 'Project name (optional)' });
  let choice = 'sample';
  const opts = [
    ['sample', 'layers', 'Sample: retail banking', 'Four COBOL programs with copybooks, a data file, three FORTRAN sources and a JCL job.'],
    ['import-folder', 'folder-open', 'Import a folder', 'Upload a source tree. Hidden files and unsupported types are skipped.'],
    ['import-files', 'file-plus', 'Import files', 'Pick individual .cbl, .cpy, .f, .f90 or data files.'],
    ['empty', 'folder-plus', 'Empty project', 'Start from scratch and add files yourself.'],
  ];
  const cards = opts.map(([id, ic, t, d]) => {
    const b = h('button', { type: 'button', class: 'start-card', onClick: () => { choice = id; cards.forEach((c) => { c.style.borderColor = ''; c.style.background = ''; }); b.style.borderColor = 'var(--accent)'; b.style.background = 'var(--accent-soft)'; } }, h('div', { class: 't' }, icon(ic, 16), t), h('div', { class: 'd' }, d));
    return b;
  });
  cards[0].click();
  modal({
    title: 'New project',
    body: h('div', null, h('div', { class: 'field' }, h('label', null, 'Name'), name), h('div', { class: 'start-grid' }, cards)),
    actions: [
      { label: 'Cancel', onClick: (c) => c() },
      { label: 'Create project', primary: true, onClick: async (c) => { c(); try { await createProject(choice, name.value.trim() || undefined); } catch (e) { toast(e.message, 'error'); } } },
    ],
  });
}

export async function renameProject() {
  const v = await promptDialog({ title: 'Rename project', label: 'Project name', value: state.project.name });
  if (!v) return;
  state.project = await patch(`/api/projects/${pid()}`, { name: v });
  await loadProjects();
  emit('project:renamed');
}

export async function deleteProject() {
  const p = state.project;
  const ok = await confirmDialog({ title: 'Delete project', message: `Delete “${p.name}” with its ${plural(state.files.length, 'file')}, chats, test suites and proposals? This cannot be undone.`, confirmLabel: 'Delete project', danger: true });
  if (!ok) return;
  await del(`/api/projects/${p.id}`);
  state.project = null;
  prefs.set('project', null);
  await loadProjects();
  if (state.projects[0]) await openProject(state.projects[0].id);
  else { state.files = []; emit('project:opened', null); emit('files:changed'); }
  toast('Project deleted');
}

export async function importIntoProject({ folder = false } = {}) {
  const picked = await pickFiles({ folder });
  if (!picked.length) return;
  const files = await readFiles(picked);
  const r = await post(`/api/projects/${pid()}/import`, { files });
  await refreshFiles(r.files);
  loadProblems();
  toast(`Imported ${plural(r.imported, 'file')}`);
}

export async function newFile() {
  const v = await promptDialog({ title: 'New file', label: 'Path inside the project', placeholder: 'cobol/src/NEWPROG.cbl', confirmLabel: 'Create', hint: 'Use folders with “/”. COBOL: .cbl .cpy, FORTRAN: .f .f90, data: .dat .txt' });
  if (!v) return;
  const r = await put(`/api/projects/${pid()}/files`, { path: v, content: '' });
  await refreshFiles(r.files);
  emit('open-file', { path: r.path });
}

export async function renameFile(path) {
  const v = await promptDialog({ title: 'Rename file', label: 'New path', value: path, confirmLabel: 'Rename' });
  if (!v || v === path) return;
  const r = await post(`/api/projects/${pid()}/files/rename`, { from: path, to: v });
  emit('file:renamed', { from: path, to: v });
  await refreshFiles(r.files);
  loadProblems();
}

export async function deleteFile(path) {
  const ok = await confirmDialog({ title: 'Delete file', message: `Delete ${path}? This cannot be undone.`, confirmLabel: 'Delete', danger: true });
  if (!ok) return;
  const r = await del(`/api/projects/${pid()}/files?${q({ path })}`);
  emit('file:deleted', path);
  await refreshFiles(r.files);
  loadProblems();
}

export function downloadFile(path) {
  const a = h('a', { href: `/api/projects/${pid()}/files/raw?${q({ path })}`, download: path.split('/').pop() });
  document.body.append(a);
  a.click();
  a.remove();
}

export async function newChat({ focus = true } = {}) {
  if (!pid()) return null;
  const empty = state.chats.find((c) => !c.message_count && c.title === 'New chat');
  const chat = empty || await post(`/api/projects/${pid()}/chats`, {});
  if (!empty) await loadChats();
  emit('chat:select', { id: chat.id, focus });
  return chat;
}
