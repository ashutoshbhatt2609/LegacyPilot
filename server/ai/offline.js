// Deterministic explanations built from static analysis. Used when Claude
// is not connected, so the assistant stays useful without an API key.
import { languageFor } from '../languages/index.js';

const code = (s) => `\`${s}\``;

/** Comment lines written before the PROCEDURE DIVISION (program header notes). */
function cobolHeaderNotes(text) {
  const out = [];
  for (const l of text.split('\n')) {
    const comment = l.length > 6 && (l[6] === '*' || l[6] === '/');
    if (!comment && /PROCEDURE\s+DIVISION/i.test(l)) break;
    if (!comment) continue;
    const body = l.slice(7, 72).replace(/\*\s*$/, '').trimEnd();
    if (body.replace(/[\s*=-]/g, '')) out.push(body.replace(/^ /, ''));
  }
  return out;
}

function riskNotes(diags) {
  const seen = new Set();
  const out = [];
  for (const d of diags) {
    if (d.severity === 'error' || seen.has(d.code)) continue;
    seen.add(d.code);
    out.push(`- ${d.message} (line ${d.line})`);
  }
  return out.slice(0, 8);
}

function explainCobol(ws, rel, f, range, diags) {
  const scope = range ? ` · lines ${range.start}-${range.end}` : '';
  if (f.kind === 'copybook') {
    const lines = [`**${f.name}** · copybook${scope}`];
    for (const r of f.records) lines.push(`- ${code(r.name)}: ${r.size} bytes, ${r.fields} fields`);
    lines.push(f.includedBy.length ? `Included by ${f.includedBy.map(code).join(', ')}. Changing it affects every one of them.` : 'No program in this project includes it.');
    return lines.join('\n\n');
  }
  const out = [`**${f.name}** · ${f.kind === 'subprogram' ? 'subprogram (called with USING)' : 'main program'} · ${code(rel)}${scope}`];
  const notes = cobolHeaderNotes(ws.read(rel));
  if (notes.length && !range) out.push(`**Documented in the source**\n\n\`\`\`text\n${notes.join('\n')}\n\`\`\``);
  if (f.interface.params.length) {
    out.push(`**Interface**\n\n- Parameters: ${f.interface.params.map((p) => `${code(p.name)} (${p.size} bytes)`).join(', ')}`
      + (f.interface.inputs.length ? `\n- Reads: ${f.interface.inputs.slice(0, 12).map(code).join(', ')}${f.interface.inputs.length > 12 ? ' …' : ''}` : '')
      + (f.interface.outputs.length ? `\n- Sets: ${f.interface.outputs.slice(0, 12).map(code).join(', ')}${f.interface.outputs.length > 12 ? ' …' : ''}` : ''));
  }
  const rel8 = [];
  if (f.callers.length) rel8.push(`Called by ${f.callers.map(code).join(', ')}`);
  if (f.calls.length) rel8.push(`Calls ${f.calls.map(code).join(', ')}`);
  if (f.copybooks.length) rel8.push(`Copybooks ${f.copybooks.map((c) => code(c.name)).join(', ')}`);
  if (f.files.length) rel8.push(`Files ${f.files.map((x) => `${code(x.name)} → ${x.assign}`).join(', ')}`);
  if (rel8.length) out.push(`**Connections**\n\n${rel8.map((x) => `- ${x}`).join('\n')}`);
  if (f.paragraphs.length) {
    const rows = f.paragraphs.map((p) => {
      const what = [];
      if (p.conditions.length) what.push(`decides on ${p.conditions.slice(0, 3).map(code).join(', ')}`);
      if (p.computations.length) what.push(`computes ${p.computations.slice(0, 2).map(code).join(', ')}`);
      if (p.performs.length) what.push(`performs ${p.performs.slice(0, 3).map(code).join(', ')}`);
      if (p.calls.length) what.push(`calls ${p.calls.map(code).join(', ')}`);
      if (p.io.length) what.push(`does ${p.io.slice(0, 3).join(', ')}`);
      if (p.writes.length) what.push(`sets ${p.writes.slice(0, 5).map(code).join(', ')}${p.writes.length > 5 ? ' …' : ''}`);
      return `1. ${code(p.name)} (${rel}:${p.line})${what.length ? ` ${what.join('; ')}.` : '.'}`;
    });
    out.push(`**Paragraphs**\n\n${rows.join('\n')}`);
  }
  const truncating = f.paragraphs.flatMap((p) => p.computations.filter((c) => /=/.test(c) && !/ROUNDED/.test(c)).map((c) => `- ${code(c)} in ${code(p.name)} truncates extra decimals (no ROUNDED).`));
  const risks = [...truncating.slice(0, 4), ...riskNotes(diags)];
  if (risks.length) out.push(`**Things to watch**\n\n${risks.join('\n')}`);
  return out.join('\n\n');
}

function explainFortran(ws, rel, f, range, diags) {
  const scope = range ? ` · lines ${range.start}-${range.end}` : '';
  const out = [`**${f.name}** · FORTRAN ${f.form === 'fixed' ? 'fixed form' : 'free form'} ${f.kind}${scope}`];
  for (const u of f.units) {
    const parts = [`**${u.kind.toUpperCase()} ${u.name}** (${rel}:${u.line})`];
    if (u.doc) parts.push(`\`\`\`text\n${u.doc}\n\`\`\``);
    if (u.args.length) parts.push(`Arguments: ${u.args.map((a) => `${code(a.name)} ${a.type}${a.intent ? `, INTENT(${a.intent})` : ''}`).join('; ')}`);
    const links = [];
    if (u.calls.length) links.push(`calls ${u.calls.map(code).join(', ')}`);
    if (u.uses.length) links.push(`uses module ${u.uses.map(code).join(', ')}`);
    if (u.commons.length) links.push(`shares COMMON ${u.commons.map(code).join(', ')}`);
    if (u.conditions.length) links.push(`decides on ${u.conditions.slice(0, 3).map(code).join(', ')}`);
    if (u.gotos) links.push(`${u.gotos} GO TO ${u.gotos === 1 ? 'jump' : 'jumps'}`);
    if (links.length) parts.push(`It ${links.join('; ')}.`);
    out.push(parts.join('\n\n'));
  }
  if (f.callers.length) out.push(`**Callers**\n\n${f.callers.map((c) => `- ${code(c)}`).join('\n')}`);
  const risks = riskNotes(diags);
  if (risks.length) out.push(`**Things to watch**\n\n${risks.join('\n')}`);
  return out.join('\n\n');
}

/** Plugin languages without their own offline explanation: their facts and diagnostics. */
function explainGeneric(rel, lang, facts, diags) {
  const out = [`**${rel}** · ${lang.name}`];
  const rows = Object.entries(facts || {}).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length)).slice(0, 12);
  if (rows.length) out.push(rows.map(([k, v]) => `- **${k}**: ${typeof v === 'object' ? code(JSON.stringify(v).slice(0, 240)) : v}`).join('\n'));
  if (diags.length) out.push(`**Things to watch**\n\n${diags.slice(0, 10).map((d) => `- ${rel}:${d.line} ${d.message}`).join('\n')}`);
  return out.join('\n\n');
}

/** Markdown explanation of a file (or a line range) from static analysis only. */
export async function explainOffline(ws, rel, range = null) {
  const lang = languageFor(rel);
  if (!lang || !ws.has(rel)) return `There is no analysis for ${code(rel)}: it is not a source file of a supported language in this project.`;
  const facts = lang.facts(ws, rel, range);
  let diags = [];
  try { diags = await lang.diagnostics(ws, rel); } catch { /* analysis only */ }
  if (range) diags = diags.filter((d) => d.line >= range.start && d.line <= range.end);
  const body = lang.id === 'cobol' ? explainCobol(ws, rel, facts, range, diags)
    : lang.id === 'fortran' ? explainFortran(ws, rel, facts, range, diags)
      : lang.explainOffline ? lang.explainOffline(ws, rel, facts, range, diags) : explainGeneric(rel, lang, facts, diags);
  return `${body}\n\n_Built from static analysis. Connect Claude for a narrative explanation of the business rules._`;
}
