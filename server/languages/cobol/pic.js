// PICTURE clause analysis: category, digits, scale, storage size.

export function expandPic(pic) {
  let out = '';
  const s = pic.toUpperCase();
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (s[i + 1] === '(') {
      const close = s.indexOf(')', i + 2);
      const n = parseInt(s.slice(i + 2, close), 10);
      if (close > 0 && Number.isFinite(n) && n > 0 && n < 100000) {
        out += c.repeat(n);
        i = close;
        continue;
      }
    }
    out += c;
  }
  return out;
}

export function normalizeUsage(u) {
  if (!u) return 'display';
  const x = u.toUpperCase();
  if (x === 'COMP-3' || x === 'COMPUTATIONAL-3' || x === 'PACKED-DECIMAL') return 'packed';
  if (x === 'COMP' || x === 'COMPUTATIONAL' || x === 'COMP-4' || x === 'COMPUTATIONAL-4' || x === 'BINARY'
    || x === 'COMP-5' || x === 'COMPUTATIONAL-5' || x.startsWith('BINARY-')) return 'binary';
  if (x === 'COMP-1' || x === 'COMPUTATIONAL-1' || x === 'FLOAT-SHORT') return 'float4';
  if (x === 'COMP-2' || x === 'COMPUTATIONAL-2' || x === 'FLOAT-LONG') return 'float8';
  if (x === 'INDEX') return 'index';
  if (x === 'POINTER' || x === 'PROGRAM-POINTER') return 'pointer';
  return 'display';
}

/**
 * @returns {{category, digits, scale, signed, size, displayLength, mask}}
 * category: alphanumeric | alphabetic | numeric | numeric-edited | alphanumeric-edited
 */
export function analyzePic(pic, usage = 'display', sign = null) {
  const ex = expandPic(pic || '');
  const set = new Set(ex.replace(/CR|DB/g, '').split(''));
  const only = (chars) => [...set].every((c) => chars.includes(c));
  let category;
  if (ex.length === 0) category = usage === 'display' ? 'alphanumeric' : 'numeric';
  else if (only('AB')) category = 'alphabetic';
  else if (set.has('X') || (set.has('A') && set.has('9'))) category = (only('XAB09/') && (set.has('B') || set.has('0') || set.has('/'))) ? 'alphanumeric-edited' : 'alphanumeric';
  else if (only('9SVP')) category = 'numeric';
  else category = 'numeric-edited';

  let digits = 0;
  let scale = 0;
  let signed = false;
  if (category === 'numeric') {
    signed = ex.includes('S');
    const body = ex.replace('S', '');
    const v = body.indexOf('V');
    const intPart = v >= 0 ? body.slice(0, v) : body;
    const fracPart = v >= 0 ? body.slice(v + 1) : '';
    digits = (intPart.match(/[9P]/g) || []).length + (fracPart.match(/[9P]/g) || []).length;
    scale = (fracPart.match(/9/g) || []).length;
    // leading P's in fraction-only pictures increase scale; trailing P's scale down (rare)
    const pTrail = (intPart.match(/P+$/) || [''])[0].length;
    if (pTrail) scale = -pTrail;
  } else if (category === 'numeric-edited') {
    const m = editInfo(ex);
    digits = m.intDigits + m.fracDigits;
    scale = m.fracDigits;
    signed = m.hasSign;
  }

  let size;
  let displayLength;
  if (category === 'numeric') {
    displayLength = digits + (sign?.separate ? 1 : 0);
    if (usage === 'packed') size = Math.floor(digits / 2) + 1;
    else if (usage === 'binary') size = digits <= 4 ? 2 : digits <= 9 ? 4 : 8;
    else if (usage === 'float4') size = 4;
    else if (usage === 'float8') size = 8;
    else size = displayLength;
  } else if (category === 'numeric-edited') {
    size = ex.replace(/V/g, '').length;
    displayLength = size;
  } else {
    size = ex.replace(/V/g, '').length;
    displayLength = size;
  }
  if (!pic) {
    if (usage === 'float4') size = 4;
    else if (usage === 'float8') size = 8;
    else if (usage === 'index') size = 4;
    else if (usage === 'pointer') size = 8;
    if (['float4', 'float8', 'index', 'pointer'].includes(usage)) { category = 'numeric'; digits = 18; displayLength = 18; }
  }
  return { category, digits, scale, signed, size, displayLength, expanded: ex };
}

/** Analyze an expanded numeric-edited picture. */
export function editInfo(ex) {
  const s = ex;
  let point = s.indexOf('.');
  const vpos = s.indexOf('V');
  if (point < 0 && vpos >= 0) point = vpos;
  const floatChar = (() => {
    for (const fc of ['$', '+', '-']) {
      const first = s.indexOf(fc);
      if (first >= 0 && s[first + 1] === fc) return fc;
    }
    return null;
  })();
  let intDigits = 0;
  let fracDigits = 0;
  let seenFloatFirst = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    let isDigit = c === '9' || c === 'Z' || c === '*';
    if (floatChar && c === floatChar) {
      if (!seenFloatFirst) seenFloatFirst = true;
      else isDigit = true;
    }
    if (!isDigit) continue;
    if (point >= 0 && i > point) fracDigits++;
    else intDigits++;
  }
  const hasSign = s.includes('+') || s.includes('-') || s.includes('CR') || s.includes('DB');
  return { intDigits, fracDigits, floatChar, point, hasSign };
}

export function describePic(item) {
  if (item.level === 88) return 'condition';
  if (!item.pic && item.children?.length) return 'group';
  const usage = item.usage && item.usage !== 'display' ? ` ${item.usageRaw || item.usage}` : '';
  return `${item.pic || ''}${usage}`.trim();
}
