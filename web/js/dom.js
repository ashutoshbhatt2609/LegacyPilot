// Small DOM toolkit: element builder, icons, menus, modals, toasts, tooltips
// and safe markdown rendering. No framework, no build step.
import { ICONS } from '/assets/icons.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props = null, ...children) {
  const el = tag.startsWith('svg:') ? document.createElementNS(SVG_NS, tag.slice(4)) : document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'text') el.textContent = v;
      else if (k === 'value' && 'value' in el) el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function icon(name, size = 16, cls = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', size <= 14 ? '2.2' : '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  svg.innerHTML = ICONS[name] || '';
  return svg;
}

export function logoMark(size = 24) {
  return h('span', { class: 'logo-mark', style: { width: `${size}px`, height: `${size}px` } }, (() => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('width', Math.round(size * 0.72));
    svg.setAttribute('height', Math.round(size * 0.72));
    svg.innerHTML = '<path d="M9 8v16h6" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><path d="M17 8h3.5a4 4 0 0 1 0 8H17v8" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>';
    return svg;
  })());
}

/** Icon button with an accessible label and tooltip. */
export function iconBtn(name, label, onClick, { cls = '', size = 16, shortcut = '' } = {}) {
  const b = h('button', { class: `icon-btn ${cls}`, type: 'button', 'aria-label': label, onClick }, icon(name, size));
  tip(b, shortcut ? `${label}  ${shortcut}` : label);
  return b;
}

/** keydown handler that lets a focusable row (div or table row) act like a button on Enter and Space */
export function pressKey(e) {
  if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  e.currentTarget.click();
}

/** Focus the row with this data-key again after a list re-renders (keyboard users keep their place). */
export function refocus(container, key) { container.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus(); }

let tipEl = null;
export function tip(el, text) {
  el._tip = text;
  // an icon-only control takes its accessible name from the tooltip (without the shortcut part)
  if (typeof text === 'string' && (el._tipLabels || (!el.hasAttribute('aria-label') && !el.textContent.trim()))) {
    el._tipLabels = true;
    el.setAttribute('aria-label', text.split('  ')[0]);
  }
  if (el._tipBound) return;
  el._tipBound = true;
  el.addEventListener('mouseenter', () => {
    const source = el._tip;
    const content = typeof source === 'function' ? source() : source;
    tipEl?.remove();
    tipEl = null;
    if (!content) return;
    tipEl = h('div', { class: 'tooltip' }, content);
    document.body.append(tipEl);
    const r = el.getBoundingClientRect();
    const t = tipEl.getBoundingClientRect();
    let left = r.left + r.width / 2 - t.width / 2;
    left = Math.max(6, Math.min(left, window.innerWidth - t.width - 6));
    const top = r.bottom + 6 + t.height > window.innerHeight ? r.top - t.height - 6 : r.bottom + 6;
    Object.assign(tipEl.style, { left: `${left}px`, top: `${top}px` });
  });
  const hide = () => { tipEl?.remove(); tipEl = null; };
  el.addEventListener('mouseleave', hide);
  el.addEventListener('mousedown', hide);
}

export function clear(el) { while (el.firstChild) el.firstChild.remove(); return el; }

// ----- toasts -------------------------------------------------------------------
export function toast(message, kind = 'info', { action = null, timeout = 4200 } = {}) {
  const host = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind}` }, h('span', null, message), action ? h('button', { onClick: () => { action.run(); el.remove(); } }, action.label) : null);
  host.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? timeout + 3000 : timeout);
}

// ----- menus ------------------------------------------------------------------------
let openMenu = null;
export function closeMenu() { if (openMenu) { openMenu.el.remove(); openMenu.anchor?.classList.remove('open'); openMenu = null; } }
document.addEventListener('mousedown', (e) => { if (openMenu && !openMenu.el.contains(e.target) && !openMenu.anchor?.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('blur', closeMenu);

export function menu(anchor, items, { align = 'left', above = false } = {}) {
  if (openMenu?.anchor === anchor) { closeMenu(); return; }
  closeMenu();
  const el = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (!it) continue;
    if (it.separator) { el.append(h('div', { class: 'sep' })); continue; }
    if (it.header) { el.append(h('div', { class: 'mh' }, it.header)); continue; }
    el.append(h('button', {
      class: `mi ${it.danger ? 'danger' : ''}`, role: 'menuitem', disabled: it.disabled || null,
      onClick: () => { closeMenu(); it.onClick?.(); },
    }, it.icon ? icon(it.icon, 15) : null, h('span', null, it.label), it.checked ? icon('check', 14) : null, it.hint ? h('span', { class: 'hint' }, it.hint) : null));
  }
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const m = el.getBoundingClientRect();
  let left = align === 'right' ? r.right - m.width : r.left;
  left = Math.max(6, Math.min(left, window.innerWidth - m.width - 6));
  let top = above ? r.top - m.height - 4 : r.bottom + 4;
  if (top + m.height > window.innerHeight - 6) top = Math.max(6, r.top - m.height - 4);
  Object.assign(el.style, { left: `${left}px`, top: `${top}px` });
  anchor.classList.add('open');
  openMenu = { el, anchor };
}

// ----- modals ----------------------------------------------------------------------
export function modal({ title, sub = null, body, actions = [], size = '', onClose = null, flush = false, headExtra = null }) {
  const overlay = h('div', { class: 'overlay' });
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); onClose?.(); };
  const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); close(); } };
  const foot = actions.length ? h('div', { class: 'modal-foot' }, actions.map((a) => (a instanceof Node ? a : h('button', { class: `btn ${a.primary ? 'btn-primary' : ''} ${a.danger ? 'btn-danger solid' : ''}`, onClick: () => a.onClick(close) }, a.label)))) : null;
  const box = h('div', { class: `modal ${size}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('div', { style: { minWidth: 0 } }, h('h3', null, title), sub ? h('div', { class: 'sub' }, sub) : null), h('div', { class: 'spacer' }), headExtra, iconBtn('x', 'Close', close)),
    h('div', { class: `modal-body ${flush ? 'flush' : ''}` }, body),
    foot);
  overlay.append(box);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  setTimeout(() => box.querySelector('input, textarea, select')?.focus(), 30);
  return { close, el: box, overlay };
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const m = modal({
      title, body: h('p', { style: { margin: 0, color: 'var(--text-2)' } }, message),
      actions: [{ label: 'Cancel', onClick: (c) => { done = true; c(); resolve(false); } }, { label: confirmLabel, primary: !danger, danger, onClick: (c) => { done = true; c(); resolve(true); } }],
      onClose: () => { if (!done) resolve(false); },
    });
    setTimeout(() => m.el.querySelector('.modal-foot .btn:last-child')?.focus(), 40);
  });
}

export function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = 'Save', hint = '' }) {
  return new Promise((resolve) => {
    let done = false;
    const input = h('input', { class: 'input', value, placeholder });
    const submit = (c) => { done = true; c(); resolve(input.value.trim()); };
    const m = modal({
      title, body: h('div', { class: 'field', style: { margin: 0 } }, h('label', null, label), input, hint ? h('div', { class: 'hint' }, hint) : null),
      actions: [{ label: 'Cancel', onClick: (c) => { done = true; c(); resolve(null); } }, { label: confirmLabel, primary: true, onClick: submit }],
      onClose: () => { if (!done) resolve(null); },
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(m.close); });
    setTimeout(() => { input.focus(); input.select(); }, 30);
  });
}

// ----- formatting ----------------------------------------------------------------------
export function formatTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
export function formatDateTime(ts) { return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
export function dayGroup(ts) {
  const d = new Date(ts); const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= start) return 'Today';
  if (d.getTime() >= start - 86400_000) return 'Yesterday';
  if (d.getTime() >= start - 6 * 86400_000) return 'Previous 7 days';
  return 'Earlier';
}
export function plural(n, word, pluralWord = `${word}s`) { return `${n} ${n === 1 ? word : pluralWord}`; }
export function initials(name = '') { return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?'; }

// ----- markdown ---------------------------------------------------------------------------
const FILE_RE = /([A-Za-z0-9_][A-Za-z0-9_./()-]*\.(?:cbl|cob|cpy|cobol|copy|ccp|f|for|f77|ftn|f90|f95|f03|f08|dat|jcl|txt))(?::(\d+)(?:-(\d+))?)?/gi;

// Markdown from the model is untrusted: no forms, buttons, images or inline styles.
const PURIFY = { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input', 'button', 'img'], FORBID_ATTR: ['style'] };

/** Render untrusted markdown to sanitized DOM; file:line references become links. */
export function renderMarkdown(md, { resolveFile = () => null, colorize = null } = {}) {
  const html = window.DOMPurify.sanitize(window.marked.parse(String(md || ''), { gfm: true, breaks: false }), PURIFY);
  const root = h('div', { class: 'md' });
  root.innerHTML = html;
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } else a.removeAttribute('href');
  }
  for (const t of root.querySelectorAll('table')) { const w = h('div', { class: 'table-wrap' }); t.replaceWith(w); w.append(t); }
  for (const pre of root.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const lang = (code?.className.match(/language-([\w-]+)/) || [])[1] || 'text';
    const text = code?.textContent || '';
    const copy = iconBtn('copy', 'Copy code', async () => { await navigator.clipboard.writeText(text); toast('Code copied'); }, { cls: 'sm', size: 14 });
    pre.prepend(h('div', { class: 'pre-head' }, h('span', null, lang), copy));
    if (colorize && code && lang !== 'text') colorize(code, text, lang);
  }
  linkifyFiles(root, resolveFile);
  return root;
}

function linkifyFiles(root, resolveFile) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('pre, a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    FILE_RE.lastIndex = 0;
    if (!FILE_RE.test(text)) continue;
    FILE_RE.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = FILE_RE.exec(text))) {
      const path = resolveFile(m[1]);
      if (!path) continue;
      frag.append(text.slice(last, m.index));
      const line = m[2] ? Number(m[2]) : null;
      frag.append(h('a', { class: 'code-link', href: '#', dataset: { path, line: line || '' } }, m[0]));
      last = m.index + m[0].length;
    }
    if (!last) continue;
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

export function plainText(md) {
  const div = document.createElement('div');
  div.innerHTML = window.DOMPurify.sanitize(window.marked.parse(String(md || '')), PURIFY);
  return div.textContent || '';
}

/** Make a vertical or horizontal drag handle that reports the new size. */
export function resizer(kind, { onDrag, onEnd }) {
  const el = h('div', { class: `resizer ${kind}` });
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    el.classList.add('dragging');
    const move = (ev) => onDrag(ev);
    const up = () => { el.classList.remove('dragging'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); document.body.style.cursor = ''; onEnd?.(); };
    document.body.style.cursor = kind === 'v' ? 'col-resize' : 'row-resize';
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  return el;
}
