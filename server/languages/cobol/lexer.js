// COBOL source preprocessing and tokenization.
// Handles fixed (cols 1-6 sequence, 7 indicator, 8-72 code) and free format,
// comment lines, inline *> comments, literal/word continuation lines,
// PICTURE strings, and COPY ... [REPLACING ...] expansion with per-token
// source attribution (so hovers / go-to-definition land inside copybooks).

export const FIXED = 'fixed';
export const FREE = 'free';

const WORD_CHAR = /[A-Za-z0-9_-]/;
const FIGURATIVE = new Set([
  'ZERO', 'ZEROS', 'ZEROES', 'SPACE', 'SPACES', 'HIGH-VALUE', 'HIGH-VALUES',
  'LOW-VALUE', 'LOW-VALUES', 'QUOTE', 'QUOTES', 'NULL', 'NULLS',
]);
export { FIGURATIVE };

export function detectFormat(text) {
  if (/^\s*>>\s*SOURCE\s+(FORMAT\s+)?(IS\s+)?FREE/im.test(text)) return FREE;
  if (/^\s*>>\s*SOURCE\s+(FORMAT\s+)?(IS\s+)?FIXED/im.test(text)) return FIXED;
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return FIXED;
  let fixedLike = 0;
  for (const l of lines) {
    const seq = l.slice(0, 6);
    const ind = l.length > 6 ? l[6] : ' ';
    if (/^[0-9 ]*$/.test(seq) && ' *-/Dd'.includes(ind)) fixedLike++;
    else if (/^[ \t]*\*>/.test(l)) fixedLike += 0; // free-format comment
  }
  return fixedLike / lines.length >= 0.8 ? FIXED : FREE;
}

function stripInlineComment(code) {
  // Remove "*>" comments that are not inside a literal.
  let q = null;
  for (let i = 0; i < code.length - 1; i++) {
    const c = code[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '*' && code[i + 1] === '>') return code.slice(0, i);
  }
  return code;
}

function hasOpenLiteral(code) {
  let q = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (q) {
      if (c === q) {
        if (code[i + 1] === q) { i++; continue; }
        q = null;
      }
      continue;
    }
    if (c === '"' || c === "'") q = c;
  }
  return q;
}

/**
 * Split source text into logical code lines.
 * Returns [{ line, col, text }] where col is the 1-based column of text[0].
 */
export function codeLines(text, format = detectFormat(text)) {
  const raw = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const src = raw[i].replace(/\t/g, '    ');
    const lineNo = i + 1;
    if (/^\s*>>/.test(src)) continue; // compiler directive
    if (format === FIXED) {
      if (src.length <= 6) continue;
      const ind = src[6];
      if (ind === '*' || ind === '/' || ind === 'D' || ind === 'd') continue;
      let code = stripInlineComment(src.slice(7, 72));
      if (ind === '-') {
        const prev = out[out.length - 1];
        if (!prev) continue;
        const cont = code.replace(/^\s+/, '');
        const q = hasOpenLiteral(prev.text);
        if (q) {
          // Literal continues: previous line's literal runs through column 72.
          const padded = prev.text.padEnd(65 - (prev.col - 8), ' ');
          prev.text = padded + (cont.startsWith(q) ? cont.slice(1) : cont);
        } else {
          prev.text = prev.text.replace(/\s+$/, '') + cont;
        }
        continue;
      }
      if (code.trim().length === 0) continue;
      out.push({ line: lineNo, col: 8, text: code });
    } else {
      const t = src.replace(/^\s*/, '');
      if (t.startsWith('*>')) continue;
      const code = stripInlineComment(src);
      if (code.trim().length === 0) continue;
      out.push({ line: lineNo, col: 1, text: code });
    }
  }
  return out;
}

function isPicContext(tokens) {
  const a = tokens[tokens.length - 1];
  const b = tokens[tokens.length - 2];
  if (!a || a.t !== 'w') return false;
  if (a.u === 'PIC' || a.u === 'PICTURE') return true;
  return a.u === 'IS' && b && b.t === 'w' && (b.u === 'PIC' || b.u === 'PICTURE');
}

/** Tokenize logical lines (no COPY expansion). */
export function tokenizeLines(lines, file) {
  const tokens = [];
  for (const { line, col: colBase, text } of lines) {
    let i = 0;
    const n = text.length;
    while (i < n) {
      const c = text[i];
      const col = colBase + i;
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === ',' || c === ';') { i++; continue; }

      // PICTURE character-strings are taken verbatim up to whitespace.
      if (isPicContext(tokens)) {
        let j = i;
        while (j < n && text[j] !== ' ') j++;
        let pic = text.slice(i, j);
        let period = false;
        if (pic.endsWith('.') && pic.length > 1) { pic = pic.slice(0, -1); period = true; }
        tokens.push({ t: 'pic', v: pic, u: pic.toUpperCase(), line, col, len: pic.length, file });
        if (period) tokens.push({ t: '.', v: '.', u: '.', line, col: col + pic.length, len: 1, file });
        i = j;
        continue;
      }

      // Alphanumeric / hex / national literals.
      const prefix = /^[XxZzNnGgBb]$/.test(c) && (text[i + 1] === "'" || text[i + 1] === '"') ? c.toUpperCase() : '';
      if (c === "'" || c === '"' || prefix) {
        const q = prefix ? text[i + 1] : c;
        let j = prefix ? i + 2 : i + 1;
        let val = '';
        let closed = false;
        while (j < n) {
          if (text[j] === q) {
            if (text[j + 1] === q) { val += q; j += 2; continue; }
            closed = true; j++; break;
          }
          val += text[j++];
        }
        if (prefix === 'X') {
          const hex = val.replace(/\s+/g, '');
          let s = '';
          for (let k = 0; k + 1 < hex.length; k += 2) s += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16) || 0);
          val = s;
        }
        tokens.push({ t: 's', v: val, u: val, line, col, len: j - i, file, unclosed: !closed, hex: prefix === 'X' });
        i = j;
        continue;
      }

      // Words and numeric literals (words may start with digits: 0000-MAIN).
      const startsWord = /[A-Za-z0-9_]/.test(c);
      const signedNum = (c === '+' || c === '-') && /[0-9.]/.test(text[i + 1] || '') && prevAllowsSign(tokens);
      const dotNum = c === '.' && /[0-9]/.test(text[i + 1] || '') && prevAllowsSign(tokens);
      if (startsWord || signedNum || dotNum) {
        let j = i;
        if (signedNum) j++;
        if (dotNum || text[j] === '.') {
          j++;
          while (j < n && /[0-9]/.test(text[j])) j++;
          const w = text.slice(i, j);
          tokens.push({ t: 'n', v: w, u: w, line, col, len: w.length, file });
          i = j;
          continue;
        }
        while (j < n && WORD_CHAR.test(text[j])) j++;
        // decimal point inside a numeric literal (digit after the point)
        if (text[j] === '.' && /[0-9]/.test(text[j + 1] || '') && /^[+-]?[0-9]*$/.test(text.slice(i, j))) {
          j++;
          while (j < n && /[0-9]/.test(text[j])) j++;
        }
        let w = text.slice(i, j);
        // trim trailing hyphens (not valid at end of a word)
        while (w.length > 1 && w.endsWith('-') && !/^[+-]?[0-9.]+$/.test(w)) { w = w.slice(0, -1); j--; }
        if (/^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)$/.test(w)) {
          tokens.push({ t: 'n', v: w, u: w, line, col, len: w.length, file });
        } else {
          tokens.push({ t: 'w', v: w, u: w.toUpperCase(), line, col, len: w.length, file });
        }
        i = j;
        continue;
      }

      if (c === '.') {
        tokens.push({ t: '.', v: '.', u: '.', line, col, len: 1, file });
        i++;
        continue;
      }
      if (c === '(' || c === ')' || c === ':') {
        tokens.push({ t: c, v: c, u: c, line, col, len: 1, file });
        i++;
        continue;
      }
      const two = text.slice(i, i + 2);
      if (two === '==' || two === '**' || two === '>=' || two === '<=' || two === '<>') {
        tokens.push({ t: 'op', v: two, u: two, line, col, len: 2, file });
        i += 2;
        continue;
      }
      if ('=<>+-*/&'.includes(c)) {
        tokens.push({ t: 'op', v: c, u: c, line, col, len: 1, file });
        i++;
        continue;
      }
      // Unknown character: emit as op so the parser can report it.
      tokens.push({ t: 'op', v: c, u: c, line, col, len: 1, file, bad: true });
      i++;
    }
  }
  return tokens;
}

function prevAllowsSign(tokens) {
  // A leading sign belongs to a literal unless the previous token is an operand
  // (then it is a binary operator, which COBOL requires to be space-separated anyway).
  const p = tokens[tokens.length - 1];
  if (!p) return true;
  if (p.t === 'n' || p.t === 's' || p.t === ')') return false;
  if (p.t === 'w') {
    const kw = ['TO', 'FROM', 'BY', 'GIVING', 'VALUE', 'VALUES', 'IS', 'ARE', 'THRU', 'THROUGH',
      'INTO', 'WHEN', 'USING', 'UNTIL', 'AND', 'OR', 'NOT', 'MOVE', 'ADD', 'SUBTRACT', 'DISPLAY',
      'THAN', 'EQUAL', 'ALSO', 'TIMES', 'OF', 'IN'];
    return kw.includes(p.u);
  }
  return true;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function applyReplacing(text, pairs) {
  let out = text;
  for (const { from, to } of pairs) {
    if (!from) continue;
    if (from.pseudo) {
      const f = from.text.trim().replace(/\s+/g, ' ');
      if (!f) continue;
      const re = new RegExp(escapeRe(f).replace(/ /g, '\\s+'), 'gi');
      out = out.replace(re, to.text.trim());
    } else {
      const re = new RegExp(`(?<![A-Za-z0-9-])${escapeRe(from.text)}(?![A-Za-z0-9-])`, 'gi');
      out = out.replace(re, to.text);
    }
  }
  return out;
}

function pseudoText(tokens, start, sourceLines) {
  // tokens[start] is '=='; collect until the next '=='. Rebuild text from the source line when possible.
  let j = start + 1;
  const parts = [];
  while (j < tokens.length && !(tokens[j].t === 'op' && tokens[j].v === '==')) parts.push(tokens[j++]);
  const open = tokens[start];
  const close = tokens[j];
  let text;
  if (close && open.line === close.line && open.file === close.file && sourceLines?.has(open.line)) {
    const ln = sourceLines.get(open.line);
    text = ln.slice(open.col - 1 + 2, close.col - 1);
  } else {
    text = parts.map((p) => (p.t === 's' ? `'${p.v}'` : p.v)).join(' ');
  }
  return { text, end: j, pseudo: true };
}

/**
 * Tokenize a COBOL source and expand COPY statements.
 * @param {string} text
 * @param {object} opts { file, resolveCopybook(name) -> {path, text} | null, depth }
 * @returns {{ tokens, copybooks, format, diagnostics }}
 */
export function tokenizeSource(text, opts = {}) {
  const { file = '<memory>', resolveCopybook = () => null, depth = 0, stack = [] } = opts;
  const format = opts.format || detectFormat(text);
  const lines = codeLines(text, format);
  const rawLines = new Map(text.split(/\r?\n/).map((l, i) => [i + 1, l.replace(/\t/g, '    ')]));
  const base = tokenizeLines(lines, file);
  if (format === FIXED) for (const tk of base) if (tk.col <= 11) tk.a = true; // Area A
  const out = [];
  const copybooks = [];
  const diagnostics = [];

  for (let i = 0; i < base.length; i++) {
    const tk = base[i];
    if (!(tk.t === 'w' && tk.u === 'COPY')) { out.push(tk); continue; }
    const nameTok = base[i + 1];
    if (!nameTok || (nameTok.t !== 'w' && nameTok.t !== 's')) { out.push(tk); continue; }
    let j = i + 2;
    let lib = null;
    if (base[j] && base[j].t === 'w' && (base[j].u === 'OF' || base[j].u === 'IN')) { lib = base[j + 1]?.v; j += 2; }
    if (base[j] && base[j].t === 'w' && base[j].u === 'SUPPRESS') j++;
    const pairs = [];
    if (base[j] && base[j].t === 'w' && base[j].u === 'REPLACING') {
      j++;
      while (j < base.length && base[j].t !== '.') {
        let from;
        if (base[j].t === 'op' && base[j].v === '==') { from = pseudoText(base, j, rawLines); j = from.end + 1; }
        else if (base[j].t === 'w' && (base[j].u === 'LEADING' || base[j].u === 'TRAILING')) { j++; continue; }
        else { from = { text: base[j].t === 's' ? `'${base[j].v}'` : base[j].v, pseudo: false }; j++; }
        if (base[j] && base[j].t === 'w' && base[j].u === 'BY') j++;
        let to;
        if (base[j] && base[j].t === 'op' && base[j].v === '==') { to = pseudoText(base, j, rawLines); j = to.end + 1; }
        else if (base[j]) { to = { text: base[j].t === 's' ? `'${base[j].v}'` : base[j].v }; j++; }
        else to = { text: '' };
        pairs.push({ from, to });
      }
    }
    // skip to period terminating the COPY statement
    while (j < base.length && base[j].t !== '.') j++;
    const name = nameTok.t === 's' ? nameTok.v : nameTok.v;
    const entry = { name: name.toUpperCase(), line: tk.line, col: tk.col, endCol: nameTok.col + nameTok.len, file, lib, resolved: null };
    copybooks.push(entry);
    const resolved = resolveCopybook(name, lib);
    if (!resolved) {
      diagnostics.push({ severity: 'error', line: tk.line, col: nameTok.col, endCol: nameTok.col + nameTok.len, file, code: 'COPY_NOT_FOUND', message: `Copybook ${name} not found` });
    } else if (stack.includes(resolved.path) || depth > 12) {
      diagnostics.push({ severity: 'error', line: tk.line, col: tk.col, file, code: 'COPY_RECURSIVE', message: `Recursive COPY of ${name}` });
    } else {
      entry.resolved = resolved.path;
      const expandedText = pairs.length ? applyReplacing(resolved.text, pairs) : resolved.text;
      const sub = tokenizeSource(expandedText, {
        file: resolved.path, resolveCopybook, depth: depth + 1, stack: [...stack, resolved.path],
      });
      for (const st of sub.tokens) out.push({ ...st, via: st.via || { file, line: tk.line, copybook: entry.name } });
      for (const cb of sub.copybooks) copybooks.push({ ...cb, nested: true });
      diagnostics.push(...sub.diagnostics);
    }
    i = j; // skip the period too
  }
  return { tokens: out, copybooks, format, diagnostics };
}
