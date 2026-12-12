// Terminal output: colours (off for pipes, NO_COLOR and --no-color), a
// progress line on stderr, and a small Markdown renderer for assistant answers.

let enabled = false;
export function setColor(on) { enabled = !!on; }
export function colorDefault(stream = process.stdout) {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return !!stream.isTTY && process.env.TERM !== 'dumb';
}

const sgr = (open, close) => (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
export const c = {
  bold: sgr(1, 22), dim: sgr(2, 22), italic: sgr(3, 23), underline: sgr(4, 24),
  red: sgr(31, 39), green: sgr(32, 39), yellow: sgr(33, 39), blue: sgr(34, 39), magenta: sgr(35, 39), cyan: sgr(36, 39), gray: sgr(90, 39),
};

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
export const width = (s) => [...stripAnsi(s)].length;
export const pad = (s, n) => `${s}${' '.repeat(Math.max(0, n - width(s)))}`;
export const columns = () => Math.max(40, Math.min(process.stdout.columns || 100, 120));

export const mark = {
  ok: () => c.green('✓'), bad: () => c.red('✗'), warn: () => c.yellow('!'), info: () => c.blue('i'),
};

/** One-line progress indicator on stderr; only drawn on a terminal. */
export function createStatus(stream = process.stderr) {
  const live = !!stream.isTTY;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let text = '';
  let timer = null;
  let frame = 0;
  let shown = false;
  const draw = () => {
    if (!text) return;
    const room = (stream.columns || 80) - 3;
    const t = text.length > room ? `${text.slice(0, room - 1)}…` : text;
    stream.write(`\r\x1b[2K${c.cyan(frames[frame = (frame + 1) % frames.length])} ${c.dim(t)}`);
    shown = true;
  };
  const hide = () => { if (shown) { stream.write('\r\x1b[2K'); shown = false; } };
  return {
    set(t) {
      text = t;
      if (!live) return;
      if (!timer) { timer = setInterval(draw, 90); timer.unref?.(); }
      draw();
    },
    /** Erase the line before other output is written; it is redrawn on the next tick. */
    hide,
    clear() { if (timer) { clearInterval(timer); timer = null; } hide(); text = ''; },
  };
}

// ----- Markdown -------------------------------------------------------------------------------

function inline(s) {
  const codes = [];
  let t = String(s).replace(/`([^`]+)`/g, (_, x) => { codes.push(x); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\*\*([^*]+)\*\*/g, (_, x) => c.bold(x));
  t = t.replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,;:!?]|$)/g, (_, p, x) => p + c.italic(x));
  t = t.replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:!?]|$)/g, (_, p, x) => p + c.italic(x));
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => (label === url ? c.underline(url) : `${label} ${c.dim(`(${url})`)}`));
  t = t.replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1');
  // eslint-disable-next-line no-control-regex
  return t.replace(/\u0000(\d+)\u0000/g, (_, n) => c.cyan(codes[Number(n)]));
}

function wrap(text, max, first = '', rest = first) {
  const words = text.split(/ +/).filter((w) => w.length);
  const lines = [];
  let cur = first;
  let curW = width(first);
  let empty = true;
  for (const w of words) {
    const ww = width(w);
    if (!empty && curW + 1 + ww > max) {
      lines.push(cur);
      cur = rest + w;
      curW = width(rest) + ww;
      continue;
    }
    cur += (empty ? '' : ' ') + w;
    curW += (empty ? 0 : 1) + ww;
    empty = false;
  }
  lines.push(cur);
  return lines;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && s[k + 1] === '|') { cur += '\\|'; k++; continue; }
    if (s[k] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[k];
  }
  cells.push(cur.trim());
  return cells;
}

/** Aligned columns when they fit, otherwise one block per row. */
export function table(head, rows, max = columns(), { indent = '  ' } = {}) {
  const n = Math.max(head.length, ...rows.map((r) => r.length));
  const all = [head, ...rows];
  const widths = Array.from({ length: n }, (_, k) => Math.max(...all.map((r) => width(r[k] ?? ''))));
  const total = indent.length + widths.reduce((a, b) => a + b, 0) + (n - 1) * 2;
  if (total <= max) {
    const line = (r, style = (x) => x) => (indent + r.map((x, k) => (k === n - 1 ? style(x ?? '') : style(pad(x ?? '', widths[k])))).join('  ')).replace(/\s+$/, '');
    return [line(head.map((x) => stripAnsi(x)), c.bold), c.dim(indent + widths.map((w) => '─'.repeat(w)).join('  ')), ...rows.map((r) => line(r))];
  }
  const out = [];
  for (const r of rows) {
    out.push(...wrap(c.bold(stripAnsi(r[0] ?? '')), max, indent));
    for (let k = 1; k < n; k++) if (r[k]) out.push(...wrap(`${c.dim(`${stripAnsi(head[k] ?? '')}:`)} ${r[k]}`, max, `${indent}  `, `${indent}    `));
  }
  return out;
}

const BLOCK_START = /^\s*(```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/;

export function renderMarkdown(md, max = columns()) {
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  const blank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      blank();
      if (fence[2] && fence[2] !== 'text') out.push(c.dim(`  ${fence[2]}`));
      for (const b of body) out.push(`  ${fence[2] === 'text' ? b : c.cyan(b)}`);
      out.push('');
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      const head = splitRow(line).map(inline);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(splitRow(lines[i++]).map(inline));
      blank();
      out.push(...table(head, rows, max), '');
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) { blank(); out.push(c.bold(inline(heading[2]))); i++; continue; }
    if (!line.trim()) { blank(); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(c.dim('─'.repeat(Math.min(max, 40)))); i++; continue; }
    if (/^\s*>/.test(line)) {
      let text = '';
      while (i < lines.length && /^\s*>/.test(lines[i])) text += ` ${lines[i++].replace(/^\s*>\s?/, '')}`;
      out.push(...wrap(c.dim(inline(text.trim())), max, c.dim('│ ')));
      continue;
    }
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      const depth = Math.floor(item[1].length / 2) * 2;
      const bullet = /\d/.test(item[2]) ? item[2] : '•';
      let text = item[3];
      i++;
      while (i < lines.length && lines[i].trim() && /^\s+/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) text += ` ${lines[i++].trim()}`;
      out.push(...wrap(inline(text), max, `${' '.repeat(depth)}${bullet} `, ' '.repeat(depth + bullet.length + 1)));
      continue;
    }
    let para = line.trim();
    i++;
    while (i < lines.length && lines[i].trim() && !BLOCK_START.test(lines[i])) para += ` ${lines[i++].trim()}`;
    out.push(...wrap(inline(para), max));
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** Renders streamed Markdown block by block (a block ends at a blank line outside a code fence). */
export function markdownStream(write, max = columns()) {
  let buf = '';
  let wrote = false;
  const emit = (text) => {
    const r = renderMarkdown(text, max);
    if (!r) return;
    write(`${wrote ? '\n' : ''}${r}\n`);
    wrote = true;
  };
  return {
    push(delta) {
      buf += delta;
      const lines = buf.split('\n');
      let inFence = false;
      let cut = -1;
      for (let k = 0; k < lines.length - 1; k++) {
        if (/^\s*(```|~~~)/.test(lines[k])) inFence = !inFence;
        else if (!inFence && !lines[k].trim()) cut = k;
      }
      if (cut < 0) return;
      emit(lines.slice(0, cut).join('\n'));
      buf = lines.slice(cut + 1).join('\n');
    },
    end() { if (buf.trim()) emit(buf); buf = ''; return wrote; },
  };
}
