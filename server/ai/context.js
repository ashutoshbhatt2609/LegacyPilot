// Context engine: builds the project-aware context that accompanies each
// request (project map, active file, selection, the copybooks and data
// definitions the selection touches, callers/callees).
import { languageFor } from '../languages/index.js';

const MAX_FILE_CHARS = 60_000;

export function numbered(text, start = 1, end = null) {
  const lines = text.split('\n');
  const s = Math.max(1, start);
  const e = Math.min(lines.length, end || lines.length);
  const width = String(e).length;
  const out = [];
  for (let i = s; i <= e; i++) out.push(`${String(i).padStart(width, ' ')}| ${lines[i - 1]}`);
  return out.join('\n');
}

export function projectMap(ws) {
  const files = ws.list();
  const lines = files.map((f) => `- ${f.path} (${f.language || 'data'}${f.kind && f.kind !== 'data' ? `, ${f.kind}` : ''}, ${f.lines} lines)`);
  const graph = ws.graph();
  const calls = graph.edges.filter((e) => e.kind === 'calls').map((e) => `${e.from.split(':')[1]} -> ${e.to.split(':')[1]}`);
  const includes = graph.edges.filter((e) => e.kind === 'includes').map((e) => `${e.from.split(':')[1]} copies ${e.to.split(':')[1]}`);
  return [
    `Project files (${files.length}):`, ...lines,
    calls.length ? `Calls: ${calls.join('; ')}` : '',
    includes.length ? `Copybook usage: ${includes.join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

/** Context block for a request about an open file and optional selection. */
export function editorContext(ws, { file, selection = null, cursorLine = null } = {}) {
  const parts = [];
  if (!file || !ws.has(file)) return '';
  const lang = languageFor(file);
  const text = ws.read(file);
  const total = text.split('\n').length;
  parts.push(`<active_file path="${file}" language="${lang?.id || 'text'}" lines="${total}">`);
  if (text.length <= MAX_FILE_CHARS) parts.push(numbered(text));
  else {
    const center = selection?.start || cursorLine || 1;
    parts.push(numbered(text, Math.max(1, center - 250), center + 250));
    parts.push(`[file truncated: showing lines around ${center}; use read_file for other parts]`);
  }
  parts.push('</active_file>');
  if (selection && selection.start && selection.end) {
    parts.push(`<selection path="${file}" lines="${selection.start}-${selection.end}">\n${numbered(text, selection.start, selection.end)}\n</selection>`);
  }
  if (lang) {
    try {
      const facts = lang.facts(ws, file, selection ? { start: selection.start, end: selection.end } : null);
      parts.push(`<analysis path="${file}">\n${JSON.stringify(facts, null, 1).slice(0, 12_000)}\n</analysis>`);
    } catch { /* analysis is best effort */ }
    // definitions the file depends on (copybooks) in full, they are usually short
    try {
      const m = ws.model(file);
      for (const inc of (m.deps.includes || []).slice(0, 6)) {
        const t = ws.read(inc);
        if (t.length < 12_000) parts.push(`<copybook path="${inc}">\n${numbered(t)}\n</copybook>`);
      }
    } catch { /* skip */ }
  }
  return parts.join('\n');
}

export function diagnosticsSummary(diags, max = 25) {
  const important = diags.filter((d) => d.severity === 'error' || d.severity === 'warning');
  if (!important.length) return 'No errors or warnings.';
  return important.slice(0, max).map((d) => `${d.severity.toUpperCase()} ${d.file || ''}:${d.line}:${d.col} ${d.code} ${d.message}`).join('\n');
}
