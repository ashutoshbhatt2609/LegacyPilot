// FORTRAN parser: fixed form (FORTRAN 77) and free form (Fortran 90+).
// Produces program units with symbol tables, statements and references,
// keeping exact source positions for hover / definition / diagnostics.

export const FIXED = 'fixed';
export const FREE = 'free';

export function detectForm(text, file = '') {
  if (/\.(f|for|f77|ftn)$/i.test(file)) return FIXED;
  if (/\.(f90|f95|f03|f08|f18)$/i.test(file)) return FREE;
  const lines = text.split(/\r?\n/).slice(0, 200);
  let fixedHints = 0;
  let freeHints = 0;
  for (const l of lines) {
    if (/^[Cc*]/.test(l)) fixedHints++;
    if (/^ {6}\S/.test(l)) fixedHints++;
    if (/&\s*(!.*)?$/.test(l) || /::/.test(l)) freeHints += 2;
  }
  return fixedHints > freeHints ? FIXED : FREE;
}

// ---------------------------------------------------------------------------
// Logical statements with a character -> (line, col) map
// ---------------------------------------------------------------------------
function stripComment(code) {
  let q = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (q) { if (c === q) { if (code[i + 1] === q) i++; else q = null; } continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '!') return code.slice(0, i);
  }
  return code;
}

function splitSemicolons(text, map) {
  const parts = [];
  let q = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === ';') { parts.push([text.slice(start, i), map.slice(start, i)]); start = i + 1; }
  }
  parts.push([text.slice(start), map.slice(start)]);
  return parts;
}

export function logicalStatements(text, form) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\t/g, '      '));
  const stmts = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    for (const [t, m] of splitSemicolons(cur.text, cur.map)) {
      const lead = t.length - t.trimStart().length;
      const tt = t.trim();
      if (!tt) continue;
      stmts.push({ text: tt, map: m.slice(lead, lead + tt.length), line: m[lead]?.line ?? cur.line, endLine: cur.endLine, label: cur.labelUsed ? null : cur.label });
      cur.labelUsed = true;
    }
    cur = null;
  };
  lines.forEach((raw, idx) => {
    const ln = idx + 1;
    if (form === FIXED) {
      if (!raw.trim() || /^[Cc*!]/.test(raw) || /^[Dd]/.test(raw)) return;
      const labelField = raw.slice(0, 5);
      const cont = raw.length > 5 && raw[5] !== ' ' && raw[5] !== '0';
      const body = stripComment(raw.slice(6, 72));
      const map = [...body].map((_, i) => ({ line: ln, col: 7 + i }));
      if (cont && cur) {
        cur.text += body; cur.map.push(...map); cur.endLine = ln;
        return;
      }
      flush();
      const label = labelField.trim();
      cur = { text: body, map, line: ln, endLine: ln, label: /^\d+$/.test(label) ? label : null };
    } else {
      let code = stripComment(raw);
      if (!code.trim()) return;
      let startCol = 1;
      let continuing = !!(cur && cur.open);
      if (continuing) {
        const m = code.match(/^(\s*)&/);
        if (m) { startCol = m[0].length + 1; code = code.slice(m[0].length); }
      }
      let open = false;
      const t = code.replace(/\s+$/, '');
      if (t.endsWith('&')) { open = true; code = t.slice(0, -1); }
      const map = [...code].map((_, i) => ({ line: ln, col: startCol + i }));
      if (continuing) {
        cur.text += code; cur.map.push(...map); cur.endLine = ln; cur.open = open;
        if (!open) flush();
        return;
      }
      flush();
      let label = null;
      const lm = code.match(/^\s*(\d{1,5})\s+/);
      let text2 = code;
      let map2 = map;
      if (lm) { label = lm[1]; text2 = code.slice(lm[0].length); map2 = map.slice(lm[0].length); }
      cur = { text: text2, map: map2, line: ln, endLine: ln, label, open };
      if (!open) flush();
    }
  });
  flush();
  return stmts;
}

// ---------------------------------------------------------------------------
// Tokenizer for one logical statement
// ---------------------------------------------------------------------------
const DOT_OPS = /^\.(EQ|NE|LT|LE|GT|GE|AND|OR|NOT|EQV|NEQV|TRUE|FALSE)\.(_\w+)?/i;

export function tokenize(st) {
  const s = st.text;
  const toks = [];
  let i = 0;
  const pos = (k) => st.map[k] || st.map[st.map.length - 1] || { line: st.line, col: 1 };
  while (i < s.length) {
    const c = s[i];
    if (c === ' ') { i++; continue; }
    const start = i;
    if (c === "'" || c === '"') {
      let j = i + 1;
      let v = '';
      while (j < s.length) {
        if (s[j] === c) { if (s[j + 1] === c) { v += c; j += 2; continue; } break; }
        v += s[j]; j++;
      }
      toks.push({ t: 's', v, ...pos(start), len: j + 1 - start });
      i = j + 1;
      continue;
    }
    if (c === '.') {
      const m = s.slice(i).match(DOT_OPS);
      if (m) {
        const u = m[1].toUpperCase();
        toks.push({ t: u === 'TRUE' || u === 'FALSE' ? 'l' : 'op', v: `.${u}.`, ...pos(start), len: m[0].length });
        i += m[0].length;
        continue;
      }
    }
    const num = s.slice(i).match(/^(\d+\.(?![A-Za-z]{1,4}\.)\d*|\.\d+|\d+)([EeDdQq][+-]?\d+)?(_\w+)?/);
    if (num && (/\d/.test(c) || (c === '.' && /\d/.test(s[i + 1] || '')))) {
      toks.push({ t: 'n', v: num[0], ...pos(start), len: num[0].length });
      i += num[0].length;
      continue;
    }
    if (/[A-Za-z]/.test(c)) {
      const m = s.slice(i).match(/^[A-Za-z][A-Za-z0-9_$]*/);
      toks.push({ t: 'w', v: m[0], u: m[0].toUpperCase(), ...pos(start), len: m[0].length });
      i += m[0].length;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['**', '//', '==', '/=', '<=', '>=', '=>', '::'].includes(two)) { toks.push({ t: 'op', v: two, ...pos(start), len: 2 }); i += 2; continue; }
    toks.push({ t: c === '(' || c === ')' || c === ',' ? c : 'op', v: c, ...pos(start), len: 1 });
    i++;
  }
  return toks;
}

// ---------------------------------------------------------------------------
// Statement classification and unit structure
// ---------------------------------------------------------------------------
const TYPE_WORDS = new Set(['INTEGER', 'REAL', 'DOUBLE', 'DOUBLEPRECISION', 'COMPLEX', 'DOUBLECOMPLEX', 'LOGICAL', 'CHARACTER', 'BYTE']);
export const INTRINSICS = new Set(('ABS SQRT DBLE REAL INT NINT DNINT MOD MAX MIN EXP LOG LOG10 SIN COS TAN ATAN ATAN2 SIGN LEN TRIM ADJUSTL ADJUSTR INDEX SIZE SUM PRODUCT MAXVAL MINVAL ALLOCATED PRESENT FLOAT IFIX AMAX1 AMIN1 DMAX1 DMIN1 DSQRT DABS DEXP DLOG CHAR ICHAR ACHAR IACHAR HUGE TINY EPSILON KIND SELECTED_REAL_KIND SELECTED_INT_KIND REPEAT LEN_TRIM MATMUL DOT_PRODUCT TRANSPOSE RESHAPE SPREAD PACK COUNT ANY ALL MAXLOC MINLOC LBOUND UBOUND SHAPE MERGE NEW_LINE IAND IOR IEOR ISHFT BTEST IBSET IBCLR CEILING FLOOR AINT ANINT DINT AIMAG CONJG CMPLX DCMPLX LOGICAL NULL ASSOCIATED PRECISION RANGE DIGITS CPU_TIME DATE_AND_TIME SYSTEM_CLOCK RANDOM_NUMBER RANDOM_SEED GET_COMMAND_ARGUMENT COMMAND_ARGUMENT_COUNT MOVE_ALLOC TRANSFER SCAN VERIFY LGE LGT LLE LLT DPROD IDNINT IDINT SNGL DFLOAT MODULO DIM IDIM DDIM ISIGN DSIGN MAX0 MIN0 AMAX0 AMIN0 MAX1 MIN1 SINH COSH TANH ASIN ACOS DSIN DCOS DTAN DATAN DATAN2 ALOG ALOG10 CSQRT CABS CEXP CLOG NORM2 BIT_SIZE EXIT GETENV GET_ENVIRONMENT_VARIABLE IS_IOSTAT_END IS_IOSTAT_EOR').split(' '));
const IO_KEYWORDS = new Set(['UNIT', 'FMT', 'IOSTAT', 'ERR', 'END', 'FILE', 'STATUS', 'ACCESS', 'FORM', 'RECL', 'ACTION', 'POSITION', 'ADVANCE', 'IOMSG', 'NML', 'REC', 'SIZE', 'BLANK', 'DELIM', 'PAD', 'NEWUNIT', 'EXIST', 'OPENED', 'NUMBER', 'NAMED', 'NAME']);

function splitTop(toks, sep = ',') {
  const parts = [];
  let depth = 0;
  let cur = [];
  for (const t of toks) {
    if (t.t === '(') depth++;
    if (t.t === ')') depth--;
    if (depth === 0 && (t.t === sep || (sep !== ',' && t.v === sep))) { parts.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

function matchParen(toks, i) {
  let d = 0;
  for (let k = i; k < toks.length; k++) {
    if (toks[k].t === '(') d++;
    if (toks[k].t === ')') { d--; if (d === 0) return k; }
  }
  return toks.length - 1;
}

const isW = (t, u) => t && t.t === 'w' && t.u === u;
const textOf = (toks) => toks.map((t) => (t.t === 's' ? `'${t.v}'` : t.v)).join(' ').replace(/ \( /g, '(').replace(/ \)/g, ')').replace(/ , /g, ', ').replace(/\( /g, '(');

function parseTypeSpec(toks, i) {
  // returns { type, kind, len, next }
  const t = toks[i];
  if (!t || t.t !== 'w') return null;
  let type = null;
  let j = i + 1;
  if (t.u === 'DOUBLE' && isW(toks[j], 'PRECISION')) { type = 'DOUBLE PRECISION'; j++; }
  else if (t.u === 'DOUBLE' && isW(toks[j], 'COMPLEX')) { type = 'DOUBLE COMPLEX'; j++; }
  else if (t.u === 'DOUBLEPRECISION') type = 'DOUBLE PRECISION';
  else if (t.u === 'DOUBLECOMPLEX') type = 'DOUBLE COMPLEX';
  else if (['INTEGER', 'REAL', 'COMPLEX', 'LOGICAL', 'CHARACTER', 'BYTE'].includes(t.u)) type = t.u;
  else if ((t.u === 'TYPE' || t.u === 'CLASS') && toks[j]?.t === '(') {
    const e = matchParen(toks, j);
    return { type: `${t.u}(${toks.slice(j + 1, e).map((x) => x.v).join('')})`, kind: null, len: null, next: e + 1 };
  } else return null;
  let kind = null;
  let len = null;
  if (toks[j]?.t === '(') {
    const e = matchParen(toks, j);
    const inner = toks.slice(j + 1, e);
    for (const part of splitTop(inner)) {
      if (isW(part[0], 'KIND') && part[1]?.v === '=') kind = part.slice(2).map((x) => x.v).join('');
      else if (isW(part[0], 'LEN') && part[1]?.v === '=') len = part.slice(2).map((x) => x.v).join('');
      else if (type === 'CHARACTER' && len === null) len = part.map((x) => x.v).join('');
      else kind = part.map((x) => x.v).join('');
    }
    j = e + 1;
  } else if (toks[j]?.v === '*') {
    if (toks[j + 1]?.t === '(') { const e = matchParen(toks, j + 1); const v = toks.slice(j + 2, e).map((x) => x.v).join(''); if (type === 'CHARACTER') len = v; else kind = v; j = e + 1; }
    else { const v = toks[j + 1]?.v; if (type === 'CHARACTER') len = v; else kind = v; j += 2; }
  }
  return { type, kind, len, next: j };
}

function parseEntity(part) {
  // name [(dims)] [*len] [= init]
  const n = part[0];
  if (!n || n.t !== 'w') return null;
  const ent = { name: n.u, line: n.line, col: n.col, len: n.len, dims: null, init: null, charLen: null };
  let j = 1;
  if (part[j]?.t === '(') {
    const e = matchParen(part, j);
    ent.dims = splitTop(part.slice(j + 1, e)).map((d) => d.map((x) => x.v).join(''));
    j = e + 1;
  }
  if (part[j]?.v === '*') { ent.charLen = part[j + 1]?.v; j += 2; }
  if (part[j]?.v === '=' || part[j]?.v === '=>') ent.init = textOf(part.slice(j + 1));
  return ent;
}

const UNIT_END = /^END\s*(PROGRAM|SUBROUTINE|FUNCTION|MODULE|BLOCKDATA|BLOCK\s+DATA)?\b/;

export function parseFortran(text, { file = '<memory>' } = {}) {
  const form = detectForm(text, file);
  const lstmts = logicalStatements(text, form);
  const units = [];
  const diagnostics = [];
  const stack = [];
  let inInterface = 0;
  let inTypeDef = false;
  const top = () => stack[stack.length - 1];
  const newUnit = (kind, nameTok, st, extra = {}) => ({
    kind, name: nameTok ? nameTok.u : kind === 'program' ? 'MAIN' : 'BLOCKDATA', file, line: st.line, col: nameTok?.col || 1, nameLen: nameTok?.len || 0,
    endLine: st.line, args: [], symbols: new Map(), statements: [], calls: [], uses: [], commons: [], labels: new Map(), gotoRefs: [], refs: [],
    implicitNone: false, contains: [], parent: null, result: null, resultType: null, prefix: [], ...extra,
  });

  for (const st of lstmts) {
    const toks = tokenize(st);
    if (!toks.length) continue;
    const u0 = toks[0].t === 'w' ? toks[0].u : '';
    const joined = toks.filter((t) => t.t === 'w').slice(0, 3).map((t) => t.u).join(' ');
    const unit = top();
    if (st.label && unit) unit.labels.set(st.label, { line: st.line, col: st.map[0]?.col || 1 });

    // interface blocks and derived type definitions are skipped
    if (u0 === 'INTERFACE' || (u0 === 'ABSTRACT' && isW(toks[1], 'INTERFACE'))) { inInterface++; continue; }
    if (inInterface) { if (/^END\s*INTERFACE/.test(joined) || u0 === 'ENDINTERFACE') inInterface--; continue; }
    if (u0 === 'TYPE' && toks[1] && toks[1].t !== '(') { inTypeDef = true; if (unit) unit.symbols.set(`%TYPE ${toks[toks.length - 1].u}`, { name: toks[toks.length - 1].u, kind: 'type', line: st.line, col: 1 }); continue; }
    if (inTypeDef) { if (/^END\s*TYPE/.test(joined) || u0 === 'ENDTYPE') inTypeDef = false; continue; }

    // unit headers
    let k = 0;
    const prefix = [];
    let typeSpec = null;
    while (toks[k] && toks[k].t === 'w' && ['RECURSIVE', 'PURE', 'ELEMENTAL', 'IMPURE', 'MODULE'].includes(toks[k].u) && (toks[k].u !== 'MODULE' || ['SUBROUTINE', 'FUNCTION'].includes(toks[k + 1]?.u))) { prefix.push(toks[k].u); k++; }
    const ts = parseTypeSpec(toks, k);
    if (ts && isW(toks[ts.next], 'FUNCTION')) { typeSpec = ts; k = ts.next; }
    while (toks[k] && toks[k].t === 'w' && ['RECURSIVE', 'PURE', 'ELEMENTAL', 'IMPURE'].includes(toks[k].u)) { prefix.push(toks[k].u); k++; }
    const kw = toks[k]?.t === 'w' ? toks[k].u : '';
    if (kw === 'PROGRAM' || (kw === 'MODULE' && !isW(toks[k + 1], 'PROCEDURE') && toks[k + 1]) || kw === 'SUBROUTINE' || kw === 'FUNCTION' || (kw === 'BLOCK' && isW(toks[k + 1], 'DATA')) || kw === 'BLOCKDATA') {
      const kind = kw === 'BLOCKDATA' || kw === 'BLOCK' ? 'blockdata' : kw.toLowerCase();
      const nameTok = kind === 'blockdata' ? toks[k + (kw === 'BLOCK' ? 2 : 1)] : toks[k + 1];
      const u = newUnit(kind, nameTok, st, { prefix });
      if (typeSpec) u.resultType = typeSpec;
      let j = k + 2;
      if ((kind === 'subroutine' || kind === 'function') && toks[j]?.t === '(') {
        const e = matchParen(toks, j);
        u.args = splitTop(toks.slice(j + 1, e)).map((p) => p[0]).filter((t) => t && t.t === 'w').map((t) => ({ name: t.u, line: t.line, col: t.col, len: t.len }));
        j = e + 1;
      }
      if (kind === 'function') {
        if (isW(toks[j], 'RESULT') && toks[j + 1]?.t === '(') u.result = toks[j + 2]?.u;
        else u.result = u.name;
      }
      const parent = top();
      if (parent) { u.parent = parent.name; parent.contains.push(u); u.implicitNone = parent.implicitNone; }
      units.push(u);
      stack.push(u);
      continue;
    }
    if (u0 === 'CONTAINS') { if (unit) unit.containsLine = st.line; continue; }
    // END of unit (not END IF / END DO ...)
    const endM = joined.match(UNIT_END);
    if ((u0 === 'END' && (toks.length === 1 || ['PROGRAM', 'SUBROUTINE', 'FUNCTION', 'MODULE', 'BLOCK'].includes(toks[1]?.u))) || /^END(PROGRAM|SUBROUTINE|FUNCTION|MODULE|BLOCKDATA)$/.test(u0)) {
      if (endM || u0.startsWith('END')) {
        const u = stack.pop();
        if (u) u.endLine = st.endLine;
        else diagnostics.push({ severity: 'error', code: 'UNMATCHED_END', message: 'END without a matching program unit', file, line: st.line, col: 1, endCol: 4 });
        continue;
      }
    }
    if (!unit) {
      // statements outside any unit: implicit main program (F77 allows a missing PROGRAM statement)
      const u = newUnit('program', null, st);
      units.push(u);
      stack.push(u);
    }
    classify(top(), st, toks, diagnostics, file);
  }
  for (const u of stack) diagnostics.push({ severity: 'error', code: 'MISSING_END', message: `${u.kind.toUpperCase()} ${u.name} has no END statement`, file, line: u.line, col: 1, endCol: 2 });
  for (const u of units) finalizeUnit(u);
  return { form, units, diagnostics, file };
}

function declare(unit, ent, attrs, st, how) {
  const prev = unit.symbols.get(ent.name);
  const sym = prev || { name: ent.name, line: ent.line, col: ent.col, len: ent.len, type: null, kind: null, charLen: null, dims: null, intent: null, attrs: new Set(), init: null, declaredBy: [] };
  if (!prev) unit.symbols.set(ent.name, sym);
  if (attrs.type) { sym.type = attrs.type; sym.kind = attrs.kind; sym.charLen = ent.charLen || attrs.len; if (!prev || !prev.type) { sym.line = ent.line; sym.col = ent.col; } }
  if (ent.dims) sym.dims = ent.dims;
  else if (attrs.dims && !sym.dims) sym.dims = attrs.dims;
  if (attrs.intent) sym.intent = attrs.intent;
  for (const a of attrs.flags || []) sym.attrs.add(a);
  if (ent.init) sym.init = ent.init;
  sym.declaredBy.push({ line: st.line, how });
  return sym;
}

function classify(unit, st, toks, diags, file) {
  const u0 = toks[0].t === 'w' ? toks[0].u : '';
  const rec = { line: st.line, endLine: st.endLine, label: st.label, kind: 'other', text: st.text };
  const refsFrom = (list, role, stmtKind) => {
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t.t !== 'w') continue;
      if (list[i + 1]?.v === '=' && list[i - 1]?.t !== 'op' && stmtKind === 'io') continue; // keyword=value in I/O lists
      if (IO_KEYWORDS.has(t.u) && list[i + 1]?.v === '=' && stmtKind === 'io') continue;
      if (list[i - 1]?.v === '%') continue; // component name
      unit.refs.push({ name: t.u, line: t.line, col: t.col, len: t.len, role, call: list[i + 1]?.t === '(' });
    }
  };
  if (u0 === 'IMPLICIT') {
    if (isW(toks[1], 'NONE')) unit.implicitNone = true;
    rec.kind = 'decl';
  } else if (u0 === 'USE') {
    const nm = toks[1]?.v === ',' ? toks[toks.findIndex((t) => t.v === '::') + 1] : toks[1]?.v === '::' ? toks[2] : toks[1];
    if (nm) unit.uses.push({ module: nm.u, line: st.line, col: nm.col, len: nm.len });
    rec.kind = 'decl';
  } else if (TYPE_WORDS.has(u0) || ((u0 === 'TYPE' || u0 === 'CLASS') && toks[1]?.t === '(')) {
    const ts = parseTypeSpec(toks, 0);
    if (ts && !isW(toks[ts.next], 'FUNCTION')) {
      let j = ts.next;
      const attrs = { type: ts.type, kind: ts.kind, len: ts.len, flags: [], intent: null, dims: null };
      while (toks[j]?.v === ',') {
        const a = toks[j + 1];
        if (!a) break;
        j += 2;
        if (a.u === 'INTENT' && toks[j]?.t === '(') { const e = matchParen(toks, j); attrs.intent = toks.slice(j + 1, e).map((x) => x.u).join('').replace('INOUT', 'INOUT'); j = e + 1; }
        else if (a.u === 'DIMENSION' && toks[j]?.t === '(') { const e = matchParen(toks, j); attrs.dims = splitTop(toks.slice(j + 1, e)).map((d) => d.map((x) => x.v).join('')); j = e + 1; }
        else { attrs.flags.push(a.u); if (toks[j]?.t === '(') j = matchParen(toks, j) + 1; }
      }
      if (toks[j]?.v === '::') j++;
      for (const part of splitTop(toks.slice(j))) {
        const ent = parseEntity(part);
        if (ent) declare(unit, ent, attrs, st, 'type');
      }
      rec.kind = 'decl';
    }
  } else if (u0 === 'DIMENSION') {
    let j = 1;
    if (toks[j]?.v === '::') j++;
    for (const part of splitTop(toks.slice(j))) { const ent = parseEntity(part); if (ent) declare(unit, ent, {}, st, 'dimension'); }
    rec.kind = 'decl';
  } else if (['INTENT', 'OPTIONAL', 'ALLOCATABLE', 'SAVE', 'EXTERNAL', 'INTRINSIC', 'TARGET', 'POINTER', 'PUBLIC', 'PRIVATE', 'PROTECTED', 'VALUE', 'VOLATILE'].includes(u0)) {
    let j = 1;
    let intent = null;
    if (u0 === 'INTENT' && toks[1]?.t === '(') { const e = matchParen(toks, 1); intent = toks.slice(2, e).map((x) => x.u).join(''); j = e + 1; }
    if (toks[j]?.v === '::') j++;
    for (const part of splitTop(toks.slice(j))) {
      const ent = parseEntity(part);
      if (!ent) continue;
      if (u0 === 'PUBLIC' || u0 === 'PRIVATE') { unit.visibility = unit.visibility || new Map(); unit.visibility.set(ent.name, u0); continue; }
      declare(unit, ent, { intent, flags: [u0] }, st, u0.toLowerCase());
    }
    if ((u0 === 'PUBLIC' || u0 === 'PRIVATE') && toks.length === 1) unit.defaultVisibility = u0;
    rec.kind = 'decl';
  } else if (u0 === 'PARAMETER' && toks[1]?.t === '(') {
    const e = matchParen(toks, 1);
    for (const part of splitTop(toks.slice(2, e))) {
      const ent = parseEntity(part);
      if (ent) declare(unit, ent, { flags: ['PARAMETER'] }, st, 'parameter');
      refsFrom(part.slice(2), 'read');
    }
    rec.kind = 'decl';
  } else if (u0 === 'COMMON') {
    let j = 1;
    let block = '';
    let members = [];
    const pushBlock = () => { if (members.length) unit.commons.push({ block: block || '//', members, line: st.line }); members = []; };
    while (j < toks.length) {
      if (toks[j].v === '/') {
        pushBlock();
        const close = toks.findIndex((t, x) => x > j && t.v === '/');
        block = toks.slice(j + 1, close).map((t) => t.u).join('');
        j = close + 1;
        continue;
      }
      if (toks[j].v === '//') { pushBlock(); block = ''; j++; continue; }
      if (toks[j].t === 'w') {
        let e = j + 1;
        if (toks[e]?.t === '(') e = matchParen(toks, e) + 1;
        const ent = parseEntity(toks.slice(j, e));
        if (ent) { members.push(ent.name); declare(unit, ent, { flags: ['COMMON'] }, st, 'common'); unit.symbols.get(ent.name).common = block || '//'; }
        j = e;
        continue;
      }
      j++;
    }
    pushBlock();
    rec.kind = 'decl';
  } else if (u0 === 'DATA' || u0 === 'EQUIVALENCE' || u0 === 'NAMELIST') {
    rec.kind = 'decl';
    refsFrom(toks.slice(1), u0 === 'DATA' ? 'init' : 'read');
  } else if (u0 === 'FORMAT' || (toks[0]?.t === 'w' && toks[0].u === 'FORMAT')) {
    rec.kind = 'format';
  } else if (u0 === 'CALL') {
    const nm = toks[1];
    rec.kind = 'call';
    if (nm) {
      const args = toks[2]?.t === '(' ? splitTop(toks.slice(3, matchParen(toks, 2))) : [];
      unit.calls.push({ name: nm.u, line: nm.line, col: nm.col, len: nm.len, args: args.map(textOf), argToks: args });
      for (const a of args) {
        if (a.length === 1 && a[0].t === 'w') unit.refs.push({ name: a[0].u, line: a[0].line, col: a[0].col, len: a[0].len, role: 'arg' });
        else if (a[0]?.t === 'w' && a[1]?.t === '(' && matchParen(a, 1) === a.length - 1) { unit.refs.push({ name: a[0].u, line: a[0].line, col: a[0].col, len: a[0].len, role: 'arg' }); refsFrom(a.slice(1), 'read'); }
        else refsFrom(a, 'read');
      }
    }
  } else if (['GO', 'GOTO'].includes(u0)) {
    rec.kind = 'goto';
    const rest = toks.slice(u0 === 'GO' ? 2 : 1);
    for (const t of rest) if (t.t === 'n' && /^\d+$/.test(t.v) && (rest[0].t !== '(' || rest.indexOf(t) < matchParen(rest, 0))) unit.gotoRefs.push({ label: t.v, line: t.line, col: t.col, len: t.len });
    if (rest[0]?.t === '(') refsFrom(rest.slice(matchParen(rest, 0) + 1), 'read');
  } else if (u0 === 'IF' && toks[1]?.t === '(') {
    const e = matchParen(toks, 1);
    refsFrom(toks.slice(2, e), 'read');
    rec.kind = 'if';
    rec.cond = toks.slice(2, e);
    const after = toks.slice(e + 1);
    if (isW(after[0], 'THEN')) rec.block = true;
    else if (after.length && after.every((t) => t.t === 'n' || t.t === ',')) {
      for (const t of after) if (t.t === 'n') unit.gotoRefs.push({ label: t.v, line: t.line, col: t.col, len: t.len });
      rec.arithmetic = true;
    } else if (after.length) {
      // logical IF: classify the embedded statement
      classify(unit, { ...st, text: '' }, after, diags, file);
      rec.inner = unit.statements.pop();
    }
  } else if ((u0 === 'ELSE' && isW(toks[1], 'IF')) || u0 === 'ELSEIF') {
    const p = toks.findIndex((t) => t.t === '(');
    if (p >= 0) refsFrom(toks.slice(p + 1, matchParen(toks, p)), 'read');
    rec.kind = 'elseif';
  } else if (u0 === 'DO') {
    rec.kind = 'do';
    let j = 1;
    if (toks[j]?.t === 'n') { rec.doLabel = toks[j].v; unit.gotoRefs.push({ label: toks[j].v, line: toks[j].line, col: toks[j].col, len: toks[j].len, doTarget: true }); j++; }
    if (toks[j]?.v === ',') j++;
    if (isW(toks[j], 'WHILE')) refsFrom(toks.slice(j + 1), 'read');
    else if (toks[j]?.t === 'w' && toks[j + 1]?.v === '=') {
      unit.refs.push({ name: toks[j].u, line: toks[j].line, col: toks[j].col, len: toks[j].len, role: 'write' });
      refsFrom(toks.slice(j + 2), 'read');
    }
  } else if (['WRITE', 'READ', 'PRINT', 'OPEN', 'CLOSE', 'INQUIRE', 'REWIND', 'BACKSPACE', 'ENDFILE'].includes(u0)) {
    rec.kind = 'io';
    if (toks[1]?.t === '(') {
      const e = matchParen(toks, 1);
      refsFrom(toks.slice(2, e), 'read', 'io');
      refsFrom(toks.slice(e + 1), u0 === 'READ' ? 'write' : 'read', 'io');
    } else refsFrom(toks.slice(1), u0 === 'READ' ? 'write' : 'read', 'io');
  } else if (['RETURN', 'STOP', 'CONTINUE', 'CYCLE', 'EXIT', 'ELSE', 'ENDIF', 'ENDDO', 'END', 'PAUSE', 'SELECT', 'SELECTCASE', 'CASE', 'ENDSELECT', 'WHERE', 'ELSEWHERE', 'ENDWHERE', 'ALLOCATE', 'DEALLOCATE', 'NULLIFY', 'ERROR'].includes(u0)) {
    rec.kind = u0.toLowerCase();
    if (u0 === 'SELECT' || u0 === 'SELECTCASE' || u0 === 'CASE' || u0 === 'WHERE' || u0 === 'ALLOCATE' || u0 === 'DEALLOCATE') refsFrom(toks.slice(1), u0 === 'ALLOCATE' ? 'write' : 'read');
  } else {
    // assignment: lhs = expr (lhs may have subscripts / substrings / components)
    let depth = 0;
    let eq = -1;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].t === '(') depth++;
      if (toks[i].t === ')') depth--;
      if (depth === 0 && (toks[i].v === '=' || toks[i].v === '=>')) { eq = i; break; }
    }
    if (eq > 0 && toks[0].t === 'w') {
      rec.kind = 'assign';
      rec.target = toks[0].u;
      unit.refs.push({ name: toks[0].u, line: toks[0].line, col: toks[0].col, len: toks[0].len, role: 'write' });
      refsFrom(toks.slice(1, eq).filter((t) => !(t.t === 'w' && toks[toks.indexOf(t) - 1]?.v === '%')), 'read');
      refsFrom(toks.slice(eq + 1), 'read');
    } else {
      rec.kind = 'unknown';
      diags.push({ severity: 'warning', code: 'UNRECOGNIZED', message: `Unrecognized statement '${st.text.slice(0, 30)}'`, file, line: st.line, col: st.map[0]?.col || 1, endCol: (st.map[0]?.col || 1) + 3 });
    }
  }
  unit.statements.push(rec);
}

function finalizeUnit(u) {
  // implicit typing for names used but not declared (when IMPLICIT NONE is absent)
  u.argNames = new Set(u.args.map((a) => a.name));
  for (const a of u.args) if (!u.symbols.has(a.name)) u.symbols.set(a.name, { name: a.name, line: a.line, col: a.col, len: a.len, type: null, dims: null, intent: null, attrs: new Set(), declaredBy: [], implicitDecl: true });
  if (u.kind === 'function' && u.result && !u.symbols.has(u.result)) {
    u.symbols.set(u.result, { name: u.result, line: u.line, col: u.col, len: u.nameLen, type: u.resultType?.type || null, kind: u.resultType?.kind || null, dims: null, intent: null, attrs: new Set(['RESULT']), declaredBy: [], implicitDecl: !u.resultType });
  }
  if (u.kind === 'function' && u.resultType && u.symbols.get(u.result) && !u.symbols.get(u.result).type) u.symbols.get(u.result).type = u.resultType.type;
  for (const s of u.symbols.values()) {
    if (!s.type && !s.kind?.startsWith?.('type')) s.implicitType = /^[I-N]/.test(s.name) ? 'INTEGER' : 'REAL';
  }
}

export function implicitTypeOf(name) { return /^[I-N]/i.test(name) ? 'INTEGER' : 'REAL'; }
