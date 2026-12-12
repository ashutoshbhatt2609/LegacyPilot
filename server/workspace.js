// A project workspace: files on disk, a lazily built per-file analysis
// cache and cross-file indexes (programs, copybooks, procedures, modules).
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { languageFor, allLanguages, DATA_EXTENSIONS } from './languages/index.js';

export const LIMITS = { maxFiles: 2000, maxFileBytes: 1_000_000, maxProjectBytes: 50_000_000 };
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.legacypilot', '.svn', '__pycache__']);
const COPY_EXTS = ['.cpy', '.copy', '.cbl', '.cob', ''];

export class PathError extends Error { constructor(msg) { super(msg); this.status = 400; } }

/** Validate a workspace-relative path; returns the normalized POSIX form. */
export function safeRel(rel) {
  if (typeof rel !== 'string' || !rel.length || rel.length > 240) throw new PathError('Invalid path');
  if (rel.includes('\0')) throw new PathError('Invalid path');
  const p = path.posix.normalize(rel.replace(/\\/g, '/')).replace(/^\.\/+/, '');
  if (p.startsWith('/') || p.startsWith('..') || p.split('/').some((s) => s === '..' || s === '' || s.startsWith('.'))) throw new PathError('Path must stay inside the project and must not use hidden names');
  if (!/^[A-Za-z0-9 _.\-/()]+$/.test(p)) throw new PathError('Path contains unsupported characters');
  return p;
}

export function isTextLike(rel) {
  return !!languageFor(rel) || DATA_EXTENSIONS.includes(path.extname(rel).toLowerCase()) || !path.extname(rel);
}

export class Workspace {
  constructor(root, options = {}) {
    this.root = path.resolve(root);
    this.options = options;
    this.files = new Map(); // rel -> { text, size, mtime }
    this.models = new Map();
    this.version = 0;
  }

  abs(rel) {
    const p = path.resolve(this.root, safeRel(rel));
    if (p !== this.root && !p.startsWith(this.root + path.sep)) throw new PathError('Path escapes the project');
    return p;
  }

  async load() {
    this.files.clear();
    this.models.clear();
    let total = 0;
    const walk = async (dir, relDir) => {
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.') || IGNORED_DIRS.has(e.name)) continue;
        if (e.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(full, rel); continue; }
        if (!e.isFile() || this.files.size >= LIMITS.maxFiles) continue;
        try { safeRel(rel); } catch { continue; }
        if (!isTextLike(rel)) continue;
        const st = await fs.stat(full);
        if (st.size > LIMITS.maxFileBytes || total + st.size > LIMITS.maxProjectBytes) continue;
        total += st.size;
        const raw = await fs.readFile(full, 'latin1');
        // remember the line-ending style so saving a CRLF file does not rewrite every line
        this.files.set(rel, { text: raw.replace(/\r\n/g, '\n'), size: st.size, mtime: st.mtimeMs, eol: raw.includes('\r\n') ? '\r\n' : '\n' });
      }
    };
    await walk(this.root, '');
    this.version++;
    return this;
  }

  has(rel) { return this.files.has(rel); }
  read(rel) {
    const f = this.files.get(rel);
    if (!f) { const e = new Error(`File not found: ${rel}`); e.status = 404; throw e; }
    return f.text;
  }
  hash(rel) { return crypto.createHash('sha256').update(this.read(rel)).digest('hex').slice(0, 16); }

  list() {
    return [...this.files.entries()].map(([rel, f]) => {
      const lang = languageFor(rel);
      return { path: rel, size: f.size, lines: f.text.split('\n').length, language: lang?.id || null, kind: lang ? lang.kindOf(rel) : 'data' };
    }).sort((a, b) => a.path.localeCompare(b.path));
  }

  filesOf(langId) { return [...this.files.keys()].filter((r) => languageFor(r)?.id === langId); }

  model(rel) {
    let m = this.models.get(rel);
    if (!m) {
      const lang = languageFor(rel);
      if (!lang) { const e = new Error('Not a source file of a supported language'); e.status = 400; throw e; }
      m = lang.analyze(this, rel);
      this.models.set(rel, m);
    }
    return m;
  }

  invalidate() { this.models.clear(); this.version++; }

  async write(rel, text) {
    rel = safeRel(rel);
    if (typeof text !== 'string') throw new PathError('Content must be text');
    const eol = this.files.get(rel)?.eol || (text.includes('\r\n') ? '\r\n' : '\n');
    const data = eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n');
    const bytes = Buffer.byteLength(data, 'latin1');
    if (bytes > LIMITS.maxFileBytes) throw new PathError(`File exceeds ${LIMITS.maxFileBytes} bytes`);
    if (!this.files.has(rel) && this.files.size >= LIMITS.maxFiles) throw new PathError('Project file limit reached');
    let total = bytes;
    for (const [r, f] of this.files) if (r !== rel) total += f.size;
    if (total > LIMITS.maxProjectBytes) throw new PathError('Project size limit reached');
    const full = this.abs(rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const real = await fs.realpath(path.dirname(full));
    const realRoot = await fs.realpath(this.root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new PathError('Path escapes the project');
    const tmp = `${full}.lp-${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, data, 'latin1');
    await fs.rename(tmp, full);
    this.files.set(rel, { text: data.replace(/\r\n/g, '\n'), size: bytes, mtime: Date.now(), eol });
    this.invalidate();
    return rel;
  }

  async remove(rel) {
    rel = safeRel(rel);
    if (!this.files.has(rel)) { const e = new Error('File not found'); e.status = 404; throw e; }
    await fs.rm(this.abs(rel), { force: true });
    this.files.delete(rel);
    this.invalidate();
  }

  async rename(from, to) {
    from = safeRel(from); to = safeRel(to);
    if (!this.files.has(from)) { const e = new Error('File not found'); e.status = 404; throw e; }
    if (this.files.has(to)) throw new PathError('A file with that name already exists');
    await fs.mkdir(path.dirname(this.abs(to)), { recursive: true });
    await fs.rename(this.abs(from), this.abs(to));
    this.files.set(to, this.files.get(from));
    this.files.delete(from);
    this.invalidate();
  }

  // ----- COBOL cross-file index ---------------------------------------------
  resolveCopybook(name, overrides = null) {
    const want = String(name).toUpperCase().replace(/^['"]|['"]$/g, '');
    let best = null;
    for (const rel of this.files.keys()) {
      const ext = path.extname(rel).toLowerCase();
      const base = path.basename(rel, path.extname(rel)).toUpperCase();
      if (base !== want || !COPY_EXTS.includes(ext)) continue;
      const rank = COPY_EXTS.indexOf(ext);
      if (!best || rank < best.rank) best = { rel, rank };
    }
    if (!best) return null;
    return { path: best.rel, text: overrides?.get(best.rel) ?? this.read(best.rel) };
  }

  cobolPrograms() {
    const out = new Map();
    for (const rel of this.filesOf('cobol')) {
      if (/\.(cpy|copy)$/i.test(rel)) continue;
      try {
        for (const p of this.model(rel).parsed.programs) if (p.programId && !out.has(p.programId)) out.set(p.programId, rel);
      } catch { /* unparsable file */ }
    }
    return out;
  }
  programNames() { return new Set(this.cobolPrograms().keys()); }
  programFile(name) { return this.cobolPrograms().get(String(name).toUpperCase()) || null; }
  programModel(name, overrides = null) {
    const rel = this.programFile(name);
    if (!rel) return null;
    const lang = languageFor(rel);
    const m = overrides && [...overrides.keys()].some((k) => k === rel || this.model(rel).deps.includes.includes(k))
      ? lang.analyze(this, rel, overrides.get(rel) ?? null, (n) => this.resolveCopybook(n, overrides))
      : this.model(rel);
    return m.parsed.programs.find((p) => p.programId === String(name).toUpperCase()) || null;
  }
  dependentsOf(rel) {
    const out = [];
    for (const f of this.filesOf('cobol')) {
      if (f === rel) continue;
      try { if (this.model(f).deps.includes.includes(rel)) out.push(f); } catch { /* skip */ }
    }
    return out;
  }
  callersOf(name) {
    const out = new Set();
    for (const f of this.filesOf('cobol')) {
      try {
        for (const p of this.model(f).parsed.programs) if (p.calls.some((c) => !c.dynamic && c.target?.toUpperCase() === name)) out.add(p.programId);
      } catch { /* skip */ }
    }
    return [...out];
  }
  copybookNames() {
    return [...new Set([...this.files.keys()].filter((r) => /\.(cpy|copy)$/i.test(r)).map((r) => path.basename(r, path.extname(r)).toUpperCase()))];
  }
  readData(assign) {
    const want = String(assign || '').replace(/^.*[\\/]/, '').toUpperCase();
    if (!want) return null;
    const hits = [...this.files.keys()].filter((r) => path.basename(r).toUpperCase() === want);
    hits.sort((a, b) => (a.includes('data/') ? 0 : 1) - (b.includes('data/') ? 0 : 1));
    return hits.length ? this.read(hits[0]) : null;
  }

  // ----- FORTRAN cross-file index -------------------------------------------
  fortranUnits() {
    const out = [];
    for (const rel of this.filesOf('fortran')) {
      try { for (const u of this.model(rel).parsed.units) out.push({ rel, unit: u }); } catch { /* skip */ }
    }
    return out;
  }
  fortranProcedures() {
    const map = new Map();
    for (const x of this.fortranUnits()) if ((x.unit.kind === 'subroutine' || x.unit.kind === 'function') && !map.has(x.unit.name)) {
      const parent = x.unit.parent ? this.model(x.rel).parsed.units.find((u) => u.name === x.unit.parent) : null;
      if (!parent || parent.kind === 'module') map.set(x.unit.name, x);
    }
    return map;
  }
  fortranModule(name) {
    const x = this.fortranUnits().find((y) => y.unit.kind === 'module' && y.unit.name === name);
    if (!x) return null;
    const u = x.unit;
    const vis = (n) => u.visibility?.get(n) || u.defaultVisibility || 'PUBLIC';
    const publicNames = new Set([...u.symbols.keys(), ...u.contains.map((c) => c.name)].filter((n) => !n.startsWith('%') && vis(n) === 'PUBLIC'));
    return { ...x, publicNames };
  }
  moduleSymbols(name) { const m = this.fortranModule(name); return m ? m.publicNames : null; }
  commonBlocks() {
    const map = new Map();
    for (const { rel, unit } of this.fortranUnits()) for (const cb of unit.commons) {
      if (!map.has(cb.block)) map.set(cb.block, []);
      map.get(cb.block).push({ unit: unit.name, file: rel, types: cb.members.map((mm) => { const s = unit.symbols.get(mm); return (s?.type || s?.implicitType || 'REAL') + (s?.kind ? `(kind=${s.kind})` : '') + (s?.dims ? `(${s.dims.join(',')})` : ''); }) });
    }
    return map;
  }
  fortranCallersOf(name) {
    const out = new Set();
    for (const { unit } of this.fortranUnits()) if (unit.calls.some((c) => c.name === name) || unit.refs.some((r) => r.name === name && r.call && unit.name !== name)) out.add(unit.name);
    return [...out];
  }
  /** Sources to compile: library files (no PROGRAM) in module dependency order, plus an optional main program. */
  fortranSources({ include = null, program = null, overrides = null } = {}) {
    const files = this.filesOf('fortran');
    const info = files.map((rel) => {
      const text = overrides?.get(rel) ?? this.read(rel);
      const m = overrides?.has(rel) ? languageFor(rel).analyze(this, rel, text) : this.model(rel);
      return { rel, text, isProgram: m.parsed.units.some((u) => u.kind === 'program'), defines: m.parsed.units.filter((u) => u.kind === 'module').map((u) => u.name), uses: m.deps.uses };
    });
    const chosen = info.filter((f) => (!f.isProgram) || f.rel === program);
    if (include && !chosen.some((f) => f.rel === include)) { const x = info.find((f) => f.rel === include); if (x && !x.isProgram) chosen.push(x); }
    // topological order on module definitions
    const ordered = [];
    const placed = new Set();
    let guard = 0;
    while (ordered.length < chosen.length && guard++ < 100) {
      for (const f of chosen) {
        if (placed.has(f.rel)) continue;
        const deps = f.uses.filter((u) => chosen.some((g) => g.defines.includes(u) && g.rel !== f.rel));
        if (deps.every((u) => chosen.some((g) => g.defines.includes(u) && placed.has(g.rel)))) { ordered.push(f); placed.add(f.rel); }
      }
    }
    for (const f of chosen) if (!placed.has(f.rel)) ordered.push(f);
    return ordered.map((f, i) => ({ name: `${String(i).padStart(2, '0')}_${path.basename(f.rel)}`, text: f.text, origin: f.rel }));
  }

  // ----- Project-wide views -----------------------------------------------------
  symbols() {
    const out = [];
    for (const rel of this.files.keys()) {
      const lang = languageFor(rel);
      if (!lang) continue;
      try {
        const m = this.model(rel);
        for (const p of m.provides) out.push({ name: p.name, kind: p.kind, file: rel, line: p.line || 1, language: lang.id });
        if (lang.id === 'cobol' && m.prog) {
          for (const pg of m.prog.paragraphs) if (!pg.implicit) out.push({ name: pg.name, kind: 'paragraph', file: rel, line: pg.line, container: m.prog.programId, language: 'cobol' });
          for (const r of m.prog.records) if (r.level === 1 && r.file === rel) out.push({ name: r.name, kind: 'record', file: rel, line: r.line, container: m.prog.programId, language: 'cobol' });
        }
        if (lang.id === 'cobol' && !m.prog && m.parsed.fragment) for (const it of m.parsed.fragment.items) if (!it.filler) out.push({ name: it.name, kind: it.level === 88 ? 'condition' : 'field', file: rel, line: it.line, language: 'cobol' });
      } catch { /* skip */ }
    }
    return out;
  }

  search(query, { regex = false, caseSensitive = false, maxResults = 200 } = {}) {
    let re;
    try { re = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi'); } catch { throw new PathError('Invalid regular expression'); }
    const out = [];
    for (const [rel, f] of this.files) {
      const lines = f.text.split('\n');
      for (let i = 0; i < lines.length && out.length < maxResults; i++) {
        re.lastIndex = 0;
        const m = re.exec(lines[i]);
        if (m) out.push({ file: rel, line: i + 1, col: m.index + 1, endCol: m.index + 1 + Math.max(m[0].length, 1), text: lines[i].slice(0, 200) });
      }
    }
    return out;
  }

  graph() {
    const nodes = new Map();
    const edges = [];
    const node = (id, data) => {
      const cur = nodes.get(id);
      if (!cur) nodes.set(id, { id, ...data });
      else if ((!cur.file || cur.kind === 'external') && data.file && data.kind !== 'external') Object.assign(cur, data);
      return id;
    };
    for (const rel of this.files.keys()) {
      const lang = languageFor(rel);
      if (!lang) continue;
      let m;
      try { m = this.model(rel); } catch { continue; }
      if (lang.id === 'cobol') {
        if (m.prog) {
          for (const p of m.parsed.programs) {
            const id = node(`cobol:${p.programId}`, { label: p.programId, kind: p.using.length ? 'subprogram' : 'program', language: 'cobol', file: rel });
            for (const c of p.calls) if (!c.dynamic && c.target) { const t = node(`cobol:${c.target.toUpperCase()}`, { label: c.target.toUpperCase(), kind: this.programFile(c.target) ? 'subprogram' : 'external', language: 'cobol', file: this.programFile(c.target) }); edges.push({ from: id, to: t, kind: 'calls' }); }
            for (const cb of m.parsed.copybooks) if (!cb.nested) { const t = node(`copy:${cb.name}`, { label: cb.name, kind: 'copybook', language: 'cobol', file: cb.resolved }); edges.push({ from: id, to: t, kind: 'includes' }); }
            for (const s of p.selects) { const t = node(`file:${s.assign || s.name}`, { label: s.assign || s.name, kind: 'dataset', language: 'data', file: null }); edges.push({ from: id, to: t, kind: 'reads/writes' }); }
          }
        } else node(`copy:${path.basename(rel, path.extname(rel)).toUpperCase()}`, { label: path.basename(rel, path.extname(rel)).toUpperCase(), kind: 'copybook', language: 'cobol', file: rel });
      } else if (lang.id === 'fortran') {
        for (const u of m.parsed.units) {
          const id = node(`f:${u.name}`, { label: u.name, kind: u.kind, language: 'fortran', file: rel });
          if (u.parent) edges.push({ from: `f:${u.parent}`, to: id, kind: 'contains' });
          for (const c of new Set(u.calls.map((x) => x.name))) { const t = node(`f:${c}`, { label: c, kind: 'external', language: 'fortran', file: null }); edges.push({ from: id, to: t, kind: 'calls' }); }
          for (const r of new Set(u.refs.filter((x) => x.call).map((x) => x.name))) if (this.fortranProcedures().has(r) && r !== u.name) edges.push({ from: id, to: node(`f:${r}`, { label: r, kind: 'function', language: 'fortran' }), kind: 'calls' });
          for (const us of u.uses) { const t = node(`f:${us.module}`, { label: us.module, kind: 'module', language: 'fortran', file: null }); edges.push({ from: id, to: t, kind: 'uses' }); }
        }
      } else if (lang.graph) {
        // plugin languages add their own nodes and edges (ids may point at COBOL or FORTRAN nodes)
        try { lang.graph(this, rel, m, { node, edge: (e) => edges.push(e) }); } catch { /* skip this file */ }
      }
    }
    const seen = new Set();
    return { nodes: [...nodes.values()], edges: edges.filter((e) => { const k = `${e.from}>${e.to}>${e.kind}`; if (seen.has(k)) return false; seen.add(k); return true; }) };
  }

  /** Files that may change behaviour when `rel` changes. */
  impact(rel) {
    const lang = languageFor(rel);
    if (!lang) return { direct: [], transitive: [] };
    if (lang.id !== 'cobol' && lang.id !== 'fortran') return lang.impact ? lang.impact(this, rel) : { direct: [], transitive: [] };
    const direct = new Set();
    const m = this.model(rel);
    if (lang.id === 'cobol') {
      if (!m.prog) for (const d of this.dependentsOf(rel)) direct.add(d);
      else for (const p of m.parsed.programs) for (const c of this.callersOf(p.programId)) { const f = this.programFile(c); if (f) direct.add(f); }
    } else {
      for (const u of m.parsed.units) {
        for (const c of this.fortranCallersOf(u.name)) { const x = this.fortranUnits().find((y) => y.unit.name === c); if (x && x.rel !== rel) direct.add(x.rel); }
        if (u.kind === 'module') for (const { rel: r, unit } of this.fortranUnits()) if (unit.uses.some((us) => us.module === u.name) && r !== rel) direct.add(r);
      }
    }
    for (const x of this.pluginDependents(rel)) direct.add(x);
    const transitive = new Set();
    const queue = [...direct];
    while (queue.length) {
      const f = queue.shift();
      for (const x of [...this.impact1(f), ...this.pluginDependents(f)]) if (!direct.has(x) && !transitive.has(x) && x !== rel) { transitive.add(x); queue.push(x); }
    }
    return { direct: [...direct], transitive: [...transitive] };
  }
  /** Files of plugin languages that depend on `rel`, for example jobs that run a program defined there. */
  pluginDependents(rel) {
    const own = languageFor(rel);
    return allLanguages().filter((l) => l.dependents && l !== own).flatMap((l) => { try { return l.dependents(this, rel) || []; } catch { return []; } });
  }
  impact1(rel) {
    const lang = languageFor(rel);
    if (lang?.id !== 'cobol') return [];
    const m = this.model(rel);
    return m.parsed.programs.flatMap((p) => this.callersOf(p.programId).map((c) => this.programFile(c)).filter(Boolean));
  }

  stats() {
    const byLang = {};
    let lines = 0;
    for (const [rel, f] of this.files) {
      const id = languageFor(rel)?.id || 'data';
      byLang[id] = byLang[id] || { files: 0, lines: 0 };
      byLang[id].files++;
      const n = f.text.split('\n').length;
      byLang[id].lines += n;
      lines += n;
    }
    return { files: this.files.size, lines, byLanguage: byLang, programs: this.programNames().size, copybooks: this.copybookNames().length, fortranUnits: this.fortranUnits().length };
  }
}

export function existsSync(p) { return fssync.existsSync(p); }
