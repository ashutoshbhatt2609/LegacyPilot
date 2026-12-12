// Static analysis on top of the parsed COBOL model: validation, symbols,
// hovers, outlines, record layouts, paragraph summaries and interfaces.
import { walkStatements, statementRefs, resolveRef, SPECIAL_REGISTERS } from './parser.js';
import { describePic } from './pic.js';
import { FIXED } from './lexer.js';

// ---------------------------------------------------------------------------
// Text rendering of expressions / conditions (used in summaries and prompts)
// ---------------------------------------------------------------------------
export function exprText(e) {
  if (!e) return '';
  switch (e.k) {
    case 'num': return e.v;
    case 'str': return `'${e.v}'`;
    case 'fig': return e.v === 'ZERO' ? 'ZERO' : `${e.v}S`;
    case 'all': return `ALL ${exprText(e.v)}`;
    case 'ref': {
      let s = e.name;
      for (const q of e.quals || []) s += ` OF ${q}`;
      if (e.subs) s += ` (${e.subs.map(exprText).join(', ')})`;
      if (e.refmod) s += ` (${exprText(e.refmod.start)}:${e.refmod.len ? exprText(e.refmod.len) : ''})`;
      return s;
    }
    case 'bin': return `${exprText(e.l)} ${e.op} ${exprText(e.r)}`;
    case 'neg': return `-${exprText(e.e)}`;
    case 'paren': return `(${exprText(e.e)})`;
    case 'func': return `FUNCTION ${e.name}${e.args.length ? ` (${e.args.map(exprText).join(' ')})` : ''}`;
    case 'lengthof': return `LENGTH OF ${exprText(e.ref)}`;
    case 'addressof': return `ADDRESS OF ${exprText(e.ref)}`;
    default: return '?';
  }
}

export function condText(c) {
  if (!c) return '';
  switch (c.k) {
    case 'or': return `${condText(c.l)} OR ${condText(c.r)}`;
    case 'and': return `${condText(c.l)} AND ${condText(c.r)}`;
    case 'not': return `NOT ${condText(c.c)}`;
    case 'group': return `(${condText(c.c)})`;
    case 'rel': return `${exprText(c.l)} ${c.neg ? 'NOT ' : ''}${c.op} ${exprText(c.r)}`;
    case 'cond': return exprText(c.ref);
    case 'class': return `${exprText(c.e)} IS ${c.neg ? 'NOT ' : ''}${c.cls}`;
    case 'sign': return `${exprText(c.e)} IS ${c.neg ? 'NOT ' : ''}${c.sign}`;
    default: return '?';
  }
}

function isTransfer(s) {
  return s && ((s.type === 'GO' && !s.dependingOn) || s.type === 'GOBACK' || (s.type === 'STOP' && s.run) || (s.type === 'EXIT' && s.kind === 'PROGRAM'));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
/**
 * @param {string} text  source text
 * @param {object} parsed result of parseCobol
 * @param {object} ctx { file, knownPrograms: Set<string> }
 */
export function validateCobol(text, parsed, ctx = {}) {
  const diags = parsed.diagnostics.filter((d) => !d.file || d.file === ctx.file || d.code === 'COPY_NOT_FOUND');
  const file = ctx.file;
  // ---- format checks on the raw text (fixed format)
  if (parsed.format === FIXED) {
    const lines = text.split(/\r?\n/);
    lines.forEach((ln, i) => {
      if (ln.includes('\t')) diags.push({ severity: 'warning', code: 'TAB', message: 'Tab character in fixed-format source (columns may shift)', file, line: i + 1, col: ln.indexOf('\t') + 1, endCol: ln.indexOf('\t') + 2 });
      if (ln.length > 6 && !' *-/Dd'.includes(ln[6])) {
        diags.push({ severity: 'error', code: 'INDICATOR', message: `Invalid indicator '${ln[6]}' in column 7 (code must start in column 8 or later)`, file, line: i + 1, col: 7, endCol: 8 });
      }
      if (ln.length > 72 && ln.slice(72).trim() && ln[6] !== '*' && ln[6] !== '/') {
        const extra = ln.slice(72).trim();
        // columns 73-80 are an identification area: flag only when it looks like code was cut off
        if (!/^[A-Z0-9]{1,8}$/.test(extra) || ln.slice(7, 72).trim().length > 60) {
          diags.push({ severity: 'warning', code: 'COL72', message: `Text beyond column 72 is ignored by the compiler: '${extra.slice(0, 20)}'`, file, line: i + 1, col: 73, endCol: ln.length + 1 });
        }
      }
    });
  }
  for (const prog of parsed.programs) {
    if (!prog.programId) continue;
    const paraNames = new Set(prog.paragraphs.map((p) => p.name));
    const sectionNames = new Set((prog.sections || []).map((s) => s.name));
    const fileNames = new Set((prog.selects || []).map((s) => s.name));
    const indexNames = new Set(prog.items.flatMap((it) => it.indexedBy || []));
    // duplicate paragraphs
    const seen = new Map();
    for (const p of prog.paragraphs) {
      if (p.implicit) continue;
      if (seen.has(p.name) && !p.section) diags.push({ severity: 'error', code: 'DUP_PARA', message: `Paragraph ${p.name} is defined more than once`, file: p.file, line: p.line, col: p.col, endCol: p.col + p.name.length });
      seen.set(p.name, p);
    }
    // VALUE clause checks
    for (const it of prog.items) {
      if (it.file !== file) continue;
      if (it.value && it.elementary) {
        if (it.category === 'numeric' && it.value.k === 'str') diags.push({ severity: 'warning', code: 'VALUE_TYPE', message: `Alphanumeric VALUE on numeric item ${it.name}`, file, line: it.line, col: it.col, endCol: it.col + 2 });
        if ((it.category === 'alphanumeric' || it.category === 'alphabetic') && it.value.k === 'num') diags.push({ severity: 'warning', code: 'VALUE_TYPE', message: `Numeric VALUE on alphanumeric item ${it.name}`, file, line: it.line, col: it.col, endCol: it.col + 2 });
        if (it.value.k === 'str' && it.value.v.length > it.size) diags.push({ severity: 'warning', code: 'VALUE_TRUNC', message: `VALUE is ${it.value.v.length} characters but ${it.name} holds ${it.size}`, file, line: it.line, col: it.col, endCol: it.col + 2 });
        if (it.value.k === 'num' && it.category === 'numeric') {
          const intPart = it.value.v.replace(/^[+-]/, '').split('.')[0].replace(/^0+/, '');
          const fracPart = (it.value.v.split('.')[1] || '').replace(/0+$/, '');
          if (intPart.length > it.digits - it.scale || fracPart.length > it.scale) diags.push({ severity: 'warning', code: 'VALUE_RANGE', message: `VALUE ${it.value.v} does not fit PIC ${it.pic}`, file, line: it.line, col: it.col, endCol: it.col + 2 });
          if (it.value.v.startsWith('-') && !it.signed) diags.push({ severity: 'warning', code: 'VALUE_SIGN', message: `Negative VALUE on unsigned item ${it.name}`, file, line: it.line, col: it.col, endCol: it.col + 2 });
        }
      }
      if (it.redefines && it.level !== 1) {
        const sibling = it.parent?.children.find((c) => c.name === it.redefines);
        if (!sibling) diags.push({ severity: 'error', code: 'REDEFINES', message: `REDEFINES target ${it.redefines} is not a preceding item at the same level`, file, line: it.line, col: it.col, endCol: it.col + 2 });
      }
      if (it.occurs?.dependingOn && !prog.byName.has(it.occurs.dependingOn)) {
        diags.push({ severity: 'error', code: 'UNDEFINED', message: `OCCURS DEPENDING ON ${it.occurs.dependingOn} is not defined`, file, line: it.line, col: it.col, endCol: it.col + 2 });
      }
    }
    // procedure references
    const checkRef = (ref, role, s) => {
      if (!ref || ref.k !== 'ref') return;
      if (ref.file && ref.file !== file) return;
      if (SPECIAL_REGISTERS.has(ref.name) || indexNames.has(ref.name)) return;
      if (fileNames.has(ref.name) && role === 'meta') return;
      const cands = resolveRef(prog, ref);
      const at = { file: ref.file || file, line: ref.line, col: ref.col, endCol: ref.col + (ref.len || ref.name.length) };
      if (cands.length === 0) {
        const byNameOnly = prog.byName.get(ref.name);
        if (byNameOnly && ref.quals.length) diags.push({ severity: 'error', code: 'QUALIFIER', message: `${ref.name} is not defined under ${ref.quals.join(' OF ')}`, ...at });
        else diags.push({ severity: 'error', code: 'UNDEFINED', message: `${ref.name} is not defined in the DATA DIVISION${suggest(ref.name, prog)}`, ...at });
        return;
      }
      if (cands.length > 1 && !(cands.every((c) => c.level === 88))) {
        const roots = new Set(cands.map((c) => c.record?.name));
        diags.push({ severity: 'error', code: 'AMBIGUOUS', message: `${ref.name} is ambiguous (defined in ${[...roots].join(', ')}); qualify it with OF`, ...at });
        return;
      }
      const item = cands[0];
      if (role === 'write' && item.level === 88) diags.push({ severity: 'error', code: 'COND_TARGET', message: `Condition-name ${ref.name} cannot be a receiving item; use SET ${ref.name} TO TRUE`, ...at });
      if (role === 'set-cond' && item.level !== 88) diags.push({ severity: 'error', code: 'SET_NOT_COND', message: `${ref.name} is not a condition-name (level 88)`, ...at });
      if (role === 'cond' && item.level !== 88) diags.push({ severity: 'error', code: 'NOT_CONDITION', message: `${ref.name} is not a condition-name; a relational condition was expected`, ...at });
      if (item.dims?.length && !ref.subs && item.level !== 88 && role !== 'meta' && s.type !== 'SEARCH' && s.type !== 'INITIALIZE') {
        diags.push({ severity: 'error', code: 'SUBSCRIPT', message: `${ref.name} is in an OCCURS table and needs ${item.dims.length} ${item.dims.length === 1 ? 'subscript' : 'subscripts'}`, ...at });
      } else if (ref.subs && item.dims && ref.subs.length !== item.dims.length && item.level !== 88) {
        diags.push({ severity: 'error', code: 'SUBSCRIPT', message: `${ref.name} needs ${item.dims.length} ${item.dims.length === 1 ? 'subscript' : 'subscripts'}, found ${ref.subs.length}`, ...at });
      }
    };
    const arithTargets = (s) => {
      const out = [];
      if (s.type === 'COMPUTE') out.push(...s.targets.map((t) => t.ref));
      if (['ADD', 'SUBTRACT', 'MULTIPLY', 'DIVIDE'].includes(s.type)) {
        out.push(...(s.to || []).map((t) => t.ref), ...(s.from || []).map((t) => t.ref), ...(s.by || []).map((t) => t.ref), ...(s.into || []).map((t) => t.ref), ...(s.giving || []).map((t) => t.ref));
      }
      return out;
    };
    for (const pg of prog.paragraphs) {
      walkStatements(pg.sentences.flat(), (s) => {
        if (s.file && s.file !== file) return;
        for (const { ref, role } of statementRefs(s)) checkRef(ref, role, s);
        for (const ref of arithTargets(s)) {
          const it = resolveRef(prog, ref)[0];
          if (it && it.elementary && it.category !== 'numeric' && it.category !== 'numeric-edited' && it.level !== 88) {
            diags.push({ severity: 'error', code: 'ARITH_TARGET', message: `${ref.name} (PIC ${it.pic || 'group'}) is not numeric and cannot receive an arithmetic result`, file, line: ref.line, col: ref.col, endCol: ref.col + ref.name.length });
          }
          if (it && !it.elementary && it.level !== 88) diags.push({ severity: 'error', code: 'ARITH_TARGET', message: `Group item ${ref.name} cannot receive an arithmetic result`, file, line: ref.line, col: ref.col, endCol: ref.col + ref.name.length });
        }
        if (s.type === 'MOVE' && s.src && (s.src.k === 'str' || s.src.k === 'num')) {
          for (const t of s.targets) {
            const it = resolveRef(prog, t)[0];
            if (!it || !it.elementary || t.refmod) continue;
            if (s.src.k === 'str' && it.category === 'numeric') diags.push({ severity: 'warning', code: 'MOVE_TYPE', message: `Moving an alphanumeric literal to numeric item ${t.name}`, file, line: t.line, col: t.col, endCol: t.col + t.name.length });
            if (s.src.k === 'str' && (it.category === 'alphanumeric' || it.category === 'alphabetic') && s.src.v.length > it.size) diags.push({ severity: 'warning', code: 'MOVE_TRUNC', message: `'${s.src.v}' (${s.src.v.length} chars) is truncated to ${it.size} characters in ${t.name}`, file, line: t.line, col: t.col, endCol: t.col + t.name.length });
            if (s.src.k === 'num' && it.category === 'numeric') {
              const v = s.src.v.replace(/^[+-]/, '');
              const ip = v.split('.')[0].replace(/^0+/, '');
              if (ip.length > it.digits - it.scale) diags.push({ severity: 'warning', code: 'MOVE_TRUNC', message: `${s.src.v} exceeds PIC ${it.pic} of ${t.name}: high-order digits are lost`, file, line: t.line, col: t.col, endCol: t.col + t.name.length });
            }
          }
        }
        if (s.type === 'PERFORM' && s.target) {
          for (const [n, tok] of [[s.target, s.targetTok], [s.thru, s.thruTok]]) {
            if (n && !paraNames.has(n) && !sectionNames.has(n)) diags.push({ severity: 'error', code: 'NO_PARA', message: `PERFORM target ${n} is not a paragraph or section${suggestPara(n, paraNames)}`, file: tok?.file || file, line: tok?.line || s.line, col: tok?.col || s.col, endCol: (tok?.col || s.col) + n.length });
          }
        }
        if (s.type === 'GO') {
          s.targets.forEach((n, i) => {
            const tok = s.targetToks[i];
            if (!paraNames.has(n) && !sectionNames.has(n)) diags.push({ severity: 'error', code: 'NO_PARA', message: `GO TO target ${n} is not a paragraph or section${suggestPara(n, paraNames)}`, file: tok?.file || file, line: tok?.line || s.line, col: tok?.col || s.col, endCol: (tok?.col || s.col) + n.length });
          });
        }
        if (s.type === 'CALL' && s.program?.k === 'str' && ctx.knownPrograms && !ctx.knownPrograms.has(s.program.v.toUpperCase())) {
          const tok = s.programTok;
          diags.push({ severity: 'info', code: 'EXTERNAL_CALL', message: `Program '${s.program.v}' is not in this workspace (external or system module)`, file, line: tok?.line || s.line, col: tok?.col || s.col, endCol: (tok?.col || s.col) + (tok?.len || 8) });
        }
        if (['OPEN', 'CLOSE'].includes(s.type)) {
          const files = s.type === 'OPEN' ? s.groups.flatMap((g) => g.files) : s.files;
          for (const f of files) if (!fileNames.has(f.name)) diags.push({ severity: 'error', code: 'NO_FILE', message: `${f.name} has no SELECT entry in FILE-CONTROL`, file, line: f.line, col: f.col, endCol: f.col + f.name.length });
        }
        if (s.type === 'READ' && s.fileName && !fileNames.has(s.fileName)) diags.push({ severity: 'error', code: 'NO_FILE', message: `${s.fileName} has no SELECT entry in FILE-CONTROL`, file, line: s.fileTok?.line || s.line, col: s.fileTok?.col || s.col, endCol: (s.fileTok?.col || s.col) + s.fileName.length });
        if (s.type === 'GO') diags.push({ severity: 'hint', code: 'GOTO', message: 'GO TO creates unstructured control flow; consider PERFORM or EXIT PARAGRAPH', file, line: s.line, col: s.col, endCol: s.col + 5 });
        if (s.type === 'IF' && !s.terminated && s.else === null && s.then.some((x) => x.type === 'IF' && !x.terminated)) {
          diags.push({ severity: 'hint', code: 'NESTED_IF', message: 'Nested IF without END-IF relies on period termination; add explicit END-IF scope terminators', file, line: s.line, col: s.col, endCol: s.col + 2 });
        }
      });
    }
    // reachability
    const reach = reachableParagraphs(prog);
    prog.paragraphs.forEach((p, i) => {
      if (p.implicit || p.file !== file) return;
      if (!reach.has(i)) diags.push({ severity: 'hint', code: 'UNREACHABLE', message: `Paragraph ${p.name} is never executed (not performed, not a GO TO target, no fall-through)`, file, line: p.line, col: p.col, endCol: p.col + p.name.length, tags: ['unnecessary'] });
    });
  }
  return dedupe(diags);
}

function dedupe(diags) {
  const seen = new Set();
  return diags.filter((d) => {
    const k = `${d.file}|${d.line}|${d.col}|${d.code}|${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
function suggest(name, prog) {
  let best = null;
  let bd = 3;
  for (const n of prog.byName.keys()) {
    const dd = editDistance(name, n);
    if (dd < bd) { bd = dd; best = n; }
  }
  return best ? ` (did you mean ${best}?)` : '';
}
function suggestPara(name, names) {
  let best = null;
  let bd = 3;
  for (const n of names) { const dd = editDistance(name, n); if (dd < bd) { bd = dd; best = n; } }
  return best ? ` (did you mean ${best}?)` : '';
}

export function reachableParagraphs(prog) {
  const idx = new Map(prog.paragraphs.map((p, i) => [p.name, i]));
  const secRange = new Map();
  for (const s of prog.sections || []) {
    const ids = s.paragraphs.map((n) => idx.get(n)).filter((x) => x !== undefined);
    if (ids.length) secRange.set(s.name, [Math.min(...ids), Math.max(...ids)]);
  }
  const reach = new Set();
  const queue = [];
  const add = (i) => { if (i !== undefined && i < prog.paragraphs.length && !reach.has(i)) { reach.add(i); queue.push(i); } };
  const rangeOf = (n) => secRange.get(n) || (idx.has(n) ? [idx.get(n), idx.get(n)] : null);
  add(0);
  while (queue.length) {
    const i = queue.shift();
    const p = prog.paragraphs[i];
    const stmts = p.sentences.flat();
    walkStatements(stmts, (s) => {
      if (s.type === 'PERFORM' && s.target) {
        const a = rangeOf(s.target);
        const b = s.thru ? rangeOf(s.thru) : a;
        if (a && b) for (let k = a[0]; k <= b[1]; k++) add(k);
      }
      if (s.type === 'GO') for (const t of s.targets) { const r = rangeOf(t); if (r) add(r[0]); }
    });
    const last = stmts[stmts.length - 1];
    if (!isTransfer(last)) add(i + 1);
  }
  return reach;
}

// ---------------------------------------------------------------------------
// Symbols, hover, outline, layout
// ---------------------------------------------------------------------------
export function usageText(item) {
  const u = item.usageRaw || (item.usage && item.usage !== 'display' ? item.usage.toUpperCase() : '');
  return u;
}

export function itemTypeText(item) {
  if (item.level === 88) return 'condition-name';
  if (!item.elementary) return `group, ${item.size} bytes`;
  const cat = item.category;
  if (cat === 'numeric') {
    const kind = item.usage === 'packed' ? 'packed decimal' : item.usage === 'binary' ? 'binary' : item.usage === 'float4' || item.usage === 'float8' ? 'floating point' : 'zoned decimal';
    return `${item.signed ? 'signed' : 'unsigned'} ${kind}, ${item.digits} digit${item.digits === 1 ? '' : 's'}${item.scale > 0 ? ` (${item.scale} decimal${item.scale === 1 ? '' : 's'})` : ''}, ${item.size} byte${item.size === 1 ? '' : 's'}`;
  }
  if (cat === 'numeric-edited') return `numeric-edited, ${item.size} characters`;
  return `${cat}, ${item.size} character${item.size === 1 ? '' : 's'}`;
}

function valueText(v) {
  if (!v) return '';
  if (v.k === 'num') return v.v;
  if (v.k === 'str') return `'${v.v}'`;
  if (v.k === 'fig') return v.v === 'ZERO' ? 'ZERO' : `${v.v}S`;
  if (v.k === 'all') return `ALL ${valueText(v.v)}`;
  return '';
}

export function itemPath(item) {
  const parts = [];
  let p = item;
  while (p) { parts.unshift(p.filler ? 'FILLER' : p.name); p = p.parent; }
  return parts.join(' > ');
}

export function itemHover(item, relPath = (f) => f) {
  const lines = [];
  const lvl = String(item.level).padStart(2, '0');
  lines.push(`**${item.name}** · level ${lvl} · ${item.section} SECTION`);
  if (item.level === 88) {
    const vals = (item.values || []).map(({ v, thru }) => (thru ? `${valueText(v)} THRU ${valueText(thru)}` : valueText(v))).join(', ');
    lines.push(`Condition on \`${item.parent?.name}\`: true when value is ${vals}`);
  } else {
    const pic = describePic(item);
    lines.push(`\`${pic || 'group'}\` — ${itemTypeText(item)}`);
    if (item.record) lines.push(`Offset ${item.offset} in ${item.record.name}${item.record !== item ? ` (${item.record.size} bytes)` : ''}${item.occurs ? ` · OCCURS ${item.occurs.max}${item.occurs.dependingOn ? ` DEPENDING ON ${item.occurs.dependingOn}` : ''}` : ''}`);
    if (item.redefines) lines.push(`Redefines ${item.redefines}`);
    if (item.value) lines.push(`Initial VALUE ${valueText(item.value)}`);
    const conds = item.children.filter((c) => c.level === 88);
    if (conds.length) lines.push(`Conditions: ${conds.map((c) => `${c.name} (${(c.values || []).map(({ v }) => valueText(v)).join(', ')})`).join(', ')}`);
  }
  if (item.parent && item.level !== 88) lines.push(`Path: ${itemPath(item)}`);
  lines.push(`Defined in ${relPath(item.file)}:${item.line}`);
  return lines.join('\n\n');
}

export function layoutRows(record) {
  const rows = [];
  const visit = (it, depth) => {
    rows.push({
      level: it.level, name: it.filler ? 'FILLER' : it.name, depth, pic: it.pic || '', usage: usageText(it),
      offset: it.offset ?? 0, start: (it.offset ?? 0) + 1, length: it.size ?? 0,
      occurs: it.occurs ? it.occurs.max : null, redefines: it.redefines || null, type: it.level === 88 ? 'condition' : it.elementary ? it.category : 'group',
      value: it.level === 88 ? (it.values || []).map(({ v, thru }) => (thru ? `${valueText(v)} THRU ${valueText(thru)}` : valueText(v))).join(', ') : valueText(it.value),
      file: it.file, line: it.line,
    });
    for (const c of it.children) visit(c, depth + 1);
  };
  visit(record, 0);
  return rows;
}

export function outlineOf(prog) {
  const out = [];
  if (!prog) return out;
  const dataSections = new Map();
  for (const r of prog.records) {
    const key = r.section;
    if (!dataSections.has(key)) dataSections.set(key, []);
    dataSections.get(key).push(r);
  }
  const dataNode = (it) => ({
    kind: it.level === 88 ? 'condition' : it.elementary ? 'field' : 'record',
    name: it.filler ? 'FILLER' : it.name, detail: it.level === 88 ? '88' : `${String(it.level).padStart(2, '0')} ${describePic(it) || ''}`.trim(),
    line: it.line, file: it.file, children: it.children.filter((c) => !c.filler || c.children.length).map(dataNode),
  });
  if (prog.divisions?.data || prog.records.length) {
    out.push({
      kind: 'division', name: 'DATA DIVISION', line: prog.divisions?.data?.line || 1, file: prog.file,
      children: [...dataSections.entries()].map(([sec, recs]) => ({ kind: 'section', name: `${sec} SECTION`, line: recs[0].line, file: recs[0].file, children: recs.map(dataNode) })),
    });
  }
  if (prog.paragraphs.length) {
    const sectionNodes = new Map();
    const procChildren = [];
    for (const p of prog.paragraphs) {
      const node = { kind: 'paragraph', name: p.name, line: p.line, file: p.file, detail: p.implicit ? '' : `${p.sentences.flat().length} stmt` };
      if (p.section) {
        if (!sectionNodes.has(p.section)) {
          const s = prog.sections.find((x) => x.name === p.section);
          const sn = { kind: 'section', name: `${p.section} SECTION`, line: s?.line || p.line, file: p.file, children: [] };
          sectionNodes.set(p.section, sn);
          procChildren.push(sn);
        }
        if (!(p.implicit && p.sectionHeader)) sectionNodes.get(p.section).children.push(node);
      } else procChildren.push(node);
    }
    out.push({ kind: 'division', name: 'PROCEDURE DIVISION', line: prog.divisions?.procedure?.line || 1, file: prog.file, children: procChildren });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Paragraph summaries and program interface
// ---------------------------------------------------------------------------
export function paragraphSummary(prog, para) {
  const reads = new Set();
  const writes = new Set();
  const performs = [];
  const calls = [];
  const conditions = [];
  const computations = [];
  const gotos = [];
  const io = [];
  walkStatements(para.sentences.flat(), (s) => {
    for (const { ref, role } of statementRefs(s)) {
      if (!ref?.name) continue;
      if (role === 'write' || role === 'set-cond') writes.add(ref.name); else reads.add(ref.name);
    }
    if (s.type === 'PERFORM') performs.push(s.target ? `${s.target}${s.thru ? ` THRU ${s.thru}` : ''}${s.until ? ` UNTIL ${condText(s.until)}` : ''}${s.times ? ` ${exprText(s.times)} TIMES` : ''}` : `inline loop${s.until ? ` UNTIL ${condText(s.until)}` : ''}${s.varying ? ` VARYING ${exprText(s.varying[0].ref)}` : ''}`);
    if (s.type === 'CALL') calls.push(exprText(s.program));
    if (s.type === 'IF') conditions.push(condText(s.cond));
    if (s.type === 'EVALUATE') conditions.push(`EVALUATE ${s.subjects.map((x) => (x.k === 'bool' ? String(x.v).toUpperCase() : x.k === 'expr' ? exprText(x.e) : condText(x.c))).join(' ALSO ')} (${s.whens.length} WHEN${s.other ? ' + OTHER' : ''})`);
    if (s.type === 'COMPUTE') computations.push(`${s.targets.map((t) => exprText(t.ref) + (t.rounded ? ' ROUNDED' : '')).join(', ')} = ${exprText(s.expr)}`);
    if (['ADD', 'SUBTRACT', 'MULTIPLY', 'DIVIDE'].includes(s.type)) computations.push(s.type);
    if (s.type === 'GO') gotos.push(s.targets.join(', '));
    if (['OPEN', 'CLOSE', 'READ', 'WRITE', 'REWRITE'].includes(s.type)) io.push(s.type + (s.fileName ? ` ${s.fileName}` : s.record ? ` ${s.record.name}` : ''));
  });
  for (const w of writes) reads.delete(w);
  const performedBy = prog.performs.filter((x) => x.to === para.name).map((x) => x.from);
  const goneToBy = prog.gotos.filter((x) => x.to === para.name).map((x) => x.from);
  return { name: para.name, line: para.line, endLine: para.endLine, statements: para.sentences.flat().length, reads: [...reads], writes: [...writes], performs, performedBy, goneToBy, calls, conditions, computations, gotos, io };
}

/** Inputs/outputs of a subprogram (PROCEDURE DIVISION USING). */
export function programInterface(prog) {
  const params = prog.using.map((u) => prog.records.find((r) => r.name === u.name)).filter(Boolean);
  const readSet = new Set();
  const writeSet = new Set();
  const decisions = [];
  for (const pg of prog.paragraphs) {
    walkStatements(pg.sentences.flat(), (s) => {
      for (const { ref, role } of statementRefs(s)) {
        if (!ref?.name) continue;
        const it = resolveRef(prog, ref)[0];
        if (!it) continue;
        const target = it.level === 88 ? it.parent : it;
        const mark = (x, set) => { set.add(x); if (!x.elementary) for (const c of x.children) if (c.level !== 88) mark(c, set); };
        if (role === 'write' || role === 'set-cond') mark(target, writeSet);
        else mark(target, readSet);
      }
      const collect = (c) => {
        if (!c) return;
        if (['or', 'and'].includes(c.k)) { collect(c.l); collect(c.r); return; }
        if (c.k === 'not' || c.k === 'group') { collect(c.c); return; }
        decisions.push({ text: condText(c), cond: c, line: s.line });
      };
      if (s.type === 'IF') collect(s.cond);
      if (s.type === 'EVALUATE') for (const w of s.whens) for (const set of w.objectSets) for (const o of set) {
        if (o.k === 'cond') collect(o.c);
        else if (o.k === 'value' && s.subjects[0].k === 'expr') decisions.push({ text: `${exprText(s.subjects[0].e)} = ${exprText(o.e)}`, cond: { k: 'rel', l: s.subjects[0].e, op: '=', r: o.e }, line: w.line });
      }
      if (s.type === 'PERFORM' && s.until) collect(s.until);
    });
  }
  const fields = [];
  for (const rec of params) {
    const visit = (it) => {
      if (it.level === 88) return;
      if (it.elementary && !it.filler) {
        const input = readSet.has(it);
        const output = writeSet.has(it);
        fields.push({
          name: it.name, record: rec.name, pic: it.pic, usage: usageText(it), category: it.category, digits: it.digits, scale: it.scale, signed: it.signed, size: it.size,
          occurs: it.dims?.length ? it.dims.map((d) => d.count) : null,
          conditions: it.children.filter((c) => c.level === 88).map((c) => ({ name: c.name, values: (c.values || []).map(({ v, thru }) => ({ v: valueText(v), raw: v, thru: thru ? valueText(thru) : null })) })),
          direction: input && output ? 'inout' : output ? 'out' : input ? 'in' : 'unused',
        });
      }
      for (const c of it.children) visit(c);
    };
    visit(rec);
  }
  return { kind: params.length ? 'subprogram' : 'main', params: params.map((p) => ({ name: p.name, size: p.size, file: p.file, line: p.line })), fields, decisions };
}
