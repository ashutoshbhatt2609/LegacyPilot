// COBOL parser: program structure, DATA DIVISION (with layout), and a
// statement-level AST for the PROCEDURE DIVISION.
import { tokenizeSource, FIGURATIVE, FIXED } from './lexer.js';
import { analyzePic, normalizeUsage } from './pic.js';

export const VERBS = new Set([
  'ACCEPT', 'ADD', 'ALTER', 'CALL', 'CANCEL', 'CLOSE', 'COMPUTE', 'CONTINUE', 'DELETE', 'DISPLAY',
  'DIVIDE', 'ENTRY', 'EVALUATE', 'EXEC', 'EXIT', 'GENERATE', 'GO', 'GOBACK', 'IF', 'INITIALIZE',
  'INITIATE', 'INSPECT', 'INVOKE', 'MERGE', 'MOVE', 'MULTIPLY', 'NEXT', 'OPEN', 'PERFORM', 'READ',
  'RELEASE', 'RETURN', 'REWRITE', 'SEARCH', 'SET', 'SORT', 'START', 'STOP', 'STRING', 'SUBTRACT',
  'TERMINATE', 'UNSTRING', 'WRITE', 'EXHIBIT', 'ALLOCATE', 'FREE', 'XML', 'JSON',
]);

// Reserved words that can never start a data reference.
const RESERVED = new Set([...VERBS,
  'ADVANCING', 'AFTER', 'ALL', 'ALSO', 'AND', 'ARE', 'AT', 'BEFORE', 'BY', 'CHARACTERS', 'CONTENT',
  'CONVERTING', 'CORR', 'CORRESPONDING', 'COUNT', 'DELIMITED', 'DELIMITER', 'DEPENDING', 'ELSE',
  'END', 'EQUAL', 'ERROR', 'EXCEPTION', 'FALSE', 'FIRST', 'FOR', 'FROM', 'GIVING', 'GREATER', 'IN',
  'INITIAL', 'INTO', 'INVALID', 'IS', 'KEY', 'LEADING', 'LESS', 'LINE', 'LINES', 'NO', 'NOT', 'OF',
  'ON', 'OR', 'OTHER', 'OVERFLOW', 'PAGE', 'POINTER', 'RECORD', 'REFERENCE', 'REMAINDER', 'REPLACING',
  'RETURNING', 'ROUNDED', 'SIZE', 'TALLYING', 'TEST', 'THAN', 'THEN', 'THROUGH', 'THRU', 'TIMES', 'TO',
  'TRUE', 'UNTIL', 'UP', 'DOWN', 'UPON', 'USING', 'VALUE', 'VARYING', 'WHEN', 'WITH', 'ANY', 'RUN',
  'SENTENCE', 'PROGRAM', 'PARAGRAPH', 'SECTION', 'INPUT', 'OUTPUT', 'I-O', 'EXTEND', 'NUMERIC',
  'ALPHABETIC', 'ALPHABETIC-LOWER', 'ALPHABETIC-UPPER', 'POSITIVE', 'NEGATIVE', 'DIVISION', 'EOP',
  'END-OF-PAGE', 'LOCK', 'PREVIOUS', 'CYCLE', 'STANDARD', 'CONSOLE', 'SYSIN', 'SYSOUT', 'DATE', 'DAY',
  'TIME', 'DAY-OF-WEEK', 'YYYYMMDD', 'YYYYDDD', 'ENVIRONMENT', 'TALLY',
]);
const SPECIAL_REGISTERS = new Set(['RETURN-CODE', 'TALLY', 'SORT-RETURN', 'WHEN-COMPILED', 'LENGTH', 'ADDRESS']);
export { SPECIAL_REGISTERS };

function isEndWord(u) { return u === 'END' || u.startsWith('END-'); }

class Cursor {
  constructor(tokens, diags) {
    this.t = tokens;
    this.i = 0;
    this.diags = diags;
  }
  peek(k = 0) { return this.t[this.i + k]; }
  eof() { return this.i >= this.t.length; }
  next() { return this.t[this.i++]; }
  isW(u, k = 0) { const x = this.t[this.i + k]; return !!x && x.t === 'w' && x.u === u; }
  isWAny(set, k = 0) { const x = this.t[this.i + k]; return !!x && x.t === 'w' && set.includes(x.u); }
  isT(type, k = 0) { const x = this.t[this.i + k]; return !!x && x.t === type; }
  isOp(v, k = 0) { const x = this.t[this.i + k]; return !!x && x.t === 'op' && x.v === v; }
  accept(u) { if (this.isW(u)) { this.i++; return true; } return false; }
  acceptAny(list) { if (this.isWAny(list)) return this.t[this.i++]; return null; }
  last() { return this.t[this.i - 1]; }
  error(msg, tok = this.peek() || this.last(), code = 'SYNTAX') {
    if (!tok) return;
    this.diags.push({ severity: 'error', code, message: msg, file: tok.file, line: tok.line, col: tok.col, endCol: tok.col + (tok.len || 1) });
  }
  warn(msg, tok, code = 'WARN') {
    if (!tok) return;
    this.diags.push({ severity: 'warning', code, message: msg, file: tok.file, line: tok.line, col: tok.col, endCol: tok.col + (tok.len || 1) });
  }
  skipToPeriod() { while (!this.eof() && !this.isT('.')) this.i++; if (this.isT('.')) this.i++; }
}

// ----------------------------------------------------------------------------
// Entry point
// ----------------------------------------------------------------------------

/**
 * Parse a COBOL source file.
 * @returns {{ programs, copybooks, format, diagnostics, tokens }}
 */
export function parseCobol(text, { file = '<memory>', resolveCopybook } = {}) {
  const lex = tokenizeSource(text, { file, resolveCopybook });
  const diags = [...lex.diagnostics];
  const p = new Cursor(lex.tokens, diags);
  const programs = [];
  while (!p.eof()) {
    const prog = parseProgramUnit(p, file, lex.format);
    if (prog) programs.push(prog);
    else break;
  }
  if (programs.length === 0 && lex.tokens.length > 0) {
    // Copybook or fragment: parse data entries if it looks like data.
    p.i = 0;
    const fragment = parseFragment(p, file, lex.format);
    return { programs: [], fragment, copybooks: lex.copybooks, format: lex.format, diagnostics: diags, tokens: lex.tokens };
  }
  return { programs, copybooks: lex.copybooks, format: lex.format, diagnostics: diags, tokens: lex.tokens };
}

function isDivision(p, name) {
  return (p.isW(name) || (name === 'IDENTIFICATION' && p.isW('ID'))) && p.isW('DIVISION', 1);
}

function parseProgramUnit(p, file, format) {
  // Find IDENTIFICATION DIVISION (or tolerate a missing header if PROGRAM-ID is present)
  const start = p.i;
  while (!p.eof() && !isDivision(p, 'IDENTIFICATION') && !p.isW('PROGRAM-ID')) p.i++;
  if (p.eof()) { p.i = start; return null; }
  const prog = {
    kind: 'program', programId: null, file, format, line: p.peek().line,
    divisions: {}, selects: [], fds: [], items: [], records: [], copybooks: [],
    procedure: null, paragraphs: [], sections: [], using: [], returning: null,
    calls: [], performs: [], gotos: [], diagnostics: p.diags,
  };
  if (isDivision(p, 'IDENTIFICATION')) {
    prog.divisions.identification = { line: p.peek().line };
    p.i += 2;
    if (p.isT('.')) p.i++;
  }
  if (p.accept('PROGRAM-ID')) {
    if (p.isT('.')) p.i++;
    const nameTok = p.next();
    if (nameTok && (nameTok.t === 'w' || nameTok.t === 's')) {
      prog.programId = nameTok.v.toUpperCase();
      prog.programIdToken = { line: nameTok.line, col: nameTok.col, len: nameTok.len, file: nameTok.file };
    } else p.error('PROGRAM-ID name expected', nameTok);
    p.skipToPeriod();
  } else {
    p.error('PROGRAM-ID paragraph is missing', p.peek(), 'NO_PROGRAM_ID');
  }
  // Skip remaining identification paragraphs (AUTHOR, DATE-WRITTEN, ...)
  while (!p.eof() && !isDivision(p, 'ENVIRONMENT') && !isDivision(p, 'DATA') && !isDivision(p, 'PROCEDURE')
    && !isDivision(p, 'IDENTIFICATION')) p.i++;

  if (isDivision(p, 'ENVIRONMENT')) {
    prog.divisions.environment = { line: p.peek().line };
    p.i += 2;
    if (p.isT('.')) p.i++;
    parseEnvironment(p, prog);
  }
  if (isDivision(p, 'DATA')) {
    prog.divisions.data = { line: p.peek().line };
    p.i += 2;
    if (p.isT('.')) p.i++;
    parseDataDivision(p, prog);
  }
  finalizeData(prog);
  if (isDivision(p, 'PROCEDURE')) {
    prog.divisions.procedure = { line: p.peek().line };
    p.i += 2;
    if (p.accept('USING')) {
      while (!p.eof() && !p.isT('.') && !p.isW('RETURNING')) {
        if (p.isWAny(['BY', 'REFERENCE', 'VALUE', 'CONTENT'])) { p.i++; continue; }
        const t = p.next();
        if (t.t === 'w') prog.using.push({ name: t.u, line: t.line, col: t.col, file: t.file });
      }
    }
    if (p.accept('RETURNING')) { const t = p.next(); if (t) prog.returning = t.u; }
    if (p.isT('.')) p.i++;
    else p.error("Period expected after PROCEDURE DIVISION header");
    parseProcedure(p, prog);
  } else if (!prog.divisions.procedure) {
    p.diags.push({ severity: 'warning', code: 'NO_PROCEDURE', message: 'PROCEDURE DIVISION is missing', file, line: prog.line, col: 1, endCol: 2 });
  }
  if (p.isW('END') && p.isW('PROGRAM', 1)) { p.i += 2; p.skipToPeriod(); }
  return prog;
}

function parseFragment(p, file, format) {
  // Used for copybooks opened directly: parse data entries and/or procedure statements.
  const prog = { kind: 'fragment', file, format, items: [], records: [], selects: [], fds: [], diagnostics: p.diags, paragraphs: [], sections: [], calls: [], performs: [], gotos: [], using: [] };
  const looksLikeData = p.isT('n') && /^(0?[1-9]|[1-4][0-9]|66|77|88)$/.test(p.peek().v);
  if (looksLikeData) {
    let section = 'WORKING-STORAGE';
    while (!p.eof()) {
      if (p.isT('n')) parseDataEntry(p, prog, section);
      else if (p.isWAny(['FD', 'SD'])) parseFd(p, prog);
      else { p.i++; }
    }
    finalizeData(prog);
  } else {
    finalizeData(prog);
    parseProcedure(p, prog);
  }
  return prog;
}

// ----------------------------------------------------------------------------
// ENVIRONMENT DIVISION
// ----------------------------------------------------------------------------
function parseEnvironment(p, prog) {
  while (!p.eof() && !isDivision(p, 'DATA') && !isDivision(p, 'PROCEDURE') && !isDivision(p, 'IDENTIFICATION')) {
    if (p.isW('SELECT')) {
      const selTok = p.next();
      p.accept('OPTIONAL');
      const nameTok = p.next();
      const sel = { name: nameTok?.u, line: selTok.line, col: nameTok?.col, file: selTok.file, assign: null, organization: 'SEQUENTIAL', access: 'SEQUENTIAL', status: null, recordKey: null };
      while (!p.eof() && !p.isT('.')) {
        if (p.accept('ASSIGN')) {
          p.accept('TO');
          p.acceptAny(['EXTERNAL', 'DYNAMIC']);
          const a = p.next();
          if (a) sel.assign = a.t === 's' ? a.v : a.v.toUpperCase();
        } else if (p.accept('ORGANIZATION')) {
          p.accept('IS');
          if (p.accept('LINE')) { p.accept('SEQUENTIAL'); sel.organization = 'LINE SEQUENTIAL'; }
          else { const o = p.next(); if (o) sel.organization = o.u; }
        } else if (p.isW('LINE') && p.isW('SEQUENTIAL', 1)) {
          p.i += 2; sel.organization = 'LINE SEQUENTIAL';
        } else if (p.accept('ACCESS')) {
          p.accept('MODE'); p.accept('IS');
          const a = p.next(); if (a) sel.access = a.u;
        } else if (p.isW('RECORD') && p.isW('KEY', 1)) {
          p.i += 2; p.accept('IS'); const k = p.next(); if (k) sel.recordKey = k.u;
        } else if ((p.isW('FILE') && p.isW('STATUS', 1)) || p.isW('STATUS')) {
          if (p.isW('FILE')) p.i++;
          p.i++; p.accept('IS');
          const s = p.next(); if (s) sel.status = s.u;
        } else p.i++;
      }
      if (p.isT('.')) p.i++;
      prog.selects.push(sel);
    } else p.i++;
  }
}

// ----------------------------------------------------------------------------
// DATA DIVISION
// ----------------------------------------------------------------------------
const SECTION_NAMES = ['FILE', 'WORKING-STORAGE', 'LOCAL-STORAGE', 'LINKAGE', 'REPORT', 'SCREEN', 'COMMUNICATION'];

function parseDataDivision(p, prog) {
  let section = 'WORKING-STORAGE';
  while (!p.eof() && !isDivision(p, 'PROCEDURE') && !isDivision(p, 'IDENTIFICATION')) {
    if (p.isWAny(SECTION_NAMES) && p.isW('SECTION', 1)) {
      section = p.peek().u;
      p.i += 2;
      if (p.isT('.')) p.i++;
      continue;
    }
    if (section === 'REPORT' || section === 'SCREEN' || section === 'COMMUNICATION') { p.i++; continue; }
    if (p.isWAny(['FD', 'SD', 'RD'])) { parseFd(p, prog); section = 'FILE'; continue; }
    if (p.isT('n')) { parseDataEntry(p, prog, section); continue; }
    if (p.isW('END') && p.isW('PROGRAM', 1)) return;
    p.error(`Unexpected '${p.peek().v}' in DATA DIVISION`);
    p.skipToPeriod();
  }
}

function parseFd(p, prog) {
  const kw = p.next();
  const nameTok = p.next();
  prog.fds.push({ name: nameTok?.u, line: kw.line, file: kw.file, kind: kw.u });
  prog.currentFd = nameTok?.u;
  p.skipToPeriod();
}

function parseLiteralValue(p) {
  const t = p.peek();
  if (!t) return null;
  if (t.t === 'n') { p.i++; return { k: 'num', v: t.v }; }
  if (t.t === 's') { p.i++; return { k: 'str', v: t.v, hex: t.hex }; }
  if (t.t === 'w' && t.u === 'ALL') {
    p.i++;
    const l = parseLiteralValue(p);
    return { k: 'all', v: l };
  }
  if (t.t === 'w' && FIGURATIVE.has(t.u)) { p.i++; return { k: 'fig', v: figName(t.u) }; }
  if (t.t === 'op' && (t.v === '-' || t.v === '+') && p.peek(1)?.t === 'n') {
    p.i += 2;
    return { k: 'num', v: (t.v === '-' ? '-' : '') + p.last().v };
  }
  return null;
}

export function figName(u) {
  if (u.startsWith('ZERO')) return 'ZERO';
  if (u.startsWith('SPACE')) return 'SPACE';
  if (u.startsWith('HIGH-VALUE')) return 'HIGH-VALUE';
  if (u.startsWith('LOW-VALUE')) return 'LOW-VALUE';
  if (u.startsWith('QUOTE')) return 'QUOTE';
  if (u.startsWith('NULL')) return 'LOW-VALUE';
  return u;
}

function parseDataEntry(p, prog, section) {
  const lvlTok = p.next();
  const level = parseInt(lvlTok.v, 10);
  const item = {
    level, name: 'FILLER', filler: true, line: lvlTok.line, col: lvlTok.col, file: lvlTok.file,
    section, pic: null, usageRaw: null, usage: null, occurs: null, redefines: null, value: null,
    values: null, sign: null, justified: false, blankWhenZero: false, indexedBy: [], children: [], parent: null,
    fd: section === 'FILE' ? prog.currentFd : null, external: false, global: false,
  };
  if (!(level >= 1 && level <= 49) && level !== 66 && level !== 77 && level !== 88) {
    p.error(`Invalid level number ${lvlTok.v}`, lvlTok, 'BAD_LEVEL');
  }
  const nt = p.peek();
  if (nt && nt.t === 'w' && !['PIC', 'PICTURE', 'REDEFINES', 'OCCURS', 'VALUE', 'VALUES', 'USAGE', 'COMP', 'COMP-3', 'BINARY', 'PACKED-DECIMAL', 'COMPUTATIONAL', 'COMPUTATIONAL-3', 'DISPLAY', 'SIGN', 'JUSTIFIED', 'JUST', 'BLANK', 'SYNC', 'SYNCHRONIZED', 'EXTERNAL', 'GLOBAL'].includes(nt.u)) {
    p.i++;
    if (nt.u !== 'FILLER') { item.name = nt.u; item.filler = false; item.nameCol = nt.col; item.nameLen = nt.len; }
    item.nameLine = nt.line;
  }
  while (!p.eof() && !p.isT('.')) {
    const t = p.peek();
    if (t.t === 'n' && (p.peek(1)?.t === 'w' || p.peek(1)?.t === 'n') && /^\d+$/.test(t.v) && !p.isT('.', 1)) {
      // a level number without a preceding period: missing terminator
      if (item.level !== 88) { p.error('Period expected before next data entry', t, 'MISSING_PERIOD'); return finishEntry(prog, item); }
    }
    if (p.isWAny(['PIC', 'PICTURE'])) {
      p.i++; p.accept('IS');
      const pt = p.next();
      if (pt && pt.t === 'pic') item.pic = pt.v.toUpperCase();
      else p.error('PICTURE string expected', pt);
    } else if (p.accept('REDEFINES')) {
      const r = p.next(); if (r) item.redefines = r.u;
    } else if (p.accept('USAGE')) {
      p.accept('IS');
      const u = p.next(); if (u) { item.usageRaw = u.u; item.usage = normalizeUsage(u.u); }
    } else if (p.isWAny(['COMP', 'COMP-1', 'COMP-2', 'COMP-3', 'COMP-4', 'COMP-5', 'COMPUTATIONAL', 'COMPUTATIONAL-1', 'COMPUTATIONAL-2', 'COMPUTATIONAL-3', 'COMPUTATIONAL-4', 'COMPUTATIONAL-5', 'BINARY', 'PACKED-DECIMAL', 'DISPLAY', 'INDEX', 'POINTER', 'BINARY-LONG', 'BINARY-SHORT', 'BINARY-DOUBLE', 'FLOAT-LONG', 'FLOAT-SHORT', 'NATIONAL'])) {
      const u = p.next(); item.usageRaw = u.u; item.usage = normalizeUsage(u.u);
    } else if (p.accept('OCCURS')) {
      const a = p.next();
      let min = parseInt(a?.v, 10) || 1;
      let max = min;
      if (p.accept('TO')) { const b = p.next(); max = parseInt(b?.v, 10) || min; }
      p.accept('TIMES');
      item.occurs = { min, max, dependingOn: null };
      if (p.accept('DEPENDING')) { p.accept('ON'); const d = p.next(); if (d) item.occurs.dependingOn = d.u; }
      while (p.isWAny(['ASCENDING', 'DESCENDING'])) {
        p.i++; p.accept('KEY'); p.accept('IS');
        while (p.isT('w') && !p.isWAny(['INDEXED', 'ASCENDING', 'DESCENDING', 'PIC', 'PICTURE', 'VALUE', 'USAGE'])) p.i++;
      }
      if (p.accept('INDEXED')) {
        p.accept('BY');
        while (p.isT('w') && !p.isWAny(['PIC', 'PICTURE', 'VALUE', 'USAGE', 'ASCENDING', 'DESCENDING', 'COMP', 'COMP-3', 'BINARY'])) {
          const ix = p.next(); item.indexedBy.push(ix.u);
        }
      }
    } else if (p.isWAny(['VALUE', 'VALUES'])) {
      p.i++; p.acceptAny(['IS', 'ARE']);
      if (item.level === 88) {
        item.values = [];
        while (!p.eof() && !p.isT('.')) {
          const v = parseLiteralValue(p);
          if (!v) { p.error('Literal expected in VALUE clause'); break; }
          let thru = null;
          if (p.acceptAny(['THRU', 'THROUGH'])) thru = parseLiteralValue(p);
          item.values.push({ v, thru });
        }
      } else {
        const v = parseLiteralValue(p);
        if (!v) p.error('Literal expected in VALUE clause');
        item.value = v;
      }
    } else if (p.accept('SIGN')) {
      p.accept('IS');
      const pos = p.acceptAny(['LEADING', 'TRAILING']);
      let separate = false;
      if (p.accept('SEPARATE')) { separate = true; p.accept('CHARACTER'); }
      item.sign = { leading: pos?.u === 'LEADING', separate };
    } else if (p.isWAny(['LEADING', 'TRAILING'])) {
      const pos = p.next();
      let separate = false;
      if (p.accept('SEPARATE')) { separate = true; p.accept('CHARACTER'); }
      item.sign = { leading: pos.u === 'LEADING', separate };
    } else if (p.acceptAny(['JUSTIFIED', 'JUST'])) {
      p.accept('RIGHT'); item.justified = true;
    } else if (p.accept('BLANK')) {
      p.accept('WHEN'); p.acceptAny(['ZERO', 'ZEROS', 'ZEROES']); item.blankWhenZero = true;
    } else if (p.acceptAny(['SYNC', 'SYNCHRONIZED'])) {
      p.acceptAny(['LEFT', 'RIGHT']);
    } else if (p.accept('EXTERNAL')) { item.external = true; }
    else if (p.accept('GLOBAL')) { item.global = true; }
    else if (p.accept('RENAMES')) {
      const a = p.next(); item.renames = { from: a?.u, thru: null };
      if (p.acceptAny(['THRU', 'THROUGH'])) item.renames.thru = p.next()?.u;
    } else {
      p.error(`Unexpected '${t.v}' in data description`, t);
      p.i++;
    }
  }
  if (p.isT('.')) p.i++;
  else p.error('Period expected at end of data description', p.last(), 'MISSING_PERIOD');
  return finishEntry(prog, item);
}

function finishEntry(prog, item) {
  prog.items.push(item);
  return item;
}

/** Build the item tree, analyze pictures and compute storage layout. */
export function finalizeData(prog) {
  const stack = [];
  const records = [];
  for (const item of prog.items) {
    if (item.level === 88) {
      const parent = stack[stack.length - 1];
      if (parent) { item.parent = parent; parent.children.push(item); }
      continue;
    }
    if (item.level === 66) {
      item.parent = null;
      records.push(item);
      continue;
    }
    if (item.level === 1 || item.level === 77) {
      stack.length = 0;
      stack.push(item);
      records.push(item);
      continue;
    }
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) { item.parent = parent; parent.children.push(item); }
    else records.push(item);
    stack.push(item);
  }
  prog.records = records;
  const byName = new Map();
  for (const it of prog.items) {
    if (it.filler) continue;
    if (!byName.has(it.name)) byName.set(it.name, []);
    byName.get(it.name).push(it);
  }
  prog.byName = byName;

  const inheritUsage = (item, usage) => {
    if (!item.usage && usage) item.usage = usage;
    for (const c of item.children) if (c.level !== 88) inheritUsage(c, item.usage);
  };
  for (const r of records) inheritUsage(r, null);

  const sizeOf = (item) => {
    if (item.level === 88) return 0;
    const kids = item.children.filter((c) => c.level !== 88);
    if (kids.length === 0) {
      const info = analyzePic(item.pic, item.usage || 'display', item.sign);
      Object.assign(item, {
        category: item.pic || ['float4', 'float8', 'index', 'pointer', 'binary', 'packed'].includes(item.usage) ? info.category : 'alphanumeric',
        digits: info.digits, scale: info.scale, signed: info.signed, size: info.size, displayLength: info.displayLength, expanded: info.expanded,
      });
      if (!item.pic && !['float4', 'float8', 'index', 'pointer'].includes(item.usage)) item.size = item.size || 0;
      item.elementary = true;
      return item.size;
    }
    item.elementary = false;
    item.category = 'group';
    let pos = 0;
    let extent = 0;
    for (const c of kids) {
      const s = sizeOf(c) * (c.occurs ? c.occurs.max : 1);
      if (c.redefines) {
        const target = kids.find((k) => k.name === c.redefines);
        c.localOffset = target ? target.localOffset : pos;
        extent = Math.max(extent, c.localOffset + s);
      } else {
        c.localOffset = pos;
        pos += s;
      }
      extent = Math.max(extent, pos);
    }
    item.size = extent;
    item.displayLength = extent;
    return extent;
  };
  const place = (item, base, dims) => {
    item.offset = base;
    item.dims = item.occurs ? [...dims, { count: item.occurs.max, stride: item.size, dependingOn: item.occurs.dependingOn }] : dims;
    for (const c of item.children) {
      if (c.level === 88) { c.offset = item.offset; c.dims = item.dims; continue; }
      place(c, base + (c.localOffset || 0), item.dims);
    }
  };
  for (const r of records) {
    if (r.level === 66) continue;
    sizeOf(r);
    place(r, 0, []);
    r.record = r;
    const mark = (it) => { it.record = r; for (const c of it.children) mark(c); };
    mark(r);
  }
  // 01-level REDEFINES share storage with the redefined record.
  for (const r of records) {
    if (r.redefines && (r.level === 1)) {
      const target = records.find((x) => x.name === r.redefines && x.level === 1);
      if (target) r.storageOf = target.storageOf || target;
    }
  }
  // 66 RENAMES
  for (const r of records) {
    if (r.level !== 66 || !r.renames) continue;
    const a = (byName.get(r.renames.from) || [])[0];
    const b = r.renames.thru ? (byName.get(r.renames.thru) || [])[0] : a;
    if (a && b) {
      r.record = a.record; r.offset = a.offset; r.size = (b.offset + b.size) - a.offset;
      r.category = 'alphanumeric'; r.elementary = true; r.dims = []; r.aliasOf = a.record;
    }
  }
  delete prog.currentFd;
}

// ----------------------------------------------------------------------------
// PROCEDURE DIVISION
// ----------------------------------------------------------------------------
function isBoundary(t) {
  if (!t) return true;
  if (t.t === '.') return true;
  if (t.a) return true; // fixed format: Area A starts a header, never an operand
  if (t.t !== 'w') return false;
  const u = t.u;
  return VERBS.has(u) || u === 'ELSE' || u === 'WHEN' || isEndWord(u) || u === 'AT' || u === 'NOT'
    || u === 'ON' || u === 'INVALID' || u === 'SIZE' || u === 'OVERFLOW' || u === 'EXCEPTION'
    || u === 'EOP' || u === 'END-OF-PAGE';
}

function isParagraphHeader(p) {
  const t = p.peek();
  if (!t) return false;
  if (!(t.t === 'w' || (t.t === 'n' && /^\d+$/.test(t.v)))) return false;
  if (t.t === 'w' && (VERBS.has(t.u) || RESERVED.has(t.u) || isEndWord(t.u))) return false;
  return p.isT('.', 1);
}

function isSectionHeader(p) {
  const t = p.peek();
  if (!t || !(t.t === 'w' || t.t === 'n')) return false;
  if (t.t === 'w' && VERBS.has(t.u)) return false;
  if (!p.isW('SECTION', 1)) return false;
  return p.isT('.', 2) || (p.isT('n', 2) && p.isT('.', 3));
}

function parseProcedure(p, prog) {
  let section = null;
  let para = null;
  const startPara = (name, tok, implicit = false) => {
    if (para) para.endLine = p.last()?.line || para.line;
    para = { name, section: section ? section.name : null, line: tok.line, col: tok.col, file: tok.file, sentences: [], implicit };
    prog.paragraphs.push(para);
    if (section) section.paragraphs.push(name);
  };
  while (!p.eof()) {
    if (isDivision(p, 'IDENTIFICATION') || (p.isW('END') && p.isW('PROGRAM', 1))) break;
    if (p.isW('DECLARATIVES')) {
      while (!p.eof() && !(p.isW('END') && p.isW('DECLARATIVES', 1))) p.i++;
      p.i += 2; if (p.isT('.')) p.i++;
      continue;
    }
    if (isSectionHeader(p)) {
      const t = p.next();
      if (para) para.endLine = p.last()?.line;
      para = null;
      section = { name: t.u, line: t.line, col: t.col, file: t.file, paragraphs: [] };
      prog.sections.push(section);
      p.i++; // SECTION
      if (p.isT('n')) p.i++;
      if (p.isT('.')) p.i++;
      // implicit paragraph to hold statements directly under the section header
      startPara(`${t.u}`, t, true);
      para.sectionHeader = true;
      continue;
    }
    if (isParagraphHeader(p)) {
      const t = p.next();
      p.i++; // period
      startPara(t.u, t);
      if (prog.format === FIXED && t.col > 11 && t.file === prog.file) {
        p.warn(`Paragraph name ${t.u} should start in Area A (columns 8-11)`, t, 'AREA_A');
      }
      continue;
    }
    if (!para) startPara('(ENTRY)', p.peek(), true);
    const sentenceStart = p.i;
    const stmts = parseStatementList(p, prog);
    if (p.isT('.')) {
      p.i++;
    } else if (!p.eof()) {
      const t = p.peek();
      if (t.t === 'w' && (isEndWord(t.u) || t.u === 'ELSE' || t.u === 'WHEN')) {
        p.error(`'${t.v}' has no matching statement`, t, 'UNMATCHED_SCOPE');
      } else if (t.t === 'w' && !VERBS.has(t.u)) {
        p.error(`Unexpected '${t.v}': statement or paragraph expected`, t, 'UNEXPECTED');
      } else {
        p.error(`Unexpected '${t.v}'`, t, 'UNEXPECTED');
      }
      p.i++;
    }
    if (stmts.length) para.sentences.push(stmts);
    if (p.i === sentenceStart) p.i++; // guarantee progress
  }
  if (para) para.endLine = p.last()?.line || para.line;
  // A section's implicit paragraph is dropped when it has no statements.
  prog.paragraphs = prog.paragraphs.filter((x) => !(x.implicit && x.sectionHeader && x.sentences.length === 0));
  // Compute performs / calls / gotos
  for (const pg of prog.paragraphs) {
    walkStatements(pg.sentences.flat(), (s) => {
      if (s.type === 'PERFORM' && s.target) prog.performs.push({ from: pg.name, to: s.target, thru: s.thru, line: s.line, file: s.file });
      if (s.type === 'GO') for (const t of s.targets) prog.gotos.push({ from: pg.name, to: t, line: s.line, file: s.file });
      if (s.type === 'CALL') prog.calls.push({ from: pg.name, target: s.program?.k === 'str' ? s.program.v.toUpperCase() : null, dynamic: s.program?.k !== 'str', line: s.line, file: s.file, using: s.using });
    });
  }
}

function parseStatementList(p, prog) {
  const out = [];
  while (!p.eof()) {
    const t = p.peek();
    if (t.t === '.') break;
    if (t.t === 'w' && (t.u === 'ELSE' || t.u === 'WHEN' || isEndWord(t.u))) break;
    if (t.t === 'w' && (t.u === 'AT' || t.u === 'NOT' || t.u === 'INVALID' || t.u === 'EOP' || t.u === 'END-OF-PAGE')) break;
    if (t.t === 'w' && t.u === 'ON' && p.isWAny(['SIZE', 'EXCEPTION', 'OVERFLOW'], 1)) break;
    if (t.t === 'w' && (t.u === 'SIZE' || t.u === 'EXCEPTION' || t.u === 'OVERFLOW')) break;
    if (isParagraphHeader(p) || isSectionHeader(p) || (t.a && t.t === 'w' && !VERBS.has(t.u))) {
      p.error('Period expected before paragraph header', p.last(), 'MISSING_PERIOD');
      break;
    }
    if (t.t === 'w' && VERBS.has(t.u)) {
      const before = p.i;
      const s = parseStatement(p, prog);
      if (s) out.push(s);
      if (p.i === before) p.i++;
      continue;
    }
    p.error(`Unexpected '${t.v}': a statement verb was expected`, t, 'UNEXPECTED');
    p.i++;
    // skip to the next boundary
    while (!p.eof() && !isBoundary(p.peek())) p.i++;
  }
  return out;
}

function stmtBase(tok, type) {
  return { type, line: tok.line, col: tok.col, file: tok.file, endLine: tok.line };
}

function parseStatement(p, prog) {
  const t = p.peek();
  const fn = STATEMENTS[t.u];
  let s;
  if (fn) s = fn(p, prog);
  else {
    p.next();
    s = stmtBase(t, 'UNSUPPORTED');
    s.verb = t.u;
    while (!p.eof() && !isBoundary(p.peek())) p.i++;
    if (p.isW(`END-${t.u}`)) p.i++;
  }
  if (s && p.last()) s.endLine = p.last().line;
  return s;
}

// ---------------- operands & expressions ----------------
function isRefStart(p, k = 0) {
  const t = p.peek(k);
  if (!t) return false;
  if (t.t !== 'w') return false;
  if (t.a) return false;
  if (isEndWord(t.u)) return false;
  if (FIGURATIVE.has(t.u)) return false;
  if (t.u === 'FUNCTION') return false;
  if (SPECIAL_REGISTERS.has(t.u) && t.u !== 'LENGTH' && t.u !== 'ADDRESS') return true;
  if (RESERVED.has(t.u)) return false;
  return true;
}

function isOperandStart(p) {
  const t = p.peek();
  if (!t) return false;
  if (t.t === 'n' || t.t === 's') return true;
  if (t.t === 'w' && (FIGURATIVE.has(t.u) || t.u === 'ALL' || t.u === 'FUNCTION' || (t.u === 'LENGTH' && p.isW('OF', 1)) || (t.u === 'ADDRESS' && p.isW('OF', 1)))) return true;
  return isRefStart(p);
}

function parseRef(p) {
  const t = p.next();
  const ref = { k: 'ref', name: t.u, quals: [], subs: null, refmod: null, line: t.line, col: t.col, len: t.len, file: t.file };
  while (p.isWAny(['OF', 'IN']) && p.peek(1)?.t === 'w') {
    p.i++;
    const q = p.next();
    ref.quals.push(q.u);
  }
  if (p.isT('(')) {
    // subscripts or reference modification
    const save = p.i;
    p.i++;
    const first = parseExpr(p);
    if (p.isT(':')) {
      p.i++;
      const len = p.isT(')') ? null : parseExpr(p);
      if (p.isT(')')) p.i++;
      ref.refmod = { start: first, len };
    } else {
      const subs = [first];
      while (!p.eof() && !p.isT(')') && !p.isT('.')) {
        if (p.isW('ALL')) { p.i++; subs.push({ k: 'all-sub' }); continue; }
        const e = parseExpr(p);
        if (!e) break;
        subs.push(e);
      }
      if (p.isT(')')) p.i++;
      else { p.i = save; return ref; }
      ref.subs = subs;
      if (p.isT('(') && p.peek(2)?.t === ':' || (p.isT('(') && lookaheadRefmod(p))) {
        p.i++;
        const st = parseExpr(p);
        if (p.isT(':')) p.i++;
        const len = p.isT(')') ? null : parseExpr(p);
        if (p.isT(')')) p.i++;
        ref.refmod = { start: st, len };
      }
    }
  }
  return ref;
}

function lookaheadRefmod(p) {
  // after subscripts: "(" expr ":" ...
  let depth = 0;
  for (let k = 0; k < 12; k++) {
    const t = p.peek(k);
    if (!t) return false;
    if (t.t === '(') depth++;
    else if (t.t === ')') { depth--; if (depth === 0) return false; }
    else if (t.t === ':' && depth === 1) return true;
  }
  return false;
}

function parseOperand(p) {
  const t = p.peek();
  if (!t) return null;
  if (t.t === 'n') { p.i++; return { k: 'num', v: t.v, line: t.line, col: t.col }; }
  if (t.t === 's') { p.i++; return { k: 'str', v: t.v, line: t.line, col: t.col }; }
  if (t.t === 'w') {
    if (FIGURATIVE.has(t.u)) { p.i++; return { k: 'fig', v: figName(t.u) }; }
    if (t.u === 'ALL' && (p.peek(1)?.t === 's' || FIGURATIVE.has(p.peek(1)?.u))) {
      p.i++;
      const l = parseOperand(p);
      return { k: 'all', v: l };
    }
    if (t.u === 'FUNCTION') {
      p.i++;
      const nameTok = p.next();
      const fn = { k: 'func', name: nameTok?.u, args: [], line: t.line, col: t.col };
      if (p.isT('(')) {
        p.i++;
        while (!p.eof() && !p.isT(')') && !p.isT('.')) {
          const e = parseExpr(p);
          if (!e) { p.i++; continue; }
          fn.args.push(e);
        }
        if (p.isT(')')) p.i++;
      }
      if (p.isT('(') && lookaheadRefmod(p)) {
        p.i++;
        const st = parseExpr(p); if (p.isT(':')) p.i++;
        const len = p.isT(')') ? null : parseExpr(p); if (p.isT(')')) p.i++;
        fn.refmod = { start: st, len };
      }
      return fn;
    }
    if ((t.u === 'LENGTH' || t.u === 'ADDRESS') && p.isW('OF', 1)) {
      p.i += 2;
      const r = parseRef(p);
      return { k: t.u === 'LENGTH' ? 'lengthof' : 'addressof', ref: r };
    }
    if (isRefStart(p)) return parseRef(p);
  }
  return null;
}

function parseExpr(p) {
  let left = parseTerm(p);
  if (!left) return null;
  while (p.isOp('+') || p.isOp('-')) {
    const op = p.next().v;
    const right = parseTerm(p);
    if (!right) { p.error(`Operand expected after '${op}'`); break; }
    left = { k: 'bin', op, l: left, r: right };
  }
  return left;
}
function parseTerm(p) {
  let left = parseFactor(p);
  if (!left) return null;
  while (p.isOp('*') || p.isOp('/')) {
    const op = p.next().v;
    const right = parseFactor(p);
    if (!right) { p.error(`Operand expected after '${op}'`); break; }
    left = { k: 'bin', op, l: left, r: right };
  }
  return left;
}
function parseFactor(p) {
  const base = parseUnary(p);
  if (!base) return null;
  if (p.isOp('**')) {
    p.i++;
    const exp = parseFactor(p);
    return { k: 'bin', op: '**', l: base, r: exp };
  }
  return base;
}
function parseUnary(p) {
  if (p.isOp('-')) { p.i++; const e = parseUnary(p); return e ? { k: 'neg', e } : null; }
  if (p.isOp('+')) { p.i++; return parseUnary(p); }
  if (p.isT('(')) {
    p.i++;
    const e = parseExpr(p);
    if (p.isT(')')) p.i++;
    else p.error("')' expected");
    return e ? { k: 'paren', e } : null;
  }
  return parseOperand(p);
}

// ---------------- conditions ----------------
const REL_START = ['=', '>', '<', '>=', '<=', '<>'];

function isRelOpAhead(p) {
  let k = 0;
  if (p.isW('IS', k)) k++;
  if (p.isW('NOT', k)) k++;
  const t = p.peek(k);
  if (!t) return false;
  if (t.t === 'op' && REL_START.includes(t.v)) return true;
  return t.t === 'w' && ['EQUAL', 'EQUALS', 'GREATER', 'LESS'].includes(t.u);
}

function parseRelOp(p) {
  p.accept('IS');
  let neg = false;
  if (p.accept('NOT')) neg = true;
  let op = null;
  const t = p.peek();
  if (t.t === 'op') {
    p.i++;
    op = t.v;
    if ((op === '>' || op === '<') && p.isOp('=')) { p.i++; op += '='; }
  } else if (p.acceptAny(['EQUAL', 'EQUALS'])) { p.accept('TO'); op = '='; }
  else if (p.accept('GREATER')) {
    p.accept('THAN'); op = '>';
    if (p.isW('OR') && p.isW('EQUAL', 1)) { p.i += 2; p.accept('TO'); op = '>='; }
  } else if (p.accept('LESS')) {
    p.accept('THAN'); op = '<';
    if (p.isW('OR') && p.isW('EQUAL', 1)) { p.i += 2; p.accept('TO'); op = '<='; }
  }
  if (op === '<>') { op = '='; neg = !neg; }
  return { op, neg };
}

function parseCondition(p, prog) {
  const st = { subject: null, rel: null };
  return parseOr(p, prog, st);
}
function parseOr(p, prog, st) {
  let left = parseAnd(p, prog, st);
  while (p.isW('OR')) {
    p.i++;
    const right = parseAnd(p, prog, st);
    if (!right) { p.error('Condition expected after OR'); break; }
    left = { k: 'or', l: left, r: right };
  }
  return left;
}
function parseAnd(p, prog, st) {
  let left = parseNot(p, prog, st);
  while (p.isW('AND')) {
    p.i++;
    const right = parseNot(p, prog, st);
    if (!right) { p.error('Condition expected after AND'); break; }
    left = { k: 'and', l: left, r: right };
  }
  return left;
}
function parseNot(p, prog, st) {
  if (p.isW('NOT')) {
    const t = p.peek(1);
    const relAfter = !!t && ((t.t === 'op' && REL_START.includes(t.v)) || (t.t === 'w' && ['EQUAL', 'EQUALS', 'GREATER', 'LESS'].includes(t.u)));
    // "A = 1 AND NOT = 2" is an abbreviated relation, not a logical NOT
    if (!(relAfter && st.subject)) {
      p.i++;
      const c = parseNot(p, prog, st);
      return c ? { k: 'not', c } : null;
    }
  }
  return parsePrimaryCond(p, prog, st);
}

function isConditionName(prog, ref) {
  if (!ref || ref.k !== 'ref' || !prog?.byName) return false;
  const c = prog.byName.get(ref.name);
  return !!c && c.some((x) => x.level === 88);
}

function parsePrimaryCond(p, prog, st) {
  if (p.isT('(')) {
    const save = p.i;
    const diagLen = p.diags.length;
    const saveSt = { ...st };
    p.i++;
    const inner = parseOr(p, prog, st);
    if (inner && p.isT(')')) {
      p.i++;
      // If an arithmetic/relational operator follows, it was an arithmetic expression.
      if (!(p.isT('op') || isRelOpAhead(p))) return { k: 'group', c: inner };
    }
    p.i = save;
    p.diags.length = diagLen;
    Object.assign(st, saveSt);
  }
  // abbreviated: relational operator with implied subject
  if (st.subject && isRelOpAhead(p)) {
    const rel = parseRelOp(p);
    const right = parseExpr(p);
    st.rel = rel;
    return { k: 'rel', l: st.subject, op: rel.op, neg: rel.neg, r: right };
  }
  const left = parseExpr(p);
  if (!left) { p.error('Condition expected'); return null; }
  if (isConditionName(prog, left) && !isRelOpAhead(p)) return { k: 'cond', ref: left };
  // class / sign conditions
  let k = 0;
  if (p.isW('IS', k)) k++;
  let neg = false;
  if (p.isW('NOT', k)) { neg = true; k++; }
  const kw = p.peek(k);
  if (kw && kw.t === 'w' && ['NUMERIC', 'ALPHABETIC', 'ALPHABETIC-LOWER', 'ALPHABETIC-UPPER'].includes(kw.u)) {
    p.i += k + 1;
    return { k: 'class', e: left, cls: kw.u, neg };
  }
  if (kw && kw.t === 'w' && ['POSITIVE', 'NEGATIVE', 'ZERO'].includes(kw.u) && !isRelOpAhead(p)) {
    p.i += k + 1;
    return { k: 'sign', e: left, sign: kw.u, neg };
  }
  if (isRelOpAhead(p)) {
    const rel = parseRelOp(p);
    const right = parseExpr(p);
    if (!right) p.error('Operand expected after relational operator');
    st.subject = left;
    st.rel = rel;
    return { k: 'rel', l: left, op: rel.op, neg: rel.neg, r: right };
  }
  if (st.subject && st.rel) {
    // abbreviated combined relation: "A = 1 OR 2"
    return { k: 'rel', l: st.subject, op: st.rel.op, neg: st.rel.neg, r: left };
  }
  if (left.k === 'ref') {
    const known = prog?.byName?.has(left.name);
    if (!known) return { k: 'cond', ref: left }; // unknown name; validator reports it
  }
  p.error('Relational operator expected in condition');
  return { k: 'cond', ref: left };
}

// ---------------- helpers for statement phrases ----------------
function parseTargets(p, { rounded = true } = {}) {
  const out = [];
  while (isRefStart(p)) {
    const ref = parseRef(p);
    let r = false;
    if (rounded && p.accept('ROUNDED')) {
      r = true;
      if (p.accept('MODE')) { p.accept('IS'); p.i++; }
    }
    out.push({ ref, rounded: r });
  }
  return out;
}

function parseOperands(p, stopWords = []) {
  const out = [];
  while (!p.eof() && !p.isWAny(stopWords) && isOperandStart(p)) {
    const o = parseExpr(p);
    if (!o) break;
    out.push(o);
  }
  return out;
}

function parseConditionalPhrases(p, prog, s, phrases, endWord) {
  // phrases: list of { key: 'onSizeError', words: [['ON','SIZE','ERROR'], ['SIZE','ERROR']] , not: bool}
  for (;;) {
    let matched = false;
    for (const ph of phrases) {
      for (const seq of ph.words) {
        let ok = true;
        for (let k = 0; k < seq.length; k++) if (!p.isW(seq[k], k)) { ok = false; break; }
        if (ok) {
          p.i += seq.length;
          s[ph.key] = parseStatementList(p, prog);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (!matched) break;
  }
  if (endWord) p.accept(endWord);
}

const SIZE_ERROR = [
  { key: 'notOnSizeError', words: [['NOT', 'ON', 'SIZE', 'ERROR'], ['NOT', 'SIZE', 'ERROR']] },
  { key: 'onSizeError', words: [['ON', 'SIZE', 'ERROR'], ['SIZE', 'ERROR']] },
];
const AT_END = [
  { key: 'notAtEnd', words: [['NOT', 'AT', 'END'], ['NOT', 'END']] },
  { key: 'atEnd', words: [['AT', 'END'], ['END']] },
  { key: 'notInvalidKey', words: [['NOT', 'INVALID', 'KEY'], ['NOT', 'INVALID']] },
  { key: 'invalidKey', words: [['INVALID', 'KEY'], ['INVALID']] },
];
const INVALID_KEY = [
  { key: 'notInvalidKey', words: [['NOT', 'INVALID', 'KEY'], ['NOT', 'INVALID']] },
  { key: 'invalidKey', words: [['INVALID', 'KEY'], ['INVALID']] },
  { key: 'notAtEop', words: [['NOT', 'AT', 'END-OF-PAGE'], ['NOT', 'AT', 'EOP'], ['NOT', 'END-OF-PAGE'], ['NOT', 'EOP']] },
  { key: 'atEop', words: [['AT', 'END-OF-PAGE'], ['AT', 'EOP'], ['END-OF-PAGE'], ['EOP']] },
];
const EXCEPTION = [
  { key: 'notOnException', words: [['NOT', 'ON', 'EXCEPTION'], ['NOT', 'EXCEPTION']] },
  { key: 'onException', words: [['ON', 'EXCEPTION'], ['EXCEPTION'], ['ON', 'OVERFLOW'], ['OVERFLOW']] },
];
const OVERFLOW = [
  { key: 'notOnOverflow', words: [['NOT', 'ON', 'OVERFLOW'], ['NOT', 'OVERFLOW']] },
  { key: 'onOverflow', words: [['ON', 'OVERFLOW'], ['OVERFLOW']] },
];

// ---------------- statements ----------------
const STATEMENTS = {
  MOVE(p) {
    const t = p.next();
    const s = stmtBase(t, 'MOVE');
    s.corresponding = !!p.acceptAny(['CORR', 'CORRESPONDING']);
    s.src = parseOperand(p);
    if (!s.src) p.error('MOVE source expected');
    if (!p.accept('TO')) p.error("'TO' expected in MOVE");
    s.targets = parseTargets(p, { rounded: false }).map((x) => x.ref);
    if (!s.targets.length) p.error('MOVE target expected');
    return s;
  },
  COMPUTE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'COMPUTE');
    s.targets = parseTargets(p);
    if (!s.targets.length) p.error('COMPUTE target expected');
    if (p.isOp('=') || p.accept('EQUAL')) { if (p.isOp('=')) p.i++; }
    else p.error("'=' expected in COMPUTE");
    s.expr = parseExpr(p);
    if (!s.expr) p.error('Arithmetic expression expected');
    parseConditionalPhrases(p, prog, s, SIZE_ERROR, 'END-COMPUTE');
    return s;
  },
  ADD(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'ADD');
    if (p.acceptAny(['CORR', 'CORRESPONDING'])) s.corresponding = true;
    s.operands = parseOperands(p, ['TO', 'GIVING']);
    s.to = [];
    s.giving = [];
    if (p.accept('TO')) {
      if (p.isT('n') || p.isT('s')) s.operands.push(parseOperand(p)); // ADD a TO literal GIVING c
      s.to = parseTargets(p);
    }
    if (p.accept('GIVING')) s.giving = parseTargets(p);
    if (!s.to.length && !s.giving.length) p.error("ADD requires 'TO' or 'GIVING'");
    parseConditionalPhrases(p, prog, s, SIZE_ERROR, 'END-ADD');
    return s;
  },
  SUBTRACT(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'SUBTRACT');
    if (p.acceptAny(['CORR', 'CORRESPONDING'])) s.corresponding = true;
    s.operands = parseOperands(p, ['FROM']);
    s.from = [];
    s.giving = [];
    if (!p.accept('FROM')) p.error("'FROM' expected in SUBTRACT");
    if (p.isT('n')) { s.fromValue = parseOperand(p); }
    else s.from = parseTargets(p);
    if (p.accept('GIVING')) s.giving = parseTargets(p);
    parseConditionalPhrases(p, prog, s, SIZE_ERROR, 'END-SUBTRACT');
    return s;
  },
  MULTIPLY(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'MULTIPLY');
    s.a = parseOperand(p);
    if (!p.accept('BY')) p.error("'BY' expected in MULTIPLY");
    if (p.isT('n') || p.isT('s')) s.b = parseOperand(p);
    s.by = [];
    s.giving = [];
    if (!s.b) {
      const tg = parseTargets(p);
      if (p.isW('GIVING')) { s.b = tg[0]?.ref; } else s.by = tg;
    }
    if (p.accept('GIVING')) s.giving = parseTargets(p);
    parseConditionalPhrases(p, prog, s, SIZE_ERROR, 'END-MULTIPLY');
    return s;
  },
  DIVIDE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'DIVIDE');
    s.a = parseOperand(p);
    s.into = [];
    s.giving = [];
    if (p.accept('INTO')) {
      s.form = 'into';
      if (p.isT('n')) s.b = parseOperand(p);
      else {
        const tg = parseTargets(p);
        if (p.isW('GIVING')) s.b = tg[0]?.ref; else s.into = tg;
      }
    } else if (p.accept('BY')) {
      s.form = 'by';
      s.b = parseOperand(p);
    } else p.error("'INTO' or 'BY' expected in DIVIDE");
    if (p.accept('GIVING')) s.giving = parseTargets(p);
    if (p.accept('REMAINDER')) s.remainder = parseRef(p);
    parseConditionalPhrases(p, prog, s, SIZE_ERROR, 'END-DIVIDE');
    return s;
  },
  IF(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'IF');
    s.cond = parseCondition(p, prog);
    p.accept('THEN');
    if (p.isW('NEXT') && p.isW('SENTENCE', 1)) { const n = p.next(); p.i++; s.then = [stmtBase(n, 'NEXT-SENTENCE')]; }
    else s.then = parseStatementList(p, prog);
    s.else = null;
    if (p.accept('ELSE')) {
      if (p.isW('NEXT') && p.isW('SENTENCE', 1)) { const n = p.next(); p.i++; s.else = [stmtBase(n, 'NEXT-SENTENCE')]; }
      else s.else = parseStatementList(p, prog);
    }
    if (p.accept('END-IF')) s.terminated = true;
    return s;
  },
  EVALUATE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'EVALUATE');
    const parseSubject = () => {
      if (p.accept('TRUE')) return { k: 'bool', v: true };
      if (p.accept('FALSE')) return { k: 'bool', v: false };
      const save = p.i;
      const e = parseExpr(p);
      if (e && isRelOpAhead(p)) { p.i = save; return { k: 'condsubj', c: parseCondition(p, prog) }; }
      if (e && isConditionName(prog, e)) return { k: 'condsubj', c: { k: 'cond', ref: e } };
      return { k: 'expr', e };
    };
    s.subjects = [parseSubject()];
    while (p.accept('ALSO')) s.subjects.push(parseSubject());
    const parseObject = (subj) => {
      if (p.accept('ANY')) return { k: 'any' };
      if (p.accept('TRUE')) return { k: 'bool', v: true };
      if (p.accept('FALSE')) return { k: 'bool', v: false };
      if (subj && (subj.k === 'bool' || subj.k === 'condsubj')) return { k: 'cond', c: parseCondition(p, prog) };
      const neg = !!p.accept('NOT');
      const e = parseExpr(p);
      if (!e) p.error('WHEN object expected');
      if (p.acceptAny(['THRU', 'THROUGH'])) return { k: 'range', neg, from: e, to: parseExpr(p) };
      return { k: 'value', neg, e };
    };
    s.whens = [];
    s.other = null;
    let pending = [];
    while (p.isW('WHEN')) {
      const wt = p.next();
      if (p.accept('OTHER')) { s.other = parseStatementList(p, prog); s.otherLine = wt.line; continue; }
      const objs = [parseObject(s.subjects[0])];
      let idx = 1;
      while (p.accept('ALSO')) objs.push(parseObject(s.subjects[idx++]));
      pending.push(objs);
      if (p.isW('WHEN')) continue;
      const stmts = parseStatementList(p, prog);
      s.whens.push({ objectSets: pending, stmts, line: wt.line });
      pending = [];
    }
    if (pending.length) s.whens.push({ objectSets: pending, stmts: [], line: t.line });
    if (p.accept('END-EVALUATE')) s.terminated = true;
    return s;
  },
  PERFORM(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'PERFORM');
    const isProcName = () => {
      const x = p.peek();
      if (!x) return false;
      if (x.t === 'w') return !VERBS.has(x.u) && !RESERVED.has(x.u) && !p.isW('TIMES', 1) && !isEndWord(x.u);
      if (x.t === 'n') return /^\d+$/.test(x.v) && !p.isW('TIMES', 1);
      return false;
    };
    if (isProcName()) {
      const nt = p.next();
      s.target = nt.u;
      s.targetTok = { line: nt.line, col: nt.col, len: nt.len, file: nt.file };
      if (p.isWAny(['OF', 'IN'])) { p.i++; p.i++; }
      if (p.acceptAny(['THRU', 'THROUGH'])) {
        const th = p.next();
        s.thru = th?.u;
        s.thruTok = th ? { line: th.line, col: th.col, len: th.len, file: th.file } : null;
      }
    }
    // loop phrases
    if (p.accept('WITH')) { p.accept('TEST'); s.testAfter = !!p.accept('AFTER'); p.accept('BEFORE'); }
    else if (p.accept('TEST')) { s.testAfter = !!p.accept('AFTER'); p.accept('BEFORE'); }
    if ((p.isT('n') || isRefStart(p)) && p.isW('TIMES', p.isT('n') ? 1 : refLen(p))) {
      s.times = parseOperand(p);
      p.accept('TIMES');
    } else if (p.accept('UNTIL')) {
      s.until = parseCondition(p, prog);
    } else if (p.accept('VARYING')) {
      s.varying = [];
      const clause = () => {
        const ref = parseRef(p);
        p.accept('FROM');
        const from = parseExpr(p);
        p.accept('BY');
        const by = parseExpr(p);
        if (!p.accept('UNTIL')) p.error("'UNTIL' expected in PERFORM VARYING");
        const until = parseCondition(p, prog);
        return { ref, from, by, until };
      };
      s.varying.push(clause());
      while (p.accept('AFTER')) s.varying.push(clause());
    }
    if (!s.target) {
      s.inline = parseStatementList(p, prog);
      if (!p.accept('END-PERFORM')) p.error('END-PERFORM expected for inline PERFORM', p.peek() || t, 'MISSING_END_PERFORM');
    }
    return s;
  },
  DISPLAY(p) {
    const t = p.next();
    const s = stmtBase(t, 'DISPLAY');
    s.items = [];
    while (!p.eof() && isOperandStart(p) && !p.isWAny(['UPON', 'WITH', 'NO'])) {
      const o = parseOperand(p);
      if (!o) break;
      s.items.push(o);
    }
    if (p.accept('UPON')) { s.upon = p.next()?.u; }
    if (p.accept('WITH')) { if (p.accept('NO')) { p.accept('ADVANCING'); s.noAdvancing = true; } }
    else if (p.accept('NO')) { p.accept('ADVANCING'); s.noAdvancing = true; }
    p.accept('END-DISPLAY');
    return s;
  },
  ACCEPT(p) {
    const t = p.next();
    const s = stmtBase(t, 'ACCEPT');
    s.target = isRefStart(p) ? parseRef(p) : null;
    if (!s.target) p.error('ACCEPT target expected');
    if (p.accept('FROM')) {
      const f = p.next();
      s.from = f?.u;
      if (p.isWAny(['YYYYMMDD', 'YYYYDDD'])) s.format = p.next().u;
    }
    p.accept('END-ACCEPT');
    return s;
  },
  INITIALIZE(p) {
    const t = p.next();
    const s = stmtBase(t, 'INITIALIZE');
    s.targets = parseTargets(p, { rounded: false }).map((x) => x.ref);
    if (p.accept('REPLACING')) {
      s.replacing = [];
      while (p.isWAny(['ALPHABETIC', 'ALPHANUMERIC', 'NUMERIC', 'ALPHANUMERIC-EDITED', 'NUMERIC-EDITED', 'NATIONAL'])) {
        const cat = p.next().u;
        p.accept('DATA'); p.accept('BY');
        s.replacing.push({ cat, value: parseOperand(p) });
      }
    }
    while (!p.eof() && !isBoundary(p.peek())) p.i++;
    return s;
  },
  SET(p) {
    const t = p.next();
    const s = stmtBase(t, 'SET');
    s.targets = parseTargets(p, { rounded: false }).map((x) => x.ref);
    if (p.accept('TO')) {
      if (p.accept('TRUE')) s.form = 'true';
      else if (p.accept('FALSE')) s.form = 'false';
      else { s.form = 'to'; s.value = parseOperand(p); }
    } else if (p.accept('UP')) { p.accept('BY'); s.form = 'up'; s.value = parseOperand(p); }
    else if (p.accept('DOWN')) { p.accept('BY'); s.form = 'down'; s.value = parseOperand(p); }
    else p.error("'TO', 'UP BY' or 'DOWN BY' expected in SET");
    return s;
  },
  STRING(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'STRING');
    s.sources = [];
    while (!p.eof() && isOperandStart(p) && !p.isW('INTO')) {
      const ops = [];
      while (isOperandStart(p) && !p.isWAny(['DELIMITED', 'INTO'])) ops.push(parseOperand(p));
      let delimiter = { k: 'size' };
      if (p.accept('DELIMITED')) {
        p.accept('BY');
        if (p.accept('SIZE')) delimiter = { k: 'size' };
        else delimiter = parseOperand(p);
      }
      s.sources.push({ ops, delimiter });
    }
    if (!p.accept('INTO')) p.error("'INTO' expected in STRING");
    s.into = isRefStart(p) ? parseRef(p) : null;
    if (p.accept('WITH')) { p.accept('POINTER'); s.pointer = parseRef(p); }
    else if (p.accept('POINTER')) s.pointer = parseRef(p);
    parseConditionalPhrases(p, prog, s, OVERFLOW, 'END-STRING');
    return s;
  },
  UNSTRING(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'UNSTRING');
    s.src = parseRef(p);
    s.delims = [];
    if (p.accept('DELIMITED')) {
      p.accept('BY');
      do {
        const all = !!p.accept('ALL');
        s.delims.push({ all, v: parseOperand(p) });
      } while (p.accept('OR'));
    }
    s.into = [];
    if (p.accept('INTO')) {
      while (isRefStart(p)) {
        const ref = parseRef(p);
        const e = { ref };
        if (p.accept('DELIMITER')) { p.accept('IN'); e.delimiterIn = parseRef(p); }
        if (p.accept('COUNT')) { p.accept('IN'); e.countIn = parseRef(p); }
        s.into.push(e);
      }
    }
    if (p.accept('WITH')) { p.accept('POINTER'); s.pointer = parseRef(p); }
    else if (p.accept('POINTER')) s.pointer = parseRef(p);
    if (p.accept('TALLYING')) { p.accept('IN'); s.tallying = parseRef(p); }
    parseConditionalPhrases(p, prog, s, OVERFLOW, 'END-UNSTRING');
    return s;
  },
  INSPECT(p) {
    const t = p.next();
    const s = stmtBase(t, 'INSPECT');
    s.target = parseRef(p);
    const beforeAfter = () => {
      const r = {};
      while (p.isWAny(['BEFORE', 'AFTER'])) {
        const w = p.next().u;
        p.accept('INITIAL');
        r[w === 'BEFORE' ? 'before' : 'after'] = parseOperand(p);
      }
      return r;
    };
    if (p.accept('TALLYING')) {
      s.tallying = [];
      while (isRefStart(p)) {
        const counter = parseRef(p);
        p.accept('FOR');
        const items = [];
        while (p.isWAny(['ALL', 'LEADING', 'CHARACTERS'])) {
          const mode = p.next().u;
          const value = mode === 'CHARACTERS' ? null : parseOperand(p);
          items.push({ mode, value, ...beforeAfter() });
          while (mode !== 'CHARACTERS' && (p.isT('s') || p.isWAny(['SPACE', 'SPACES', 'ZERO', 'ZEROS', 'ZEROES']))) items.push({ mode, value: parseOperand(p), ...beforeAfter() });
        }
        s.tallying.push({ counter, items });
      }
    }
    if (p.accept('REPLACING')) {
      s.replacing = [];
      while (p.isWAny(['ALL', 'LEADING', 'FIRST', 'CHARACTERS'])) {
        const mode = p.next().u;
        if (mode === 'CHARACTERS') {
          p.accept('BY');
          s.replacing.push({ mode, value: null, by: parseOperand(p), ...beforeAfter() });
          continue;
        }
        while (p.isT('s') || p.isWAny(['SPACE', 'SPACES', 'ZERO', 'ZEROS', 'ZEROES', 'LOW-VALUE', 'LOW-VALUES', 'HIGH-VALUE', 'HIGH-VALUES', 'QUOTE', 'QUOTES']) || isRefStart(p)) {
          const value = parseOperand(p);
          p.accept('BY');
          s.replacing.push({ mode, value, by: parseOperand(p), ...beforeAfter() });
        }
      }
    }
    if (p.accept('CONVERTING')) {
      const from = parseOperand(p);
      p.accept('TO');
      s.converting = { from, to: parseOperand(p), ...beforeAfter() };
    }
    return s;
  },
  GO(p) {
    const t = p.next();
    const s = stmtBase(t, 'GO');
    p.accept('TO');
    s.targets = [];
    s.targetToks = [];
    while (p.peek() && (p.isT('w') || (p.isT('n') && /^\d+$/.test(p.peek().v))) && !isBoundary(p.peek()) && !p.isW('DEPENDING')) {
      const nt = p.next();
      s.targets.push(nt.u);
      s.targetToks.push({ line: nt.line, col: nt.col, len: nt.len, file: nt.file });
    }
    if (p.accept('DEPENDING')) { p.accept('ON'); s.dependingOn = parseRef(p); }
    if (!s.targets.length) p.error('GO TO target paragraph expected');
    return s;
  },
  CALL(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'CALL');
    s.program = parseOperand(p);
    if (s.program?.k === 'str') s.programTok = { line: p.last().line, col: p.last().col, len: p.last().len, file: p.last().file };
    s.using = [];
    if (p.accept('USING')) {
      let mode = 'REFERENCE';
      while (!p.eof()) {
        if (p.accept('BY')) { const m = p.acceptAny(['REFERENCE', 'CONTENT', 'VALUE']); if (m) mode = m.u; continue; }
        if (p.isWAny(['REFERENCE', 'CONTENT', 'VALUE'])) { mode = p.next().u; continue; }
        if (p.accept('OMITTED')) { s.using.push({ mode, omitted: true }); continue; }
        if (!isOperandStart(p)) break;
        s.using.push({ mode, operand: parseOperand(p) });
      }
    }
    if (p.accept('RETURNING')) s.returning = parseRef(p);
    parseConditionalPhrases(p, prog, s, EXCEPTION, 'END-CALL');
    return s;
  },
  CANCEL(p) {
    const t = p.next();
    const s = stmtBase(t, 'CANCEL');
    s.programs = [];
    while (isOperandStart(p)) s.programs.push(parseOperand(p));
    return s;
  },
  STOP(p) {
    const t = p.next();
    const s = stmtBase(t, 'STOP');
    if (p.accept('RUN')) s.run = true;
    else s.literal = parseOperand(p);
    return s;
  },
  GOBACK(p) { const t = p.next(); return stmtBase(t, 'GOBACK'); },
  EXIT(p) {
    const t = p.next();
    const s = stmtBase(t, 'EXIT');
    const k = p.acceptAny(['PROGRAM', 'PARAGRAPH', 'SECTION', 'PERFORM']);
    s.kind = k ? k.u : null;
    if (s.kind === 'PERFORM' && p.accept('CYCLE')) s.cycle = true;
    return s;
  },
  CONTINUE(p) { const t = p.next(); return stmtBase(t, 'CONTINUE'); },
  NEXT(p) {
    const t = p.next();
    if (!p.accept('SENTENCE')) p.error("'SENTENCE' expected after NEXT");
    return stmtBase(t, 'NEXT-SENTENCE');
  },
  OPEN(p) {
    const t = p.next();
    const s = stmtBase(t, 'OPEN');
    s.groups = [];
    while (p.isWAny(['INPUT', 'OUTPUT', 'I-O', 'EXTEND'])) {
      const mode = p.next().u;
      const files = [];
      while (p.isT('w') && !p.isWAny(['INPUT', 'OUTPUT', 'I-O', 'EXTEND']) && !isBoundary(p.peek())) {
        const f = p.next();
        files.push({ name: f.u, line: f.line, col: f.col, len: f.len, file: f.file });
        p.acceptAny(['WITH', 'NO', 'REWIND', 'LOCK']);
      }
      s.groups.push({ mode, files });
    }
    if (!s.groups.length) p.error('OPEN mode (INPUT, OUTPUT, I-O, EXTEND) expected');
    return s;
  },
  CLOSE(p) {
    const t = p.next();
    const s = stmtBase(t, 'CLOSE');
    s.files = [];
    while (p.isT('w') && !isBoundary(p.peek())) {
      const f = p.next();
      if (['WITH', 'LOCK', 'NO', 'REWIND', 'UNIT', 'REEL', 'FOR', 'REMOVAL'].includes(f.u)) continue;
      s.files.push({ name: f.u, line: f.line, col: f.col, len: f.len, file: f.file });
    }
    return s;
  },
  READ(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'READ');
    const f = p.next();
    s.fileName = f?.u;
    s.fileTok = f ? { line: f.line, col: f.col, len: f.len, file: f.file } : null;
    p.acceptAny(['NEXT', 'PREVIOUS']);
    p.accept('RECORD');
    if (p.accept('INTO')) s.into = parseRef(p);
    if (p.accept('KEY')) { p.accept('IS'); s.key = parseRef(p); }
    parseConditionalPhrases(p, prog, s, AT_END, 'END-READ');
    return s;
  },
  WRITE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'WRITE');
    s.record = parseRef(p);
    if (p.accept('FROM')) s.from = parseOperand(p);
    if (p.isWAny(['BEFORE', 'AFTER'])) {
      s.advancing = { when: p.next().u };
      p.accept('ADVANCING');
      if (p.accept('PAGE')) s.advancing.page = true;
      else if (isOperandStart(p)) { s.advancing.lines = parseOperand(p); p.acceptAny(['LINE', 'LINES']); }
    }
    parseConditionalPhrases(p, prog, s, INVALID_KEY, 'END-WRITE');
    return s;
  },
  REWRITE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'REWRITE');
    s.record = parseRef(p);
    if (p.accept('FROM')) s.from = parseOperand(p);
    parseConditionalPhrases(p, prog, s, INVALID_KEY, 'END-REWRITE');
    return s;
  },
  DELETE(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'DELETE');
    s.fileName = p.next()?.u;
    p.accept('RECORD');
    parseConditionalPhrases(p, prog, s, INVALID_KEY, 'END-DELETE');
    return s;
  },
  START(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'START');
    s.fileName = p.next()?.u;
    if (p.accept('KEY')) { while (!p.eof() && !isBoundary(p.peek())) p.i++; }
    parseConditionalPhrases(p, prog, s, INVALID_KEY, 'END-START');
    return s;
  },
  SEARCH(p, prog) {
    const t = p.next();
    const s = stmtBase(t, 'SEARCH');
    s.all = !!p.accept('ALL');
    s.table = parseRef(p);
    if (p.accept('VARYING')) s.varying = parseRef(p);
    if (p.isW('AT') && p.isW('END', 1)) { p.i += 2; s.atEnd = parseStatementList(p, prog); }
    else if (p.isW('END') && !p.isW('SEARCH', 1)) { p.i++; s.atEnd = parseStatementList(p, prog); }
    s.whens = [];
    while (p.isW('WHEN')) {
      const w = p.next();
      const cond = parseCondition(p, prog);
      let stmts;
      if (p.isW('NEXT') && p.isW('SENTENCE', 1)) { const n = p.next(); p.i++; stmts = [stmtBase(n, 'NEXT-SENTENCE')]; }
      else stmts = parseStatementList(p, prog);
      s.whens.push({ cond, stmts, line: w.line });
    }
    p.accept('END-SEARCH');
    return s;
  },
  EXEC(p) {
    const t = p.next();
    const s = stmtBase(t, 'EXEC');
    s.kind = p.next()?.u;
    const parts = [];
    while (!p.eof() && !p.isW('END-EXEC')) parts.push(p.next().v);
    p.accept('END-EXEC');
    s.text = parts.join(' ');
    return s;
  },
};

function refLen(p) {
  // number of tokens a simple reference occupies starting at the cursor (used for "X TIMES")
  let k = 1;
  while (p.isWAny(['OF', 'IN'], k)) k += 2;
  if (p.isT('(', k)) {
    let depth = 0;
    for (;; k++) {
      const t = p.peek(k);
      if (!t) break;
      if (t.t === '(') depth++;
      if (t.t === ')') { depth--; if (depth === 0) { k++; break; } }
    }
  }
  return k;
}

// ----------------------------------------------------------------------------
// Walkers
// ----------------------------------------------------------------------------
export function childLists(s) {
  const lists = [];
  const push = (x) => { if (Array.isArray(x) && x.length) lists.push(x); };
  push(s.then); push(s.else); push(s.inline); push(s.other);
  push(s.onSizeError); push(s.notOnSizeError); push(s.atEnd); push(s.notAtEnd);
  push(s.invalidKey); push(s.notInvalidKey); push(s.onException); push(s.notOnException);
  push(s.onOverflow); push(s.notOnOverflow); push(s.atEop); push(s.notAtEop);
  if (s.whens) for (const w of s.whens) push(w.stmts);
  return lists;
}

export function walkStatements(stmts, fn, depth = 0) {
  for (const s of stmts) {
    fn(s, depth);
    for (const l of childLists(s)) walkStatements(l, fn, depth + 1);
  }
}

function exprRefs(e, out, role = 'read') {
  if (!e) return;
  switch (e.k) {
    case 'ref':
      out.push({ ref: e, role });
      if (e.subs) for (const s of e.subs) exprRefs(s, out, 'read');
      if (e.refmod) { exprRefs(e.refmod.start, out, 'read'); exprRefs(e.refmod.len, out, 'read'); }
      break;
    case 'bin': exprRefs(e.l, out, role); exprRefs(e.r, out, role); break;
    case 'neg': case 'paren': exprRefs(e.e, out, role); break;
    case 'func': for (const a of e.args) exprRefs(a, out, 'read'); break;
    case 'lengthof': case 'addressof': out.push({ ref: e.ref, role: 'meta' }); break;
    case 'all': exprRefs(e.v, out, role); break;
    default: break;
  }
}

export function condRefs(c, out) {
  if (!c) return;
  switch (c.k) {
    case 'or': case 'and': condRefs(c.l, out); condRefs(c.r, out); break;
    case 'not': condRefs(c.c, out); break;
    case 'group': condRefs(c.c, out); break;
    case 'rel': exprRefs(c.l, out); exprRefs(c.r, out); break;
    case 'cond': out.push({ ref: c.ref, role: 'cond' }); break;
    case 'class': case 'sign': exprRefs(c.e, out); break;
    default: break;
  }
}

/** Data references made directly by one statement (not its nested statements). */
export function statementRefs(s) {
  const out = [];
  const w = (r) => { if (r) exprRefs(r, out, 'write'); };
  const r = (e) => exprRefs(e, out, 'read');
  switch (s.type) {
    case 'MOVE': r(s.src); s.targets.forEach(w); break;
    case 'COMPUTE': r(s.expr); s.targets.forEach((x) => w(x.ref)); break;
    case 'ADD': s.operands.forEach(r); s.to.forEach((x) => { r(x.ref); w(x.ref); }); s.giving.forEach((x) => w(x.ref)); break;
    case 'SUBTRACT': s.operands.forEach(r); r(s.fromValue); s.from.forEach((x) => { r(x.ref); w(x.ref); }); s.giving.forEach((x) => w(x.ref)); break;
    case 'MULTIPLY': r(s.a); r(s.b); s.by.forEach((x) => { r(x.ref); w(x.ref); }); s.giving.forEach((x) => w(x.ref)); break;
    case 'DIVIDE': r(s.a); r(s.b); s.into.forEach((x) => { r(x.ref); w(x.ref); }); s.giving.forEach((x) => w(x.ref)); w(s.remainder); break;
    case 'IF': condRefs(s.cond, out); break;
    case 'EVALUATE':
      for (const sub of s.subjects) { if (sub.k === 'expr') r(sub.e); if (sub.k === 'condsubj') condRefs(sub.c, out); }
      for (const wh of s.whens) for (const set of wh.objectSets) for (const o of set) {
        if (o.k === 'cond') condRefs(o.c, out);
        if (o.k === 'value') r(o.e);
        if (o.k === 'range') { r(o.from); r(o.to); }
      }
      break;
    case 'PERFORM':
      r(s.times); condRefs(s.until, out);
      if (s.varying) for (const v of s.varying) { w(v.ref); r(v.from); r(v.by); condRefs(v.until, out); }
      break;
    case 'DISPLAY': s.items.forEach(r); break;
    case 'ACCEPT': w(s.target); break;
    case 'INITIALIZE': s.targets.forEach(w); break;
    case 'SET':
      for (const t of s.targets) {
        if (s.form === 'true' || s.form === 'false') out.push({ ref: t, role: 'set-cond' });
        else { if (s.form !== 'to') r(t); w(t); }
      }
      r(s.value);
      break;
    case 'STRING': for (const src of s.sources) { src.ops.forEach(r); if (src.delimiter?.k !== 'size') r(src.delimiter); } w(s.into); if (s.pointer) { r(s.pointer); w(s.pointer); } break;
    case 'UNSTRING': r(s.src); s.delims.forEach((d) => r(d.v)); s.into.forEach((x) => { w(x.ref); w(x.delimiterIn); w(x.countIn); }); if (s.pointer) { r(s.pointer); w(s.pointer); } w(s.tallying); break;
    case 'INSPECT':
      r(s.target);
      if (s.replacing || s.converting) w(s.target);
      if (s.tallying) for (const t of s.tallying) { r(t.counter); w(t.counter); for (const it of t.items) { r(it.value); r(it.before); r(it.after); } }
      if (s.replacing) for (const it of s.replacing) { r(it.value); r(it.by); r(it.before); r(it.after); }
      if (s.converting) { r(s.converting.from); r(s.converting.to); }
      break;
    case 'GO': r(s.dependingOn); break;
    case 'CALL':
      if (s.program?.k === 'ref') r(s.program);
      for (const u of s.using) if (u.operand) {
        if (u.mode === 'REFERENCE') { exprRefs(u.operand, out, 'read'); exprRefs(u.operand, out, 'write'); } else r(u.operand);
      }
      w(s.returning);
      break;
    case 'READ': w(s.into); r(s.key); break;
    case 'WRITE': case 'REWRITE': r(s.record); r(s.from); if (s.advancing?.lines) r(s.advancing.lines); break;
    case 'SEARCH': r(s.table); w(s.varying); for (const wh of s.whens) condRefs(wh.cond, out); break;
    default: break;
  }
  return out;
}

/** Resolve a reference against a program's data items (with qualification). */
export function resolveRef(prog, ref) {
  if (!ref || !prog?.byName) return [];
  const cands = prog.byName.get(ref.name) || [];
  if (!ref.quals || ref.quals.length === 0) return cands;
  return cands.filter((it) => {
    let anc = it.parent;
    let qi = 0;
    while (anc && qi < ref.quals.length) {
      if (anc.name === ref.quals[qi]) qi++;
      anc = anc.parent;
    }
    if (qi < ref.quals.length) {
      // qualifier may be the FD file name for record items
      if (qi === ref.quals.length - 1 && it.record?.fd === ref.quals[qi]) return true;
      return false;
    }
    return true;
  });
}
