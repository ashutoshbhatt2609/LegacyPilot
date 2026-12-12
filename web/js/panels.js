// Bottom panel: Problems, Tests, Output and Structure.
import { h, icon, iconBtn, clear, toast, menu, modal, confirmDialog, plural, formatDateTime, pressKey, refocus } from './dom.js';
import { get, post, del, q, stream } from './api.js';
import { state, on, emit, pid, prefs } from './store.js';
import { loadProblems, loadSuites, refreshFiles } from './project.js';
import { aiName } from './checks.js';

const SEV_ICON = { error: 'circle-x', warning: 'triangle-alert', info: 'info', hint: 'lightbulb' };

export function createPanel() {
  const tabsEl = h('div', { class: 'panel-tabs' });
  const body = h('div', { class: 'panel-body' });
  const el = h('section', { class: 'panel', 'aria-label': 'Panel' }, tabsEl, body);
  let current = prefs.get('panelTab', 'problems');
  const views = { problems: problemsView(), tests: testsView(), output: outputView(), structure: structureView() };
  const labels = { problems: 'Problems', tests: 'Tests', output: 'Output', structure: 'Structure' };

  function renderTabs() {
    clear(tabsEl);
    for (const k of Object.keys(views)) {
      const n = views[k].count?.();
      tabsEl.append(h('button', { class: `ptab ${k === current ? 'active' : ''}`, onClick: () => select(k) }, labels[k], n ? h('span', { class: `n ${k === 'problems' && state.problems.some((p) => p.severity === 'error') ? 'err' : ''}` }, String(n)) : null));
    }
    tabsEl.append(h('div', { class: 'panel-actions' }, ...(views[current].actions?.() || []), iconBtn('x', 'Hide panel', () => emit('panel:toggle', false), { cls: 'sm', size: 14 })));
  }
  function select(k) {
    current = k;
    prefs.set('panelTab', k);
    clear(body).append(views[k].el);
    views[k].show?.();
    renderTabs();
  }
  on('panel:select', (k) => { emit('panel:show'); select(k); });
  on('panel:refresh-tabs', renderTabs);
  for (const ev of ['problems:changed', 'suites:changed', 'project:opened']) on(ev, renderTabs);
  select(current);
  return { el };
}

// ----- problems -----------------------------------------------------------------------
function problemsView() {
  const el = h('div');
  let filter = 'all';
  let loading = false;
  let error = null;
  const render = () => {
    clear(el);
    if (!state.project) { el.append(h('div', { class: 'panel-empty' }, 'Open a project to see problems.')); return; }
    if (error) { el.append(h('div', { class: 'panel-empty' }, icon('circle-alert', 18), error)); return; }
    const list = state.problems.filter((p) => filter === 'all' || (filter === 'notes' ? ['info', 'hint'].includes(p.severity) : p.severity === filter.slice(0, -1)));
    if (!list.length) {
      el.append(h('div', { class: 'panel-empty' }, icon(loading ? 'loader-circle' : 'circle-check', 18, loading ? 'spin' : ''), loading ? 'Analyzing the project…' : filter === 'all' ? 'No problems found in this project.' : 'Nothing matches this filter.'));
      return;
    }
    const byFile = new Map();
    for (const p of list) { if (!byFile.has(p.file)) byFile.set(p.file, []); byFile.get(p.file).push(p); }
    const order = { error: 0, warning: 1, info: 2, hint: 3 };
    const tbody = h('tbody');
    for (const [file, items] of byFile) {
      tbody.append(h('tr', null, h('td', { colspan: 4, style: { background: 'var(--bg-subtle)', fontWeight: 600 } }, h('span', { class: 'row' }, icon('file-code', 13), file, h('span', { class: 'muted' }, `(${items.length})`)))));
      for (const p of items.sort((a, b) => order[a.severity] - order[b.severity] || a.line - b.line)) {
        tbody.append(h('tr', { class: 'click', tabindex: 0, onKeydown: pressKey, onClick: () => emit('open-file', { path: file, line: p.line, col: p.col }) },
          h('td', { style: { width: '24px' } }, h('span', { class: `sev ${p.severity}` }, icon(SEV_ICON[p.severity] || 'info', 14))),
          h('td', null, p.message),
          h('td', { style: { width: '120px' } }, h('code', null, p.code)),
          h('td', { class: 'num', style: { width: '90px', color: 'var(--text-3)' } }, `${p.line}:${p.col || 1}`)));
      }
    }
    el.append(h('table', { class: 'ptable' }, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Message'), h('th', null, 'Code'), h('th', null, 'Line'))), tbody));
  };
  on('problems:loading', () => { loading = true; error = null; if (!state.problems.length) render(); });
  on('problems:changed', () => { loading = false; error = null; render(); });
  on('problems:error', (m) => { loading = false; error = `Analysis failed: ${m}`; render(); });
  on('project:opened', render);
  const seg = () => h('div', { class: 'seg' }, [['all', 'All'], ['errors', 'Errors'], ['warnings', 'Warnings'], ['notes', 'Notes']].map(([k, l]) => h('button', { class: filter === k ? 'on' : '', onClick: () => { filter = k; render(); emit('panel:refresh-tabs'); } }, l)));
  return {
    el, show: render,
    count: () => state.problems.filter((p) => p.severity === 'error' || p.severity === 'warning').length,
    actions: () => (state.project ? [seg(), iconBtn('refresh-cw', 'Re-analyze project', () => loadProblems(), { cls: 'sm', size: 14 })] : []),
  };
}

// ----- tests ---------------------------------------------------------------------------
function kv(obj, max = 6) {
  const entries = Object.entries(obj || {});
  if (!entries.length) return h('span', { class: 'muted' }, 'baseline');
  return h('div', { class: 'cellcode' }, entries.slice(0, max).map(([k, v]) => h('div', null, `${k} = ${Array.isArray(v) ? `[${v.join(', ')}]` : String(v).trim() === '' ? '(spaces)' : v}`)), entries.length > max ? h('div', { class: 'muted' }, `+${entries.length - max} more`) : null);
}

function testsView() {
  const el = h('div', { class: 'split' });
  const list = h('div', { class: 'list' });
  const detail = h('div', { class: 'detail' });
  el.append(list, detail);
  let selected = null;
  let suite = null;
  const results = new Map(); // key -> last run result (this session)
  let busy = null;

  const renderList = () => {
    clear(list);
    if (!state.project) { list.append(h('div', { class: 'panel-empty' }, 'Open a project first.')); return; }
    const active = state.active?.path && state.active.language ? state.active.path : null;
    const copybook = active && state.files.find((f) => f.path === active)?.kind === 'copybook';
    list.append(h('div', { style: { padding: '8px', borderBottom: '1px solid var(--border)' } },
      (() => {
        const label = copybook ? 'Copybooks are tested via their programs' : active ? `Generate for ${active.split('/').pop()}` : 'Open a source file to generate';
        return h('button', { class: 'btn btn-sm btn-block', disabled: !active || copybook || busy, title: copybook ? 'A copybook is tested through the programs that copy it' : label, onClick: () => generateFor(active) },
          icon('plus', 14), h('span', { class: 'lbl' }, label));
      })()));
    if (!state.suites.length) { list.append(h('div', { class: 'panel-empty small' }, 'No suites yet. Suites are stored with the project and re-run against every change.')); return; }
    for (const s of state.suites) {
      const run = results.get(s.key) || (s.lastRun ? { failed: s.lastRun.failed, passed: s.lastRun.passed, total: s.lastRun.total } : null);
      list.append(h('div', { class: `list-item ${s.key === selected ? 'sel' : ''}`, tabindex: 0, role: 'button', onKeydown: pressKey, 'aria-current': s.key === selected ? 'true' : null, dataset: { key: s.key }, onClick: (e) => { selectSuite(s.key); if (!e.detail) refocus(list, s.key); } },
        h('div', { class: 't' }, icon('flask-conical', 14), s.unit, run ? h('span', { class: `badge ${run.failed ? 'danger' : 'success'}` }, run.failed ? `${run.failed} failing` : 'passing') : null),
        h('div', { class: 'd' }, h('span', null, s.file), h('span', null, plural(s.cases, 'case')), s.coverage !== null ? h('span', null, `${s.coverage}% cov`) : null)));
    }
  };

  async function generateFor(path) {
    try {
      const all = await get(`/api/projects/${pid()}/tests/targets?${q({ path })}`);
      const targets = all.filter((t) => t.callable);
      if (!targets.length) { toast(all.find((t) => t.reason)?.reason || 'No unit in this file can be tested automatically.', 'error'); return; }
      const go = async (unit) => {
        busy = `Generating cases for ${unit}…`; renderDetail(); renderList();
        try {
          const r = await post(`/api/projects/${pid()}/tests`, { path, unit });
          await loadSuites();
          busy = null;
          await selectSuite(r.key);
          toast(`Generated ${plural(r.suite.cases.length, 'case')} for ${unit}`);
        } catch (e) { busy = null; toast(e.message, 'error'); renderDetail(); renderList(); }
      };
      if (targets.length === 1) return go(targets[0].unit);
      const anchor = list.querySelector('button');
      menu(anchor, targets.map((t) => ({ label: `${t.unit} · ${t.kind}`, icon: 'flask-conical', onClick: () => go(t.unit) })));
    } catch (e) { toast(e.message, 'error'); }
  }

  async function selectSuite(key) {
    selected = key;
    renderList();
    try { suite = await get(`/api/projects/${pid()}/tests/${key}`); } catch (e) { suite = null; toast(e.message, 'error'); }
    renderDetail();
  }

  async function runSuite() {
    busy = 'Running the suite against the current code…'; renderDetail();
    try {
      const r = await post(`/api/projects/${pid()}/tests/${selected}/run`);
      if (r.error) { toast(r.error, 'error'); busy = null; renderDetail(); return; }
      results.set(selected, r);
      busy = null;
      await loadSuites();
      renderDetail();
      toast(r.failed ? `${r.failed} of ${r.total} cases changed behaviour` : `All ${r.total} cases pass`, r.failed ? 'error' : 'info');
    } catch (e) { busy = null; renderDetail(); toast(e.message, 'error'); }
  }

  async function reviewSuite() {
    busy = `${aiName(state.ai)} is reviewing the results against the business rules…`; renderDetail();
    let summary = null;
    let failure = null;
    try {
      await stream(`/api/projects/${pid()}/tests/${selected}/review`, {}, (ev, data) => {
        if (ev === 'done') summary = data;
        if (ev === 'error') failure = data.message;
      });
      if (failure) throw new Error(failure);
      busy = null;
      await loadSuites();
      await selectSuite(selected);
      if (summary) toast(`Review done: ${plural(summary.findings, 'finding')}, ${plural(summary.added, 'new scenario')}`);
    } catch (e) { busy = null; renderDetail(); toast(e.message, 'error'); }
  }

  async function showDriver() {
    try {
      const d = await get(`/api/projects/${pid()}/tests/${selected}/driver`);
      const code = h('pre', { class: 'output', style: { maxHeight: '60vh', overflow: 'auto', border: '1px solid var(--border)', borderRadius: '6px' } }, d.text);
      modal({
        title: `Standalone test driver · ${d.name}`, sub: 'Compile it with the program under test to run the same cases outside LegacyPilot. It exits with return code 0 when every case matches.', size: 'wide',
        body: code,
        actions: [
          { label: 'Copy', onClick: async () => { await navigator.clipboard.writeText(d.text); toast('Driver copied'); } },
          { label: `Save as tests/${d.name}`, primary: true, onClick: async (c) => { try { const r = await post(`/api/projects/${pid()}/tests/${selected}/driver`); await refreshFiles(r.files); c(); toast(`Saved ${r.path}`); emit('open-file', { path: r.path }); } catch (e) { toast(e.message, 'error'); } } },
        ],
      });
    } catch (e) { toast(e.message, 'error'); }
  }

  async function deleteSuite() {
    const ok = await confirmDialog({ title: 'Delete test suite', message: `Delete the suite for ${suite.target.unit}? The expected values captured from the current code are lost.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    await del(`/api/projects/${pid()}/tests/${selected}`);
    results.delete(selected);
    selected = null; suite = null;
    await loadSuites();
    renderDetail();
  }

  function renderDetail() {
    clear(detail);
    if (busy) { detail.append(h('div', { class: 'panel-empty' }, icon('loader-circle', 18, 'spin'), busy)); return; }
    if (!suite) { detail.append(h('div', { class: 'panel-empty' }, icon('flask-conical', 18), 'Select a suite, or generate one for the open file. Cases come from boundary values of every comparison and condition; expected values are captured from the current code.')); return; }
    const res = results.get(selected);
    const byId = new Map((res?.cases || []).map((c) => [c.id, c]));
    const cov = res?.coverage?.percent ?? suite.coverage?.percent ?? null;
    detail.append(h('div', { class: 'detail-head' },
      h('span', { class: 'title' }, suite.target.unit), h('a', { href: '#', onClick: (e) => { e.preventDefault(); emit('open-file', { path: suite.target.file }); } }, suite.target.file),
      h('span', { class: 'badge' }, suite.mode === 'call' ? 'Called unit' : 'Full run'), h('span', { class: 'badge' }, plural(suite.cases.length, 'case')),
      cov !== null ? h('span', { class: 'row small muted' }, h('span', { class: 'meter' }, h('span', { style: { width: `${cov}%` } })), `${cov}% statements`) : null,
      suite.review ? h('span', { class: `badge ${suite.review.findings.length ? 'warning' : 'success'}` }, suite.review.findings.length ? plural(suite.review.findings.length, 'finding') : 'Reviewed') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm btn-primary', onClick: runSuite }, icon('play', 13), 'Run'),
      state.ai.connected ? h('button', { class: 'btn btn-sm', onClick: reviewSuite }, icon('scan-search', 13), `Review with ${aiName(state.ai)}`) : null,
      suite.mode === 'call' ? h('button', { class: 'btn btn-sm', onClick: showDriver }, icon('braces', 13), 'Driver') : null,
      iconBtn('trash-2', 'Delete suite', deleteSuite, { cls: 'sm', size: 14 })));
    if (res) {
      detail.append(h('div', { class: 'output-head' }, h('span', { class: `badge ${res.failed ? 'danger' : 'success'}` }, res.failed ? `${res.failed} of ${res.total} failed` : `${res.total} of ${res.total} passed`), h('span', null, `Ran ${formatDateTime(res.at)} in ${res.ms} ms`), res.failed ? h('span', null, 'A failure means the current code produces different results from when the suite was captured.') : null));
    }
    if (suite.mode !== 'call') {
      const exp = suite.cases[0].expected;
      const out = exp.displays ? exp.displays.join('\n') : exp.stdout || '';
      detail.append(h('div', { class: 'output-head' }, h('span', null, 'Expected output captured from a full run with the project data files')));
      const r0 = byId.get('C01');
      if (r0 && !r0.ok) detail.append(h('table', { class: 'ptable' }, h('thead', null, h('tr', null, h('th', null, 'Where'), h('th', null, 'Expected'), h('th', null, 'Actual'))), h('tbody', null, r0.diffs.map((d) => h('tr', null, h('td', null, d.field), h('td', { class: 'cellcode' }, d.expected), h('td', { class: 'cellcode' }, d.actual))))));
      detail.append(h('pre', { class: 'output' }, out || '(no output)'));
      return;
    }
    const tbody = h('tbody');
    for (const c of suite.cases) {
      const r = byId.get(c.id);
      const status = r ? (r.ok ? h('span', { class: 'badge success' }, 'pass') : h('span', { class: 'badge danger' }, 'fail')) : h('span', { class: 'muted small' }, c.expected?.status === 'ok' ? 'captured' : c.expected?.status || '-');
      tbody.append(h('tr', null,
        h('td', { class: 'num', style: { whiteSpace: 'nowrap' } }, c.id, c.source === 'ai' ? h('span', { class: 'badge accent', style: { marginLeft: '6px' } }, 'AI') : null),
        h('td', { style: { minWidth: '200px' } }, h('div', { style: { fontWeight: 500 } }, c.title), h('div', { class: 'muted small' }, c.rationale || '')),
        h('td', null, kv(c.changes)),
        h('td', null, kv(c.expected?.outputs)),
        h('td', null, status)));
      if (r && !r.ok) tbody.append(h('tr', null, h('td', null, ''), h('td', { colspan: 4 }, h('div', { class: 'cellcode', style: { color: 'var(--danger)' } }, r.diffs.map((d) => h('div', null, `${d.field}: expected ${d.expected}, now ${d.actual}`))))));
      if (c.review) tbody.append(h('tr', null, h('td', null, ''), h('td', { colspan: 4 }, h('div', { class: 'check warn' }, icon('triangle-alert', 14), h('span', null, h('b', null, c.review.severity === 'bug' ? 'Possible bug: ' : 'Question: '), c.review.explanation, h('span', { class: 'muted' }, ` (rule: ${c.review.rule})`))))));
    }
    detail.append(h('table', { class: 'ptable' }, h('thead', null, h('tr', null, h('th', null, 'Case'), h('th', null, 'Scenario'), h('th', null, 'Inputs (changes from baseline)'), h('th', null, 'Expected outputs'), h('th', null, 'Result'))), tbody));
  }

  on('suites:changed', renderList);
  on('active:changed', renderList);
  on('project:opened', () => { selected = null; suite = null; results.clear(); renderList(); renderDetail(); });
  on('suite:open', async ({ key }) => { emit('panel:select', 'tests'); await loadSuites(); await selectSuite(key); });
  on('suite:run', async ({ key }) => { emit('panel:select', 'tests'); await loadSuites(); await selectSuite(key); if (suite) await runSuite(); });
  return { el, show: () => { renderList(); renderDetail(); }, count: () => state.suites.length };
}

// ----- output --------------------------------------------------------------------------
function outputView() {
  const el = h('div');
  let last = null;
  let running = null;
  const render = () => {
    clear(el);
    if (running) { el.append(h('div', { class: 'panel-empty' }, icon('loader-circle', 18, 'spin'), `Running ${running}…`)); return; }
    if (!last) {
      el.append(h('div', { class: 'panel-empty' }, icon('terminal', 18), 'Run a main program with the Run button in the editor toolbar. COBOL runs on the built-in runtime with the project data files; FORTRAN is compiled with gfortran.'));
      return;
    }
    const ok = last.status === 'ok' || last.status === 'stopped';
    el.append(h('div', { class: 'output-head' },
      h('b', null, last.path), h('span', { class: `badge ${ok && !last.error ? 'success' : 'danger'}` }, last.error && !last.stdout ? 'error' : last.status),
      last.returnCode !== undefined && last.returnCode !== null ? h('span', null, `return code ${last.returnCode}`) : null,
      last.ms !== undefined ? h('span', null, `${last.ms} ms`) : null, last.steps ? h('span', null, `${last.steps.toLocaleString()} statements`) : null,
      last.coverage ? h('span', { class: 'row' }, h('span', { class: 'meter' }, h('span', { style: { width: `${last.coverage.percent}%` } })), `${last.coverage.percent}% coverage`) : null,
      last.engine ? h('span', { class: 'muted' }, last.engine) : null));
    if (last.error) el.append(h('div', { class: 'msg-error', style: { margin: '10px 14px' } }, icon('circle-alert', 14), h('span', null, last.error)));
    if (last.diagnostics?.length) el.append(h('pre', { class: 'output', style: { color: 'var(--danger)' } }, last.diagnostics.map((d) => `${d.file || ''}:${d.line}:${d.col} ${d.message}`).join('\n')));
    el.append(h('pre', { class: 'output' }, last.stdout || (last.error ? '' : '(no output)')));
    if (last.files && Object.keys(last.files).length) for (const [name, content] of Object.entries(last.files)) el.append(h('div', { class: 'output-head' }, icon('file-text', 13), `Output file ${name}`), h('pre', { class: 'output' }, Array.isArray(content) ? content.join('\n') : String(content)));
  };
  on('output:running', (p) => { running = p; render(); });
  on('output:result', (r) => { running = null; last = r; render(); });
  on('project:opened', () => { last = null; running = null; render(); });
  return { el, show: render, actions: () => (last ? [iconBtn('rotate-ccw', 'Clear output', () => { last = null; render(); }, { cls: 'sm', size: 14 })] : []) };
}

// ----- structure -------------------------------------------------------------------------
function structureView() {
  const el = h('div', { class: 'split' });
  const outlineEl = h('div', { class: 'list' });
  const layoutEl = h('div', { class: 'detail' });
  el.append(outlineEl, layoutEl);
  let path = null;
  let layouts = [];
  let selected = 0;
  let seq = 0;
  const load = async () => {
    const p = state.active?.path && state.active.language ? state.active.path : null;
    path = p;
    clear(outlineEl); clear(layoutEl);
    if (!p) { outlineEl.append(h('div', { class: 'panel-empty small' }, 'Open a source file to see its structure.')); return; }
    const my = ++seq;
    try {
      const [outline, lay] = await Promise.all([get(`/api/projects/${pid()}/analysis/outline?${q({ path: p })}`), get(`/api/projects/${pid()}/analysis/layouts?${q({ path: p })}`)]);
      if (my !== seq) return;
      layouts = lay; selected = Math.min(selected, Math.max(0, lay.length - 1));
      const walk = (nodes, depth) => {
        for (const n of nodes) {
          outlineEl.append(h('div', { class: 'outline-row', style: { paddingLeft: `${10 + depth * 14}px` }, tabindex: 0, role: 'button', onKeydown: pressKey, onClick: () => emit('open-file', { path: n.file || p, line: n.line }) }, h('span', { class: 'k' }, n.kind), h('span', null, n.name), n.detail ? h('span', { class: 'd' }, n.detail) : null));
          if (n.children?.length && depth < 3) walk(n.children, depth + 1);
        }
      };
      walk(outline, 0);
      if (!outline.length) outlineEl.append(h('div', { class: 'panel-empty small' }, 'No structure found.'));
      renderLayout();
    } catch (e) { outlineEl.append(h('div', { class: 'panel-empty small' }, e.message)); }
  };
  const renderLayout = () => {
    clear(layoutEl);
    if (!layouts.length) { layoutEl.append(h('div', { class: 'panel-empty small' }, state.active?.language === 'fortran' ? 'Byte layouts apply to COBOL records. FORTRAN units and their arguments are listed on the left.' : 'This file defines no records.')); return; }
    const l = layouts[selected];
    layoutEl.append(h('div', { class: 'detail-head' }, h('select', { class: 'select', style: { width: 'auto', height: '28px' }, onChange: (e) => { selected = Number(e.target.value); renderLayout(); } }, layouts.map((x, i) => h('option', { value: i, selected: i === selected ? true : null }, `${x.name} (${x.size} bytes)`))),
      h('span', { class: 'muted small' }, `${l.section || ''} · defined in ${l.file}:${l.line}`)));
    layoutEl.append(h('table', { class: 'ptable' }, h('thead', null, h('tr', null, ['Level', 'Field', 'PICTURE', 'Usage', 'Offset', 'Bytes', 'Value'].map((t) => h('th', null, t)))),
      h('tbody', null, l.rows.map((r) => h('tr', { class: 'click', tabindex: 0, onKeydown: pressKey, onClick: () => r.line && emit('open-file', { path: r.file || l.file, line: r.line }) },
        h('td', { class: 'num' }, String(r.level).padStart(2, '0')), h('td', { class: 'num', style: { paddingLeft: `${10 + r.depth * 14}px`, fontWeight: r.depth ? 400 : 600 } }, r.name),
        h('td', { class: 'num' }, r.pic || ''), h('td', { class: 'num' }, r.usage || ''), h('td', { class: 'num' }, r.start ?? ''), h('td', { class: 'num' }, r.length ?? ''), h('td', { class: 'num' }, r.value || ''))))));
  };
  on('active:changed', () => { if (el.isConnected) load(); });
  on('file:saved', (p) => { if (p === path && el.isConnected) load(); });
  return { el, show: load };
}
