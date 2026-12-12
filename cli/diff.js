// Line diff (common prefix/suffix trimmed, LCS on the rest) and unified
// hunks, used to show proposed changes in the terminal.

const MAX_CELLS = 4_000_000;

function lcs(A, B) {
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A[i++]]);
    else out.push(['+', B[j++]]);
  }
  while (i < n) out.push(['-', A[i++]]);
  while (j < m) out.push(['+', B[j++]]);
  return out;
}

/** Operations { t: ' ' | '-' | '+', s: line, a: old line no, b: new line no }. */
export function lineDiff(before, after) {
  const a = String(before).replace(/\r\n/g, '\n').split('\n');
  const b = String(after).replace(/\r\n/g, '\n').split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const mid = A.length * B.length > MAX_CELLS ? [...A.map((s) => ['-', s]), ...B.map((s) => ['+', s])] : lcs(A, B);
  const ops = [];
  let ai = 0;
  let bi = 0;
  for (let k = 0; k < pre; k++) ops.push({ t: ' ', s: a[k], a: ++ai, b: ++bi });
  for (const [t, s] of mid) {
    if (t === ' ') ops.push({ t, s, a: ++ai, b: ++bi });
    else if (t === '-') ops.push({ t, s, a: ++ai, b: bi });
    else ops.push({ t, s, a: ai, b: ++bi });
  }
  for (let k = a.length - suf; k < a.length; k++) ops.push({ t: ' ', s: a[k], a: ++ai, b: ++bi });
  return ops;
}

export function hunks(ops, context = 3) {
  const changed = [];
  ops.forEach((o, k) => { if (o.t !== ' ') changed.push(k); });
  if (!changed.length) return [];
  const groups = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (const k of changed.slice(1)) {
    if (k - context <= end + 1) end = Math.min(ops.length - 1, k + context);
    else { groups.push([start, end]); start = Math.max(0, k - context); end = Math.min(ops.length - 1, k + context); }
  }
  groups.push([start, end]);
  return groups.map(([s, e]) => {
    const lines = ops.slice(s, e + 1);
    const olds = lines.filter((o) => o.t !== '+');
    const news = lines.filter((o) => o.t !== '-');
    return {
      aStart: olds.length ? olds[0].a : lines[0].a, aLen: olds.length,
      bStart: news.length ? news[0].b : lines[0].b, bLen: news.length,
      lines,
    };
  });
}

export function diffStats(ops) {
  return { added: ops.filter((o) => o.t === '+').length, removed: ops.filter((o) => o.t === '-').length };
}

/** Unified diff text (patch-compatible); `paint` colours each line when given. */
export function unified(file, before, after, { context = 3, paint = null } = {}) {
  const p = paint || { head: (s) => s, hunk: (s) => s, del: (s) => s, add: (s) => s, ctx: (s) => s };
  const out = [p.head(`--- a/${file}`), p.head(`+++ b/${file}`)];
  for (const h of hunks(lineDiff(before, after), context)) {
    out.push(p.hunk(`@@ -${h.aStart},${h.aLen} +${h.bStart},${h.bLen} @@`));
    for (const o of h.lines) out.push(o.t === '-' ? p.del(`-${o.s}`) : o.t === '+' ? p.add(`+${o.s}`) : p.ctx(` ${o.s}`));
  }
  return out.join('\n');
}
