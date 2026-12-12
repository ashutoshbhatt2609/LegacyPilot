// Project map: statistics, a layered dependency graph, units, proposals and suites.
import { h, icon, clear, plural, formatDateTime, pressKey } from './dom.js';
import { get } from './api.js';
import { state, emit, pid } from './store.js';
import { aiName } from './checks.js';

const SVG = (tag, props, ...children) => h(`svg:${tag}`, props, ...children);
const COLS = [
  { title: 'Jobs', kinds: ['job', 'proc'] },
  { title: 'Programs', kinds: ['program'] },
  { title: 'Subprograms and procedures', kinds: ['subprogram', 'subroutine', 'function', 'procedure'] },
  { title: 'Copybooks and modules', kinds: ['copybook', 'module'] },
  { title: 'Data files and externals', kinds: ['dataset', 'external', 'block data', 'blockdata'] },
];
const KIND_LABEL = { job: 'job', proc: 'procedure', program: 'program', subprogram: 'subprogram', subroutine: 'subroutine', function: 'function', module: 'module', copybook: 'copybook', dataset: 'data file', external: 'not in project' };
const LANG_FILL = { cobol: 'var(--accent)', fortran: 'var(--success)', data: 'var(--text-3)' };
const PLUGIN_FILLS = ['var(--warning)', 'var(--danger)', 'var(--text-2)'];
const EDGE_STYLE = { calls: null, runs: null, includes: '5 4', 'reads/writes': '2 3', uses: '5 4', contains: null };

const colOf = (n) => { const i = COLS.findIndex((c) => c.kinds.includes(n.kind)); return i < 0 ? COLS.length - 1 : i; };
const pluginLanguages = () => (state.languages || []).filter((l) => !LANG_FILL[l.id]);
const langName = (id) => (state.languages || []).find((l) => l.id === id)?.name || String(id).toUpperCase();
const langFill = (id) => LANG_FILL[id] || PLUGIN_FILLS[Math.max(0, pluginLanguages().findIndex((l) => l.id === id)) % PLUGIN_FILLS.length];

function layout(graph) {
  const NODE_W = 188;
  const NODE_H = 42;
  const GAP_Y = 14;
  const COL_W = 270;
  const TOP = 38;
  const cols = COLS.map(() => []);
  for (const n of graph.nodes) cols[colOf(n)].push(n);
  const index = new Map();
  cols.forEach((list) => list.sort((a, b) => (a.language || '').localeCompare(b.language || '') || a.label.localeCompare(b.label)));
  const reindex = () => cols.forEach((list, c) => list.forEach((n, i) => index.set(n.id, { c, i })));
  reindex();
  // barycentre ordering, two sweeps, to reduce crossings
  const neighbours = new Map(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges) { neighbours.get(e.from)?.push(e.to); neighbours.get(e.to)?.push(e.from); }
  for (let sweep = 0; sweep < 2; sweep++) {
    for (let c = 1; c < cols.length; c++) {
      const bc = (n) => { const ys = neighbours.get(n.id).map((id) => index.get(id)).filter((p) => p && p.c < c).map((p) => p.i); return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Infinity; };
      cols[c].sort((a, b) => bc(a) - bc(b) || a.label.localeCompare(b.label));
      reindex();
    }
  }
  const used = cols.map((l, i) => (l.length ? i : -1)).filter((i) => i >= 0);
  const pos = new Map();
  used.forEach((c, k) => cols[c].forEach((n, i) => pos.set(n.id, { x: 24 + k * COL_W, y: TOP + i * (NODE_H + GAP_Y), col: k })));
  const height = TOP + Math.max(1, ...used.map((c) => cols[c].length)) * (NODE_H + GAP_Y) + 10;
  const width = 24 + Math.max(1, used.length) * COL_W - (COL_W - NODE_W) + 24;
  return { pos, used, cols, width, height, NODE_W, NODE_H, COL_W };
}

function graphSvg(graph) {
  const L = layout(graph);
  const svg = SVG('svg', { width: L.width, height: L.height, viewBox: `0 0 ${L.width} ${L.height}`, role: 'img', 'aria-label': 'Dependency graph' });
  L.used.forEach((c, k) => svg.append(SVG('text', { class: 'col-title', x: 24 + k * L.COL_W, y: 22 }, COLS[c].title)));
  const edgeEls = [];
  const edgeGroup = SVG('g');
  svg.append(edgeGroup);
  for (const e of graph.edges) {
    const a = L.pos.get(e.from);
    const b = L.pos.get(e.to);
    if (!a || !b) continue;
    let d;
    if (b.col > a.col) {
      const x1 = a.x + L.NODE_W; const y1 = a.y + L.NODE_H / 2; const x2 = b.x; const y2 = b.y + L.NODE_H / 2; const mx = (x1 + x2) / 2;
      d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    } else if (b.col < a.col) {
      const x1 = a.x; const y1 = a.y + L.NODE_H / 2; const x2 = b.x + L.NODE_W; const y2 = b.y + L.NODE_H / 2; const mx = (x1 + x2) / 2;
      d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    } else {
      const x = a.x + L.NODE_W; const y1 = a.y + L.NODE_H / 2; const y2 = b.y + L.NODE_H / 2; const bulge = 28 + Math.min(40, Math.abs(y2 - y1) / 6);
      d = `M${x},${y1} C${x + bulge},${y1} ${x + bulge},${y2} ${x},${y2}`;
    }
    const path = SVG('path', { class: 'gedge', d, 'stroke-dasharray': EDGE_STYLE[e.kind] || null, 'marker-end': 'url(#lp-arrow)' });
    path.append(SVG('title', null, `${e.from.split(':').pop()} ${e.kind} ${e.to.split(':').pop()}`));
    edgeEls.push({ e, el: path });
    edgeGroup.append(path);
  }
  const defs = SVG('defs', null, SVG('marker', { id: 'lp-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, SVG('path', { d: 'M0,0 L8,4 L0,8 z', style: { fill: 'var(--border-strong)' } })));
  svg.prepend(defs);
  const nodeEls = new Map();
  for (const n of graph.nodes) {
    const p = L.pos.get(n.id);
    if (!p) continue;
    const ext = n.kind === 'external' || (!n.file && n.kind !== 'dataset');
    const label = n.label.length > 22 ? `${n.label.slice(0, 21)}…` : n.label;
    const sub = `${n.language === 'data' ? '' : `${langName(n.language)} `}${KIND_LABEL[n.kind] || n.kind}${n.file ? ` · ${n.file.split('/').pop()}` : ''}`;
    const g = SVG('g', { class: 'gnode', transform: `translate(${p.x},${p.y})`, tabindex: n.file ? 0 : null, role: n.file ? 'button' : null, 'aria-label': `${n.label}, ${sub}` },
      SVG('rect', { width: L.NODE_W, height: L.NODE_H, rx: 6, 'stroke-dasharray': ext ? '4 3' : null }),
      SVG('rect', { class: 'bar', x: 0.5, y: 0.5, width: 3, height: L.NODE_H - 1, rx: 1.5, style: { fill: n.language === 'data' ? LANG_FILL.data : langFill(n.language) } }),
      SVG('text', { x: 12, y: 17 }, label),
      SVG('text', { class: 'k', x: 12, y: 32 }, sub.length > 34 ? `${sub.slice(0, 33)}…` : sub),
      SVG('title', null, `${n.label}\n${sub}${n.file ? `\n${n.file}` : ''}`));
    if (n.file) {
      const open = () => emit('open-file', { path: n.file });
      g.addEventListener('click', open);
      g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
    }
    g.addEventListener('mouseenter', () => highlight(n.id));
    g.addEventListener('mouseleave', () => highlight(null));
    g.addEventListener('focus', () => highlight(n.id));
    g.addEventListener('blur', () => highlight(null));
    nodeEls.set(n.id, g);
    svg.append(g);
  }
  function highlight(id) {
    const linked = new Set(id ? [id] : []);
    for (const { e, el } of edgeEls) {
      const on = id && (e.from === id || e.to === id);
      if (on) { linked.add(e.from); linked.add(e.to); }
      el.classList.toggle('hl', !!on);
      el.classList.toggle('dim', !!id && !on);
    }
    for (const [nid, g] of nodeEls) { g.classList.toggle('hl', nid === id); g.classList.toggle('dim', !!id && !linked.has(nid)); }
  }
  return svg;
}

/** A stat tile; `k` is a label, or [singular, plural] chosen by the value. */
function stat(v, k) {
  const label = Array.isArray(k) ? (v === 1 ? k[0] : k[1]) : k;
  return h('div', { class: 'stat' }, h('div', { class: 'v' }, typeof v === 'number' ? v.toLocaleString() : v), h('div', { class: 'k' }, label));
}

let seq = 0;
export async function renderExplore(host) {
  const my = ++seq;
  if (!state.project) { clear(host).append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' }, h('h2', null, 'No project open'), h('p', null, 'Open a project to see its map.')))); return; }
  if (!host.firstChild) host.append(h('div', { class: 'panel-empty' }, icon('loader-circle', 18, 'spin'), 'Mapping the project…'));
  let graph;
  let proposals;
  try {
    [graph, proposals] = await Promise.all([get(`/api/projects/${pid()}/analysis/graph`), get(`/api/projects/${pid()}/proposals`)]);
  } catch (e) {
    if (my === seq) clear(host).append(h('div', { class: 'panel-empty' }, icon('circle-alert', 18), e.message));
    return;
  }
  if (my !== seq) return;
  const s = state.stats || {};
  const root = h('div', { class: 'explore' });
  root.append(h('h2', null, state.project.name), h('div', { class: 'muted' }, `Created ${formatDateTime(state.project.created_at)} · ${plural(state.files.length, 'file')}`));
  const others = pluginLanguages().filter((l) => s.byLanguage?.[l.id]?.files);
  const otherTile = others.length === 1 ? stat(s.byLanguage[others[0].id].files, [`${others[0].name} file`, `${others[0].name} files`]) : others.length ? stat(others.reduce((a, l) => a + s.byLanguage[l.id].files, 0), ['Other source file', 'Other source files']) : null;
  root.append(h('div', { class: `stats${otherTile ? ' cols-6' : ''}` },
    stat(s.lines || 0, ['Line of code and data', 'Lines of code and data']), stat(s.programs || 0, ['COBOL program', 'COBOL programs']), stat(s.copybooks || 0, ['Copybook', 'Copybooks']), stat(s.fortranUnits || 0, ['FORTRAN unit', 'FORTRAN units']), otherTile,
    stat(state.problems.filter((p) => p.severity === 'error' || p.severity === 'warning').length, ['Error or warning', 'Errors and warnings'])));

  // dependency graph
  root.append(h('div', { class: 'section-title' }, h('h3', null, 'Dependency map'), h('span', { class: 'muted small' }, 'Hover a box to trace its links; click to open the file.')));
  if (!graph.nodes.length) root.append(h('div', { class: 'graph-wrap', style: { padding: '24px' } }, h('span', { class: 'muted' }, 'No source files yet.')));
  else {
    root.append(h('div', { class: 'graph-wrap' }, graphSvg(graph)));
    const present = new Set(graph.nodes.map((n) => n.language));
    root.append(h('div', { class: 'graph-legend' },
      (state.languages || []).filter((l) => present.has(l.id)).map((l) => h('span', null, h('i', { class: 'swatch', style: { background: langFill(l.id) } }), l.name)),
      present.has('data') ? h('span', null, h('i', { class: 'swatch', style: { background: LANG_FILL.data } }), 'Data file') : null,
      h('span', null, h('i', { class: 'line' }), graph.edges.some((e) => e.kind === 'runs') ? 'calls or runs' : 'calls'),
      h('span', null, h('i', { class: 'line dashed' }), 'copies / uses'),
      h('span', null, h('i', { class: 'line dotted' }), 'reads or writes'),
      h('span', null, h('i', { class: 'box dashed' }), 'not in this project')));
  }

  // units table
  const units = graph.nodes.filter((n) => n.file && n.kind !== 'copybook' && n.kind !== 'dataset').sort((a, b) => a.label.localeCompare(b.label));
  if (units.length) {
    const runs = graph.edges.some((e) => e.kind === 'runs');
    const callish = (e) => e.kind === 'calls' || e.kind === 'runs';
    const callers = (id) => graph.edges.filter((e) => e.to === id && callish(e)).map((e) => e.from.split(':').pop());
    const callees = (id) => graph.edges.filter((e) => e.from === id && callish(e)).map((e) => e.to.split(':').pop());
    const deps = (id) => graph.edges.filter((e) => e.from === id && !callish(e)).map((e) => e.to.split(':').pop());
    root.append(h('div', { class: 'section-title' }, h('h3', null, 'Programs and units'), h('span', { class: 'muted small' }, plural(units.length, 'unit'))));
    root.append(h('div', { class: 'table-box' }, h('table', { class: 'ptable' },
      h('thead', null, h('tr', null, ['Unit', 'Kind', 'File', runs ? 'Calls or runs' : 'Calls', runs ? 'Called or run by' : 'Called by', 'Copies, uses, files'].map((t) => h('th', null, t)))),
      h('tbody', null, units.map((n) => h('tr', { class: 'click', tabindex: 0, onKeydown: pressKey, onClick: () => emit('open-file', { path: n.file }) },
        h('td', { class: 'num', style: { fontWeight: 600 } }, n.label), h('td', null, `${langName(n.language)} ${KIND_LABEL[n.kind] || n.kind}`), h('td', { class: 'num' }, n.file),
        h('td', { class: 'num' }, callees(n.id).join(', ') || '–'), h('td', { class: 'num' }, callers(n.id).join(', ') || '–'), h('td', { class: 'num' }, deps(n.id).join(', ') || '–')))))));
  }

  // suites and proposals
  const grid = h('div', { class: 'explore-grid' });
  const suitesBox = h('div', null, h('div', { class: 'section-title' }, h('h3', null, 'Regression suites'), h('span', { class: 'muted small' }, plural(state.suites.length, 'suite'))));
  if (!state.suites.length) suitesBox.append(h('div', { class: 'table-box pad muted small' }, 'No suites yet. Open a program and use Generate tests, or type /tests in the assistant.'));
  else suitesBox.append(h('div', { class: 'table-box' }, state.suites.map((st) => h('div', { class: 'list-item', tabindex: 0, role: 'button', onKeydown: pressKey, onClick: () => emit('suite:open', { key: st.key }) },
    h('div', { class: 't' }, icon('flask-conical', 14), st.unit, st.lastRun ? h('span', { class: `badge ${st.lastRun.failed ? 'danger' : 'success'}` }, st.lastRun.failed ? `${st.lastRun.failed} failing` : 'passing') : h('span', { class: 'badge' }, 'not run')),
    h('div', { class: 'd' }, h('span', null, st.file), h('span', null, plural(st.cases, 'case')), st.coverage !== null ? h('span', null, `${st.coverage}% statements`) : null, st.findings ? h('span', null, plural(st.findings, 'review finding')) : null)))));
  const propBox = h('div', null, h('div', { class: 'section-title' }, h('h3', null, 'Proposed changes'), h('span', { class: 'muted small' }, plural(proposals.length, 'proposal'))));
  if (!proposals.length) propBox.append(h('div', { class: 'table-box pad muted small' }, state.ai.connected ? 'Changes the assistant proposes appear here with their review status.' : `Proposals need ${aiName(state.ai)}, which is not connected on this server.`));
  else {
    const cls = { pending: 'accent', accepted: 'success', rejected: '', superseded: '' };
    propBox.append(h('div', { class: 'table-box' }, proposals.slice(0, 12).map((p) => h('div', { class: 'list-item', tabindex: 0, role: 'button', onKeydown: pressKey, onClick: () => emit('review:proposal', { id: p.id }) },
      h('div', { class: 't' }, icon('git-compare', 14), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.summary), h('span', { class: `badge ${cls[p.status] || ''}` }, p.status)),
      h('div', { class: 'd' }, h('span', null, p.file), h('span', null, formatDateTime(p.created_at)))))));
  }
  grid.append(suitesBox, propBox);
  root.append(grid);
  clear(host).append(root);
}
