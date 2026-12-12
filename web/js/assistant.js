// Assistant panel: chat with streaming answers, tool steps, reasoning,
// proposal and suite cards, slash commands and message actions.
import { h, icon, iconBtn, clear, toast, menu, tip, logoMark, initials, formatTime, renderMarkdown, plainText, promptDialog, confirmDialog, plural } from './dom.js';
import { get, post, patch, del, stream } from './api.js';
import { state, on, emit, resolveFile } from './store.js';
import { loadChats, loadSuites, newChat } from './project.js';
import { getActiveContext, colorizeInto } from './editor.js';
import { modelName, validationChecks, aiName, aiLabel } from './checks.js';

const INTENT = { refactor: 'Refactor', behavior_change: 'Behaviour change', fix: 'Fix', new_code: 'New code' };
const STATUS = { pending: ['Pending review', 'accent'], accepted: ['Accepted', 'success'], rejected: ['Rejected', ''], superseded: ['Superseded', ''], stale: ['Out of date', 'warning'] };

export { modelName, validationChecks };

// ----- proposal cards (shared with the review dialog) ----------------------------------------
export function checksEl(v, intent) {
  return h('div', { class: 'checks' }, validationChecks(v, intent).map(([cls, ic, text]) => h('div', { class: `check ${cls}` }, icon(ic, 14), h('span', null, text))));
}

const cards = new Map(); // proposal id -> Set of update functions
on('proposal:updated', ({ id }) => { for (const fn of cards.get(id) || []) fn(); });

function proposalCard(initial) {
  let p = { ...initial };
  const statusEl = h('span', { class: 'badge' });
  const checks = h('div');
  const foot = h('div', { class: 'card-foot' });
  const el = h('div', { class: 'card' },
    h('div', { class: 'card-head' }, icon('git-compare', 15), h('span', { class: 'file', title: p.file }, p.file), p.intent ? h('span', { class: 'badge' }, INTENT[p.intent] || p.intent) : null, h('span', { class: 'spacer' }), statusEl),
    h('div', { class: 'card-body' }, h('div', { class: 'summary' }, p.summary), checks),
    foot);
  const render = () => {
    const key = p.stale ? 'stale' : p.status;
    const [label, cls] = STATUS[key] || [key, ''];
    statusEl.className = `badge ${cls}`;
    statusEl.textContent = label;
    clear(checks);
    if (p.validation) checks.append(checksEl(p.validation, p.intent));
    clear(foot);
    if (p.status === 'superseded') { foot.append(h('span', { class: 'muted small' }, 'Replaced by a corrected proposal below.')); return; }
    foot.append(h('button', { class: `btn btn-sm ${p.status === 'pending' && !p.stale ? 'btn-primary' : ''}`, onClick: () => emit('review:proposal', { id: p.id }) }, icon('git-compare', 13), p.status === 'pending' ? 'Review diff' : 'View diff'));
    if (p.status === 'pending' && !p.stale) {
      foot.append(
        h('button', { class: 'btn btn-sm', onClick: () => quick('accept') }, icon('check', 13), 'Accept'),
        h('button', { class: 'btn btn-sm btn-ghost', onClick: () => quick('reject') }, 'Reject'));
    }
    if (p.stale) foot.append(h('span', { class: 'muted small' }, 'The file changed after this was proposed.'));
  };
  const quick = async (action) => {
    try {
      const r = await post(`/api/proposals/${p.id}/${action}`);
      if (action === 'accept') afterAccept(p.file, r);
      toast(action === 'accept' ? `Applied the change to ${p.file}` : 'Proposal rejected');
      emit('proposal:updated', { id: p.id });
    } catch (e) { toast(e.message, 'error'); emit('proposal:updated', { id: p.id }); }
  };
  const refresh = async () => {
    try { p = { ...p, ...(await get(`/api/proposals/${p.id}`)) }; } catch { /* keep what we have */ }
    render();
  };
  if (!cards.has(p.id)) cards.set(p.id, new Set());
  cards.get(p.id).add(refresh);
  render();
  if (!p.validation || p.status === 'pending') refresh();
  return { el, update: (np) => { p = { ...p, ...np }; render(); } };
}

export function afterAccept(file, r) {
  if (r?.files) { state.files = r.files; emit('files:changed'); }
  emit('file:changed-on-server', file);
  import('./project.js').then((m) => m.loadProblems());
}

function suiteCard(s) {
  return h('div', { class: 'card' },
    h('div', { class: 'card-head' }, icon('flask-conical', 15), h('span', { class: 'file' }, s.unit), h('span', { class: 'muted small' }, s.file)),
    h('div', { class: 'card-foot' },
      h('button', { class: 'btn btn-sm btn-primary', onClick: () => emit('suite:open', { key: s.key }) }, icon('list-checks', 13), 'Open in Tests'),
      h('button', { class: 'btn btn-sm', onClick: () => emit('suite:run', { key: s.key }) }, icon('play', 13), 'Run now')));
}

// ----- message rendering -----------------------------------------------------------------------
function avatarFor(role) {
  if (role === 'assistant') return h('span', { class: 'avatar bot' }, logoMark(16));
  const u = state.user;
  return h('span', { class: 'avatar' }, u.picture ? h('img', { src: u.picture, alt: '', referrerpolicy: 'no-referrer' }) : initials(u.name));
}

function md(text) {
  const el = renderMarkdown(text, { resolveFile, colorize: colorizeInto });
  return el;
}

let speaking = null;
function speak(text, btn) {
  const synth = window.speechSynthesis;
  if (speaking) { synth.cancel(); const was = speaking; speaking = null; clear(was).append(icon('volume-2', 15)); if (was === btn) return; }
  const u = new SpeechSynthesisUtterance(plainText(text).slice(0, 6000));
  u.onend = u.onerror = () => { if (speaking === btn) { speaking = null; clear(btn).append(icon('volume-2', 15)); } };
  speaking = btn;
  clear(btn).append(icon('square', 13));
  synth.speak(u);
}

export function createAssistant() {
  const titleEl = h('div', { class: 'title' }, 'Assistant');
  const modelEl = h('button', { class: 'model', style: { border: 0, background: 'none', cursor: 'pointer', padding: '0 4px' }, onClick: () => emit('ui:settings', 'ai') });
  const historyBtn = iconBtn('history', 'Chat history', () => showHistory());
  const newBtn = iconBtn('square-pen', 'New chat', () => newChat().catch((e) => toast(e.message, 'error')));
  const moreBtn = iconBtn('ellipsis', 'Chat options', () => chatMenu());
  const hideBtn = iconBtn('panel-right-close', 'Hide assistant', () => emit('assistant:toggle', false));
  const head = h('div', { class: 'as-head' }, titleEl, modelEl, historyBtn, newBtn, moreBtn, hideBtn);
  const scroller = h('div', { class: 'messages', role: 'log', 'aria-live': 'polite' });

  // composer
  const ta = h('textarea', { rows: 1, placeholder: 'Ask about the code, or type / for commands', 'aria-label': 'Message' });
  const ctxRow = h('div', { class: 'ctx-row' });
  const sendBtn = h('button', { class: 'send', 'aria-label': 'Send message', onClick: () => (isRunning() ? stopTurn() : submit()) }, icon('arrow-up', 16));
  const toolsBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => toolsMenu() }, icon('wrench', 14), 'Tools');
  const searchBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => { setInput('/find '); } }, icon('text-search', 14), 'Search');
  const atBtn = iconBtn('at-sign', 'Attach a file as context', () => attachMenu(), { cls: 'sm', size: 15 });
  tip(searchBtn, 'Search the whole project from the chat');
  tip(toolsBtn, 'Commands that run on the built-in engines');
  const pop = h('div', { class: 'cmd-pop', hidden: true, role: 'listbox' });
  const box = h('div', { class: 'composer-box' }, ctxRow, ta, h('div', { class: 'composer-foot' }, toolsBtn, searchBtn, atBtn, h('span', { class: 'spacer' }), sendBtn));
  const disclaimer = h('div', { class: 'disclaimer' }, 'LegacyPilot can be wrong. Every change is validated, but review each diff before you accept it.');
  const composer = h('div', { class: 'composer' }, pop, box, disclaimer);
  const el = h('aside', { class: 'assistant', 'aria-label': 'Assistant' }, head, scroller, composer);

  // state
  const views = new Map(); // chatId -> { el, messages, loaded }
  const runs = new Map(); // chatId -> { ac, stopTimer }
  let ctxOff = false;
  let pinned = null; // file pinned with @ instead of the editor's file
  let editorCtx = null;
  let popItems = [];
  let popSel = 0;

  const isRunning = (id = state.chatId) => runs.has(id);
  const currentView = () => views.get(state.chatId);

  function renderHead() {
    const chat = state.chats.find((c) => c.id === state.chatId);
    titleEl.textContent = chat ? chat.title : 'Assistant';
    titleEl.title = titleEl.textContent;
    clear(modelEl).append(h('span', { class: `status-dot ${state.ai.connected ? 'on' : 'off'}` }), state.ai.connected ? modelName(state.ai.model) : 'AI offline');
    tip(modelEl, state.ai.connected ? `${aiLabel(state.ai)}${state.ai.fallbacks ? ' with server-side fallbacks' : ''}` : `${aiName(state.ai)} is not connected. Commands still run on the built-in engines.`);
    moreBtn.disabled = !chat;
    historyBtn.disabled = !state.project;
    newBtn.disabled = !state.project;
  }

  function renderCtx() {
    clear(ctxRow);
    const file = pinned || editorCtx?.file;
    if (!file) { ctxRow.hidden = true; return; }
    ctxRow.hidden = false;
    const sel = !pinned && editorCtx?.selection ? editorCtx.selection : null;
    const label = `${file.split('/').pop()}${sel ? ` · lines ${sel.start}–${sel.end}` : ''}`;
    const chip = h('span', { class: `chip ${ctxOff ? 'off' : ''}`, title: ctxOff ? 'Not sent with your message' : `Sent with your message: ${file}${sel ? ` lines ${sel.start}-${sel.end}` : ''}` },
      icon(sel ? 'text-search' : 'file-code', 13), h('span', { class: 'label' }, label),
      h('button', { 'aria-label': ctxOff ? 'Include file context' : 'Remove file context', onClick: () => { if (pinned) { pinned = null; } else ctxOff = !ctxOff; renderCtx(); } }, icon(ctxOff ? 'plus' : 'x', 12)));
    ctxRow.append(chip);
    if (pinned) ctxRow.append(h('span', { class: 'muted small', style: { alignSelf: 'center' } }, 'pinned'));
  }

  function contextForSend() {
    if (ctxOff) return {};
    if (pinned) return { file: pinned };
    return editorCtx ? { file: editorCtx.file, selection: editorCtx.selection, cursorLine: editorCtx.cursorLine } : {};
  }

  function updateSend() {
    const running = isRunning();
    sendBtn.classList.toggle('stop', running);
    clear(sendBtn).append(icon(running ? 'square' : 'arrow-up', running ? 13 : 16));
    sendBtn.setAttribute('aria-label', running ? 'Stop answering' : 'Send message');
    sendBtn.disabled = !running && (!ta.value.trim() || !state.project || !state.chatId);
    ta.disabled = !state.project;
  }

  function autosize() { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`; }
  function setInput(v) { ta.value = v; autosize(); updateSend(); updatePop(); ta.focus(); ta.setSelectionRange(v.length, v.length); }

  // ----- slash command popup -----
  function updatePop() {
    const m = ta.value.match(/^\/(\w*)$/);
    if (!m) { pop.hidden = true; return; }
    const qv = m[1].toLowerCase();
    popItems = state.commands.filter((c) => c.name.startsWith(qv));
    if (!popItems.length) { pop.hidden = true; return; }
    popSel = Math.min(popSel, popItems.length - 1);
    clear(pop);
    popItems.forEach((c, i) => pop.append(h('div', { class: `item ${i === popSel ? 'sel' : ''}`, role: 'option', onMousedown: (e) => { e.preventDefault(); pickCommand(c); } },
      h('span', { class: 'n' }, c.usage.split(' ')[0]), h('span', { class: 'd' }, c.description),
      h('span', { class: 'a' }, c.ai === 'required' ? (state.ai.connected ? aiName(state.ai) : `needs ${aiName(state.ai)}`) : c.ai === 'optional' ? (state.ai.connected ? aiName(state.ai) : 'built-in') : 'built-in'))));
    pop.hidden = false;
  }
  function pickCommand(c) {
    const needsArg = /</.test(c.usage);
    pop.hidden = true;
    if (needsArg) setInput(`/${c.name} `);
    else { ta.value = `/${c.name}`; submit(); }
  }

  function toolsMenu() {
    const has = !!(pinned || editorCtx?.file);
    const cmd = (name, label, ic, hint) => {
      const c = state.commands.find((x) => x.name === name);
      return { label, icon: ic, hint, disabled: (c?.ai === 'required' && !state.ai.connected) || (!has && !['help', 'find', 'layout'].includes(name)), onClick: () => pickCommand(c) };
    };
    menu(toolsBtn, [
      { header: has ? `On ${(pinned || editorCtx.file).split('/').pop()}` : 'Open a file to use these' },
      cmd('explain', editorCtx?.selection && !pinned ? 'Explain the selection' : 'Explain the file', 'scan-search', '/explain'),
      cmd('edit', 'Edit with AI…', 'pencil', '/edit'),
      cmd('tests', 'Generate regression tests', 'flask-conical', '/tests'),
      cmd('impact', 'Show impact of a change', 'network', '/impact'),
      cmd('check', 'Check for problems', 'shield-check', '/check'),
      cmd('run', 'Run the program', 'play', '/run'),
      { separator: true },
      cmd('layout', 'Byte layout of records', 'table', '/layout'),
      cmd('refs', 'Find every use of a name…', 'list-tree', '/refs'),
      cmd('find', 'Search the project…', 'text-search', '/find'),
      cmd('help', 'All commands', 'circle-help', '/help'),
    ], { above: true });
  }

  function attachMenu() {
    const sources = state.files.filter((f) => f.language);
    if (!sources.length) { toast('This project has no source files yet.'); return; }
    menu(atBtn, [
      { header: 'Send a file as context' },
      ...sources.slice(0, 40).map((f) => ({ label: f.path, icon: f.kind === 'copybook' ? 'book-open' : 'file-code', checked: pinned === f.path, onClick: () => { pinned = f.path; ctxOff = false; renderCtx(); ta.focus(); } })),
      pinned ? { separator: true } : null,
      pinned ? { label: 'Follow the editor again', icon: 'rotate-ccw', onClick: () => { pinned = null; renderCtx(); } } : null,
    ], { above: true });
  }

  function showHistory() {
    if (!state.chats.length) { toast('No chats yet.'); return; }
    menu(historyBtn, [
      { header: `${plural(state.chats.length, 'chat')} in this project` },
      ...state.chats.slice(0, 30).map((c) => ({ label: c.title, icon: 'message-square', checked: c.id === state.chatId, hint: formatTime(c.updated_at), onClick: () => emit('chat:select', { id: c.id, focus: true }) })),
      { separator: true },
      { label: 'Search chats…', icon: 'search', onClick: () => emit('ui:search') },
    ], { align: 'right' });
  }

  function chatMenu() {
    const chat = state.chats.find((c) => c.id === state.chatId);
    if (!chat) return;
    menu(moreBtn, [
      { label: 'Rename…', icon: 'pencil', onClick: async () => { const v = await promptDialog({ title: 'Rename chat', label: 'Title', value: chat.title }); if (v) { try { await patch(`/api/chats/${chat.id}`, { title: v }); await loadChats(); renderHead(); } catch (e) { toast(e.message, 'error'); } } } },
      { label: 'Export as Markdown', icon: 'download', onClick: () => exportChat(chat) },
      { separator: true },
      { label: 'Delete chat', icon: 'trash-2', danger: true, onClick: async () => {
        if (!(await confirmDialog({ title: 'Delete chat', message: `Delete “${chat.title}” and its messages?`, confirmLabel: 'Delete', danger: true }))) return;
        try {
          runs.get(chat.id)?.ac.abort();
          await del(`/api/chats/${chat.id}`);
          views.delete(chat.id);
          await loadChats();
          if (state.chats[0]) emit('chat:select', { id: state.chats[0].id }); else await newChat({ focus: false });
        } catch (e) { toast(e.message, 'error'); }
      } },
    ], { align: 'right' });
  }

  async function exportChat(chat) {
    try {
      const { messages } = await get(`/api/chats/${chat.id}`);
      const lines = [`# ${chat.title}`, '', `Project: ${state.project.name}`, ''];
      for (const m of messages) {
        lines.push(`## ${m.role === 'user' ? 'You' : 'LegacyPilot'} · ${new Date(m.created_at).toLocaleString()}`, '');
        if (m.meta?.context?.file) lines.push(`_Context: ${m.meta.context.file}${m.meta.context.selection ? ` lines ${m.meta.context.selection.start}-${m.meta.context.selection.end}` : ''}_`, '');
        lines.push(m.content, '');
        for (const p of m.meta?.proposals || []) lines.push(`- Proposed change to \`${p.file}\`: ${p.summary}`);
      }
      const a = h('a', { href: URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown' })), download: `${chat.title.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'chat'}.md` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { toast(e.message, 'error'); }
  }

  // ----- empty state -----
  function emptyState() {
    const wrap = h('div', { class: 'as-empty' });
    if (!state.project) {
      wrap.append(h('h3', null, 'No project open'), h('p', null, 'Create a project or open the sample from the editor area to start asking questions.'));
      return wrap;
    }
    const f = editorCtx?.file && state.files.find((x) => x.path === editorCtx.file && x.language) ? editorCtx.file : null;
    const name = f ? f.split('/').pop() : null;
    const items = [];
    if (f) {
      items.push(['scan-search', editorCtx.selection ? `Explain lines ${editorCtx.selection.start}–${editorCtx.selection.end} of ${name}` : `Explain ${name}`, '/explain']);
      items.push(['flask-conical', `Generate regression tests for ${name}`, '/tests']);
      items.push(['network', `What is affected if ${name} changes?`, '/impact']);
      if (state.ai.connected) items.push(['message-square-text', `What business rules does ${name} implement?`, null]);
    } else {
      const copy = state.files.find((x) => x.kind === 'copybook');
      const prog = state.files.find((x) => x.language && x.kind !== 'copybook');
      if (prog) items.push(['file-code', `Open ${prog.path.split('/').pop()} to explain, test or change it`, { open: prog.path }]);
      if (copy && state.ai.connected) items.push(['book-open', `Which programs use ${copy.path.split('/').pop()}, and for what?`, null]);
      if (state.ai.connected && state.files.length) items.push(['compass', 'Give me a tour of this codebase', null]);
      items.push(['compass', 'Show the dependency map', { explore: true }]);
    }
    items.push(['circle-help', 'What can the assistant do?', '/help']);
    wrap.append(
      h('h3', null, f ? `Working on ${name}` : state.project.name),
      h('p', null, state.ai.connected
        ? 'Answers cite files and lines from this project. Changes come back as validated diffs that you accept or reject.'
        : `${aiName(state.ai)} is not connected on this server. Explanations, tests, impact analysis and checks still run on the built-in engines.`),
      h('div', { class: 'suggest' }, items.map(([ic, label, action]) => h('button', {
        type: 'button',
        onClick: () => {
          if (action && typeof action === 'object') { if (action.open) emit('open-file', { path: action.open }); else emit('explore:open'); return; }
          ta.value = action || label;
          submit();
        },
      }, icon(ic, 15), h('span', null, label), typeof action === 'string' ? h('span', { class: 'cmd' }, action) : null))));
    return wrap;
  }

  function refreshEmpty() {
    const v = currentView();
    if (!v || v.messages.length || !v.loaded) return;
    clear(v.el).append(emptyState());
  }

  // ----- messages -----
  function messageEl(m, { live = false } = {}) {
    const isUser = m.role === 'user';
    const body = h('div', { class: 'msg-body' });
    const when = h('span', { class: 'when' }, formatTime(m.created_at || Date.now()));
    const headEl = h('div', { class: 'msg-head' }, h('span', { class: 'who' }, isUser ? 'You' : 'LegacyPilot'), when);
    const actions = h('div', { class: 'msg-actions hover-only' });
    const col = h('div', { style: { minWidth: 0 } }, headEl, body, actions);
    const root = h('div', { class: `msg ${isUser ? 'user' : ''}`, dataset: { id: m.id || '' } }, avatarFor(m.role), col);
    const parts = { root, body, actions, when, headEl, msg: m };

    if (isUser) {
      const c = m.meta?.context;
      if (c?.file) body.append(h('div', { class: 'muted small', style: { display: 'flex', gap: '5px', alignItems: 'center', marginBottom: '4px', whiteSpace: 'normal' } }, icon('file-code', 12), h('a', { href: '#', class: 'code-link', dataset: { path: c.file, line: c.selection?.start || '' } }, `${c.file}${c.selection ? `:${c.selection.start}-${c.selection.end}` : ''}`)));
      body.append(document.createTextNode(m.content));
      renderUserActions(parts);
      return parts;
    }
    parts.steps = h('div', { class: 'steps' });
    parts.reasoning = null;
    parts.text = h('div');
    parts.cards = h('div');
    parts.error = h('div');
    body.append(parts.steps, parts.text, parts.cards, parts.error);
    if (live) parts.text.append(h('div', { class: 'typing' }, h('span'), h('span'), h('span')));
    else finishAssistant(parts, m);
    return parts;
  }

  function stepUpsert(parts, ev) {
    let s = parts.steps.querySelector(`[data-step="${CSS.escape(ev.id)}"]`);
    const ic = ev.status === 'running' ? icon('loader-circle', 13, 'spin') : ev.status === 'error' ? icon('circle-alert', 13) : icon('check', 13);
    const node = h('div', { class: `step ${ev.status}`, dataset: { step: ev.id } }, ic, h('span', null, ev.label));
    if (s) s.replaceWith(node); else parts.steps.append(node);
  }

  function renderTools(parts, tools) {
    clear(parts.steps);
    for (const t of tools || []) stepUpsert(parts, { id: t.id, status: t.isError ? 'error' : 'done', label: t.label });
  }

  function finishAssistant(parts, m) {
    const meta = m.meta || {};
    parts.msg = m;
    if (meta.tools) renderTools(parts, meta.tools);
    clear(parts.text).append(md(m.content || ''));
    clear(parts.cards);
    for (const p of meta.proposals || []) parts.cards.append(proposalCard(p).el);
    if (meta.suite) parts.cards.append(suiteCard(meta.suite));
    clear(parts.error);
    if (meta.error) parts.error.append(h('div', { class: 'msg-error' }, icon('circle-alert', 15), h('span', null, meta.error)));
    const extra = [];
    if (meta.model) extra.push(modelName(meta.model));
    if (meta.fallbackUsed) extra.push(`fallback: ${modelName(meta.fallbackUsed.model || meta.fallbackUsed)}`);
    if (meta.command) extra.push(`/${meta.command}`);
    parts.when.textContent = [formatTime(m.created_at || Date.now()), ...extra].join(' · ');
    if (meta.usage) tip(parts.when, `${(meta.usage.input_tokens || 0).toLocaleString()} input · ${(meta.usage.output_tokens || 0).toLocaleString()} output tokens${meta.usage.cache_read_input_tokens ? ` · ${meta.usage.cache_read_input_tokens.toLocaleString()} from cache` : ''}`);
    renderAssistantActions(parts);
  }

  function renderAssistantActions(parts) {
    const m = parts.msg;
    clear(parts.actions);
    if (!m.id) return;
    const copy = iconBtn('copy', 'Copy answer', async () => { await navigator.clipboard.writeText(m.content || ''); toast('Answer copied'); }, { cls: 'sm', size: 15 });
    const fb = (v, ic, label) => {
      const b = iconBtn(ic, label, async () => {
        const next = m.feedback === v ? 0 : v;
        try { await post(`/api/messages/${m.id}/feedback`, { value: next }); m.feedback = next || null; renderAssistantActions(parts); if (next) toast('Thanks, your feedback is saved with this answer.'); } catch (e) { toast(e.message, 'error'); }
      }, { cls: `sm ${m.feedback === v ? 'on' : ''}`, size: 15 });
      return b;
    };
    parts.actions.append(copy, fb(1, 'thumbs-up', 'Good answer'), fb(-1, 'thumbs-down', 'Poor answer'));
    if ('speechSynthesis' in window && (m.content || '').trim()) {
      const sp = iconBtn('volume-2', 'Read aloud', () => speak(m.content, sp), { cls: 'sm', size: 15 });
      parts.actions.append(sp);
    }
    const v = currentView();
    const isLast = v && v.messages[v.messages.length - 1] === m;
    if (isLast && !isRunning()) parts.actions.append(iconBtn('refresh-cw', 'Regenerate answer', () => regenerate(), { cls: 'sm', size: 15 }));
    parts.actions.classList.toggle('hover-only', !isLast);
  }

  function renderUserActions(parts) {
    const m = parts.msg;
    clear(parts.actions);
    parts.actions.append(
      iconBtn('copy', 'Copy message', async () => { await navigator.clipboard.writeText(m.content); toast('Message copied'); }, { cls: 'sm', size: 15 }),
      iconBtn('pencil', 'Edit and resend', () => editUser(parts), { cls: 'sm', size: 15 }));
  }

  function editUser(parts) {
    if (isRunning()) { toast('Wait for the current answer to finish, or stop it.'); return; }
    if (!parts.msg.id) return;
    const area = h('textarea', { class: 'textarea', rows: 3, style: { height: 'auto', minHeight: '72px', padding: '8px 10px' } });
    area.value = parts.msg.content;
    const cancel = () => { clear(parts.body).append(document.createTextNode(parts.msg.content)); renderUserActions(parts); };
    const send = () => {
      const v = area.value.trim();
      if (!v) return;
      const view = currentView();
      const idx = view.messages.indexOf(parts.msg);
      for (const m of view.messages.slice(idx)) m._parts?.root.remove();
      view.messages = view.messages.slice(0, idx);
      runTurn(v, { replaceFrom: parts.msg.id, context: parts.msg.meta?.context || contextForSend() });
    };
    area.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } if (e.key === 'Escape') cancel(); });
    clear(parts.body).append(area, h('div', { class: 'row', style: { marginTop: '6px', justifyContent: 'flex-end' } }, h('button', { class: 'btn btn-sm', onClick: cancel }, 'Cancel'), h('button', { class: 'btn btn-sm btn-primary', onClick: send }, 'Send')));
    clear(parts.actions);
    area.focus();
  }

  function appendMessage(view, m, opts) {
    if (!view.messages.length) clear(view.el);
    const parts = messageEl(m, opts);
    m._parts = parts;
    const prev = view.messages[view.messages.length - 1];
    view.messages.push(m);
    view.el.append(parts.root);
    // the previous answer loses its regenerate button; the new last one gets it
    if (prev?.role === 'assistant' && prev._parts) renderAssistantActions(prev._parts);
    if (m.role === 'assistant' && m.id) renderAssistantActions(parts);
    return parts;
  }

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const toBottom = (force = false) => { if (force || nearBottom()) scroller.scrollTop = scroller.scrollHeight; };

  // ----- chat loading -----
  async function selectChat(id, { focus = false } = {}) {
    state.chatId = id;
    emit('chat:selected', id);
    renderHead();
    let view = views.get(id);
    if (!view) {
      view = { el: h('div'), messages: [], loaded: false };
      views.set(id, view);
      clear(scroller).append(view.el);
      try {
        const { messages } = await get(`/api/chats/${id}`);
        if (state.chatId !== id) return;
        view.loaded = true;
        clear(view.el);
        for (const m of messages) appendMessage(view, m);
        if (!messages.length) view.el.append(emptyState());
      } catch (e) {
        view.loaded = false;
        views.delete(id);
        clear(view.el).append(h('div', { class: 'as-empty' }, h('p', null, e.message)));
      }
    } else clear(scroller).append(view.el);
    updateSend();
    toBottom(true);
    if (focus) { emit('assistant:toggle', true); ta.focus(); }
  }

  // ----- sending -----
  async function ensureChat() {
    if (state.chatId) return state.chatId;
    const c = await newChat({ focus: false });
    return c?.id;
  }

  async function submit() {
    const content = ta.value.trim();
    if (!content || !state.project) return;
    if (isRunning()) { toast('The assistant is still answering. Stop it or wait.'); return; }
    const cmd = content.match(/^\/(\w+)/)?.[1];
    const def = cmd && state.commands.find((c) => c.name === cmd);
    if (def?.ai === 'required' && !state.ai.connected) { toast(`/${cmd} needs ${aiName(state.ai)}, which is not connected on this server.`, 'error'); return; }
    pop.hidden = true;
    ta.value = '';
    autosize();
    await runTurn(content, { context: contextForSend() });
  }

  async function runTurn(content, { context = {}, replaceFrom = null, regenerate: regen = false } = {}) {
    const chatId = await ensureChat();
    if (!chatId) return;
    if (state.chatId !== chatId) await selectChat(chatId);
    const view = views.get(chatId);
    if (!view.loaded) view.loaded = true;
    if (!regen) appendMessage(view, { role: 'user', content, meta: { context: context.file ? { file: context.file, selection: context.selection || null } : null }, created_at: Date.now() });
    const am = { role: 'assistant', content: '', meta: {}, created_at: Date.now() };
    const parts = appendMessage(view, am, { live: true });
    const userMsg = regen ? null : view.messages[view.messages.length - 2];
    toBottom(true);
    const ac = new AbortController();
    runs.set(chatId, { ac });
    updateSend();
    let text = '';
    let thinking = '';
    let frame = 0;
    let finished = false;
    const paint = () => {
      frame = 0;
      clear(parts.text).append(md(text));
      if (!finished) parts.text.append(h('span', { class: 'typing', style: { padding: '0', marginLeft: '2px' } }, h('span'), h('span'), h('span')));
      toBottom();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
    const proposals = new Map();
    const onEvent = (ev, data) => {
      switch (ev) {
        case 'meta':
          if (userMsg && data.userMessageId) { userMsg.id = data.userMessageId; userMsg._parts.root.dataset.id = data.userMessageId; }
          if (data.title) { const c = state.chats.find((x) => x.id === chatId); if (c && c.title !== data.title) { c.title = data.title; emit('chats:changed'); renderHead(); } }
          break;
        case 'text': text += data.delta; schedule(); break;
        case 'thinking': {
          if (state.settings.showReasoning === false) break;
          thinking += data.delta || '';
          if (!parts.reasoning) {
            parts.reasoning = h('details', { class: 'reasoning' }, h('summary', null, icon('lightbulb', 13), 'Reasoning'), h('div', { class: 'text' }));
            parts.body.insertBefore(parts.reasoning, parts.text);
          }
          parts.reasoning.querySelector('.text').textContent = thinking;
          break;
        }
        case 'notice': stepUpsert(parts, { id: `n${Date.now()}`, status: 'done', label: data.message }); break;
        case 'tool': stepUpsert(parts, data); toBottom(); break;
        case 'proposal': {
          const p = data.proposal;
          if (proposals.has(p.id)) proposals.get(p.id).update(p);
          else { const c = proposalCard(p); proposals.set(p.id, c); parts.cards.append(c.el); }
          toBottom();
          break;
        }
        case 'suite': loadSuites(); break;
        case 'done': case 'error': {
          finished = true;
          if (frame) cancelAnimationFrame(frame);
          am.id = data.messageId;
          am.content = data.text ?? text;
          am.meta = ev === 'error' ? { error: data.message, code: data.code } : (data.meta || {});
          parts.root.dataset.id = am.id || '';
          const live = parts.reasoning;
          finishAssistant(parts, am);
          if (live) { parts.body.insertBefore(live, parts.text); parts.reasoning = live; }
          if (ev === 'error') parts.error.append(h('div', { class: 'row', style: { marginTop: '6px' } }, h('button', { class: 'btn btn-sm', onClick: () => regenerate() }, icon('refresh-cw', 13), 'Try again')));
          if (am.meta.suite) loadSuites();
          toBottom();
          break;
        }
        default: break;
      }
    };
    try {
      const url = regen ? `/api/chats/${chatId}/regenerate` : `/api/chats/${chatId}/messages`;
      await stream(url, regen ? {} : { content, context, replaceFrom }, onEvent, ac.signal);
      if (!finished) onEvent('error', { message: 'The connection closed before the answer finished.', text });
    } catch (e) {
      if (!finished) {
        if (e.name === 'AbortError') onEvent('done', { messageId: null, text: `${text}${text ? '\n\n' : ''}_Stopped._`, meta: { stopped: true } });
        else {
          if (!regen && userMsg && !userMsg.id) { userMsg._parts.root.remove(); view.messages.splice(view.messages.indexOf(userMsg), 1); ta.value = content; autosize(); }
          parts.root.remove();
          view.messages.splice(view.messages.indexOf(am), 1);
          if (!view.messages.length) view.el.append(emptyState());
          toast(e.message, 'error');
        }
      }
    } finally {
      clearTimeout(runs.get(chatId)?.stopTimer);
      runs.delete(chatId);
      if (state.chatId === chatId) { updateSend(); for (const x of view.messages) if (x.role === 'assistant' && x._parts) renderAssistantActions(x._parts); }
      loadChats().then(renderHead);
    }
  }

  async function stopTurn() {
    const id = state.chatId;
    const r = runs.get(id);
    if (!r) return;
    try { await post(`/api/chats/${id}/stop`); } catch { /* fall back to aborting */ }
    r.stopTimer = setTimeout(() => r.ac.abort(), 4000);
  }

  async function regenerate() {
    const view = currentView();
    if (!view || isRunning()) return;
    const last = view.messages[view.messages.length - 1];
    if (last?.role === 'assistant') { last._parts?.root.remove(); view.messages.pop(); }
    await runTurn('', { regenerate: true });
  }

  // ----- events -----
  ta.addEventListener('input', () => { autosize(); updateSend(); updatePop(); });
  ta.addEventListener('keydown', (e) => {
    if (!pop.hidden) {
      if (e.key === 'ArrowDown') { e.preventDefault(); popSel = (popSel + 1) % popItems.length; updatePop(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); popSel = (popSel - 1 + popItems.length) % popItems.length; updatePop(); return; }
      if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); pickCommand(popItems[popSel]); return; }
      if (e.key === 'Escape') { e.preventDefault(); pop.hidden = true; return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  ta.addEventListener('blur', () => setTimeout(() => { pop.hidden = true; }, 120));
  scroller.addEventListener('click', (e) => {
    const a = e.target.closest('a.code-link');
    if (!a) return;
    e.preventDefault();
    emit('open-file', { path: a.dataset.path, line: a.dataset.line ? Number(a.dataset.line) : null });
  });

  on('chat:select', ({ id, focus }) => selectChat(id, { focus }));
  on('chats:changed', renderHead);
  on('project:opened', () => {
    for (const r of runs.values()) r.ac.abort();
    runs.clear();
    views.clear();
    state.chatId = null;
    pinned = null;
    ctxOff = false;
    clear(scroller);
    if (!state.project) scroller.append(emptyState());
    renderHead();
    updateSend();
  });
  on('selection:changed', (c) => { editorCtx = c; renderCtx(); });
  on('active:changed', () => { editorCtx = getActiveContext(); renderCtx(); refreshEmpty(); });
  on('assistant:focus', () => {
    emit('assistant:toggle', true);
    editorCtx = getActiveContext();
    ctxOff = false;
    renderCtx();
    setTimeout(() => ta.focus(), 0);
  });
  on('assistant:command', async ({ content, file, selection }) => {
    emit('assistant:toggle', true);
    if (!state.project) return;
    if (isRunning()) { toast('The assistant is still answering. Stop it or wait.'); return; }
    const cmd = content.match(/^\/(\w+)/)?.[1];
    const def = cmd && state.commands.find((c) => c.name === cmd);
    if (def?.ai === 'required' && !state.ai.connected) { toast(`/${cmd} needs ${aiName(state.ai)}, which is not connected on this server.`, 'error'); return; }
    const ctx = file ? { file, selection: selection || null } : (getActiveContext() || {});
    try { await runTurn(content, { context: ctx }); } catch (e) { toast(e.message, 'error'); }
  });
  on('assistant:visibility', (v) => { if (v) setTimeout(() => toBottom(true), 0); });

  renderHead();
  renderCtx();
  updateSend();
  if (!state.project) scroller.append(emptyState());
  return { el };
}
