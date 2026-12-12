// Diff review: proposals from the assistant and verification of manual edits.
import { h, icon, clear, toast, modal, confirmDialog, plural, formatDateTime } from './dom.js';
import { get, post } from './api.js';
import { state, on, emit, pid } from './store.js';
import { loadMonaco, ensureLanguages, langForPath, rulersFor } from './editor.js';
import { checksEl, afterAccept, modelName } from './assistant.js';

const INTENT = { refactor: 'Refactor', behavior_change: 'Behaviour change', fix: 'Fix', new_code: 'New code' };

export function initReview() {
  on('review:proposal', ({ id }) => openProposal(id).catch((e) => toast(e.message, 'error')));
  on('review:verify', (opts) => openVerify(opts).catch((e) => toast(e.message, 'error')));
}

function sideSection(title, ...content) {
  return h('div', null, h('h5', null, title), ...content);
}

function mismatchList(b) {
  if (!b?.mismatches?.length) return null;
  const rows = b.mismatches.slice(0, 30).map((m) => h('div', { class: 'mm-row' },
    h('div', null, h('b', null, `${m.program ? `${m.program} · ` : ''}${m.id}`), ' ', m.title),
    ...(m.diffs || []).slice(0, 4).map((d) => h('div', { class: 'f' }, `${d.field}: `, h('span', { class: 'was' }, String(d.expected)), ' → ', h('span', { class: 'now' }, String(d.actual))))));
  return h('div', null, h('div', { class: 'mm' }, rows), b.mismatches.length > 30 ? h('div', { class: 'muted small', style: { marginTop: '6px' } }, `${b.mismatches.length - 30} more not shown`) : null);
}

function impactList(v) {
  const files = [...(v?.impact?.direct || []), ...(v?.impact?.transitive || [])];
  if (!files.length) return h('div', { class: 'muted small' }, 'No other file depends on this one.');
  return h('div', { class: 'checks' }, files.map((f, i) => h('div', { class: 'check info' }, icon(i < v.impact.direct.length ? 'file-code' : 'network', 14),
    h('a', { href: '#', onClick: (e) => { e.preventDefault(); emit('open-file', { path: f }); } }, f), i >= v.impact.direct.length ? h('span', { class: 'muted' }, '(through callers)') : null)));
}

/** Builds the two-pane review layout and returns handles for updating it. */
async function reviewLayout({ path, original, modified, readOnly = true, labels = ['Left: current file', 'Right: proposed'] }) {
  await ensureLanguages();
  const monaco = await loadMonaco();
  const lang = langForPath(path);
  const host = h('div', { style: { position: 'absolute', inset: '30px 0 0 0' } });
  let inline = false;
  const toggle = h('button', { class: 'btn btn-ghost btn-sm', style: { height: '24px' } }, 'Inline view');
  const legend = h('div', { class: 'diff-legend' },
    h('span', { class: 'row', style: { gap: '6px' } }, icon('file-code', 13), h('b', { style: { color: 'var(--text)' } }, path)),
    h('span', null, labels[0]), h('span', null, labels[1]), h('span', { class: 'spacer' }),
    h('button', { class: 'btn btn-ghost btn-sm', style: { height: '24px' }, onClick: () => diff.goToDiff?.('previous') }, icon('arrow-up', 13), 'Previous'),
    h('button', { class: 'btn btn-ghost btn-sm', style: { height: '24px' }, onClick: () => diff.goToDiff?.('next') }, icon('arrow-down', 13), 'Next'),
    toggle);
  const diffWrap = h('div', { class: 'diff' }, legend, host);
  const side = h('div', { class: 'side' });
  const root = h('div', { class: 'review' }, diffWrap, side);
  const om = monaco.editor.createModel(original, lang);
  const mm = monaco.editor.createModel(modified, lang);
  const rulers = rulersFor(lang, path);
  const diff = monaco.editor.createDiffEditor(host, {
    automaticLayout: true, readOnly, originalEditable: false, renderSideBySide: true, fontFamily: "'JetBrains Mono', Consolas, monospace", fontSize: state.settings.editorFontSize || 13,
    lineHeight: 20, scrollBeyondLastLine: false, minimap: { enabled: false }, rulers, renderOverviewRuler: true, ignoreTrimWhitespace: false, renderIndicators: true,
    hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 6, revealLineCount: 10 }, padding: { top: 6 }, stickyScroll: { enabled: false },
  });
  diff.setModel({ original: om, modified: mm });
  toggle.addEventListener('click', () => { inline = !inline; diff.updateOptions({ renderSideBySide: !inline }); toggle.textContent = inline ? 'Side by side' : 'Inline view'; });
  const setEditable = (v) => diff.getModifiedEditor().updateOptions({ readOnly: !v });
  const dispose = () => { diff.dispose(); om.dispose(); mm.dispose(); };
  return { root, side, diff, modifiedText: () => mm.getValue(), setEditable, dispose, original: () => om.getValue() };
}

function renderSide(side, { summary, intent, status, stale, v, validating, meta }) {
  clear(side);
  if (stale) side.append(h('div', { class: 'notice warn' }, icon('triangle-alert', 16), h('span', null, 'The file changed after this proposal was made, so it can no longer be applied as is. Ask the assistant to redo the change.')));
  if (summary) side.append(sideSection('Change', h('div', { style: { lineHeight: 1.5 } }, summary), h('div', { class: 'row', style: { marginTop: '8px', flexWrap: 'wrap' } }, intent ? h('span', { class: 'badge' }, INTENT[intent] || intent) : null, status ? h('span', { class: `badge ${status === 'accepted' ? 'success' : status === 'pending' ? 'accent' : ''}` }, status) : null)));
  if (validating) side.append(sideSection('Validation', h('div', { class: 'check info' }, icon('loader-circle', 14, 'spin'), h('span', null, 'Compiling and comparing behaviour…'))));
  else if (v) {
    side.append(sideSection('Validation', checksEl(v, intent)));
    const mmEl = mismatchList(v.behaviour);
    if (mmEl) side.append(sideSection(intent === 'refactor' || !intent ? 'Results that change' : 'Results that change (check they match the intent)', mmEl));
    if (v.syntax?.newErrors?.length) side.append(sideSection('New errors', h('div', { class: 'mm' }, v.syntax.newErrors.map((d) => h('div', { class: 'mm-row' }, h('div', { class: 'f' }, `line ${d.line}:${d.col || 1} ${d.code}`), h('div', null, d.message))))));
    side.append(sideSection('Impact', impactList(v)));
  }
  if (meta) side.append(sideSection('Details', h('dl', { class: 'kv', style: { gridTemplateColumns: '90px 1fr' } }, ...meta.flatMap(([k, val]) => [h('dt', null, k), h('dd', null, val)]))));
}

async function openProposal(id) {
  let p = await get(`/api/proposals/${id}`);
  const layout = await reviewLayout({ path: p.file, original: p.original, modified: p.proposed });
  let v = p.validation;
  let edited = false;
  let validating = false;
  const meta = () => [['Proposed', formatDateTime(p.created_at)], ...(p.decided_at ? [['Decided', formatDateTime(p.decided_at)]] : []), ['File', p.file], ['Lines', `${p.original.split('\n').length} → ${layout.modifiedText().split('\n').length}`]];
  const paint = () => renderSide(layout.side, { summary: p.summary, intent: p.intent, status: p.status, stale: p.stale, v, validating, meta: meta() });
  paint();
  const pending = p.status === 'pending' && !p.stale;
  const editBtn = h('button', { class: 'btn' }, icon('pencil', 14), 'Edit before accepting');
  const revalidate = h('button', { class: 'btn', hidden: true }, icon('shield-check', 14), 'Re-validate');
  const reject = h('button', { class: 'btn btn-danger' }, 'Reject');
  const accept = h('button', { class: 'btn btn-primary' }, icon('check', 14), 'Accept change');
  const actions = pending ? [editBtn, revalidate, h('span', { class: 'spacer' }), reject, accept] : [h('span', { class: 'muted small' }, p.stale ? 'This proposal is out of date.' : `This proposal was ${p.status}.`), h('span', { class: 'spacer' })];
  const dlg = modal({ title: 'Review change', sub: p.summary, body: layout.root, size: 'full', flush: true, actions, onClose: () => layout.dispose() });
  if (!pending) dlg.el.querySelector('.modal-foot').append(h('button', { class: 'btn', onClick: () => dlg.close() }, 'Close'));

  editBtn.addEventListener('click', () => {
    edited = true;
    layout.setEditable(true);
    editBtn.hidden = true;
    revalidate.hidden = false;
    layout.diff.getModifiedEditor().focus();
    toast('You can now edit the proposed version. Re-validate before accepting.');
  });
  revalidate.addEventListener('click', async () => {
    validating = true; paint();
    try { v = await post(`/api/projects/${p.project_id}/verify`, { path: p.file, content: layout.modifiedText() }); } catch (e) { toast(e.message, 'error'); }
    validating = false; paint();
  });
  reject.addEventListener('click', async () => {
    try { await post(`/api/proposals/${p.id}/reject`); emit('proposal:updated', { id: p.id }); dlg.close(); toast('Proposal rejected'); } catch (e) { toast(e.message, 'error'); }
  });
  accept.addEventListener('click', async () => {
    const content = layout.modifiedText();
    const changedByUser = edited && content !== p.proposed;
    if (changedByUser && v === p.validation) {
      const ok = await confirmDialog({ title: 'Accept without re-validating?', message: 'You edited the proposed version but have not re-validated it. Accept it anyway?', confirmLabel: 'Accept' });
      if (!ok) return;
    }
    if (v?.syntax && !v.syntax.ok) {
      const ok = await confirmDialog({ title: 'The change has errors', message: `Validation found ${plural(v.syntax.newErrors.length, 'new error')}. Accept it anyway?`, confirmLabel: 'Accept with errors', danger: true });
      if (!ok) return;
    }
    accept.disabled = true;
    try {
      const r = await post(`/api/proposals/${p.id}/accept`, changedByUser ? { content } : {});
      afterAccept(p.file, r);
      emit('proposal:updated', { id: p.id });
      dlg.close();
      toast(`Applied the change to ${p.file}`, 'info', { action: { label: 'Open file', run: () => emit('open-file', { path: p.file }) } });
    } catch (e) {
      accept.disabled = false;
      toast(e.message, 'error');
      if (e.status === 409) { p = await get(`/api/proposals/${p.id}`); paint(); emit('proposal:updated', { id: p.id }); }
    }
  });
}

async function openVerify({ path, original, modified, onSave }) {
  const layout = await reviewLayout({ path, original, modified, readOnly: false, labels: ['Left: saved file', 'Right: your changes (editable)'] });
  let v = null;
  let validating = true;
  const paint = () => renderSide(layout.side, { summary: 'Your unsaved changes compared with the saved file. LegacyPilot compiles both versions and runs generated cases through each.', v, validating, meta: [['File', path], ['Lines', `${original.split('\n').length} → ${layout.modifiedText().split('\n').length}`]] });
  paint();
  const revalidate = h('button', { class: 'btn' }, icon('shield-check', 14), 'Re-validate');
  const save = h('button', { class: 'btn btn-primary' }, icon('save', 14), 'Save changes');
  const dlg = modal({ title: 'Verify changes', sub: path, body: layout.root, size: 'full', flush: true, actions: [revalidate, h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => dlg.close() }, 'Close'), save], onClose: () => layout.dispose() });
  const run = async () => {
    validating = true; paint();
    try { v = await post(`/api/projects/${pid()}/verify`, { path, content: layout.modifiedText() }); } catch (e) { toast(e.message, 'error'); }
    validating = false; paint();
  };
  revalidate.addEventListener('click', run);
  save.addEventListener('click', async () => { save.disabled = true; try { await onSave(layout.modifiedText()); dlg.close(); } catch (e) { save.disabled = false; toast(e.message, 'error'); } });
  run();
}

export { modelName };
