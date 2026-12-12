// Edit pipeline: SEARCH/REPLACE hunks -> deterministic clean-up -> static
// and compiler validation (diffed against the original) -> behaviour
// equivalence on generated boundary cases -> impact analysis -> proposal.
import { languageFor } from '../languages/index.js';
import { safeRel } from '../workspace.js';

export function applyHunks(original, edits) {
  let text = original.replace(/\r\n/g, '\n');
  for (let i = 0; i < edits.length; i++) {
    const search = String(edits[i].search ?? '').replace(/\r\n/g, '\n');
    const replace = String(edits[i].replace ?? '').replace(/\r\n/g, '\n');
    if (!search.trim()) return { error: `Edit ${i + 1}: SEARCH is empty. Copy the exact lines to replace from the current file.` };
    const first = text.indexOf(search);
    if (first >= 0) {
      if (text.indexOf(search, first + 1) >= 0) return { error: `Edit ${i + 1}: SEARCH matches more than one place. Include more surrounding lines so it is unique.` };
      text = text.slice(0, first) + replace + text.slice(first + search.length);
      continue;
    }
    // tolerant match: same lines ignoring trailing whitespace
    const lines = text.split('\n');
    const want = search.replace(/\n$/, '').split('\n').map((l) => l.replace(/\s+$/, ''));
    const hits = [];
    for (let s = 0; s + want.length <= lines.length; s++) {
      let ok = true;
      for (let k = 0; k < want.length; k++) if (lines[s + k].replace(/\s+$/, '') !== want[k]) { ok = false; break; }
      if (ok) hits.push(s);
    }
    if (hits.length !== 1) return { error: hits.length ? `Edit ${i + 1}: SEARCH matches ${hits.length} places. Include more context.` : `Edit ${i + 1}: SEARCH text was not found in the current file. Re-read the file and copy the lines exactly (including leading spaces).` };
    const rep = replace.replace(/\n$/, '').split('\n');
    lines.splice(hits[0], want.length, ...(replace === '' ? [] : rep));
    text = lines.join('\n');
  }
  return { text };
}

const diagKey = (d) => `${d.code}|${d.message}`;

function newDiagnostics(before, after) {
  const counts = new Map();
  for (const d of before) counts.set(diagKey(d), (counts.get(diagKey(d)) || 0) + 1);
  const fresh = [];
  for (const d of after) {
    const k = diagKey(d);
    const n = counts.get(k) || 0;
    if (n > 0) counts.set(k, n - 1); else fresh.push(d);
  }
  return fresh;
}

/** Full validation of a candidate text for one file. */
export async function validateCandidate(ws, file, originalText, candidateText, { behaviour = true } = {}) {
  const lang = languageFor(file);
  const result = { file, language: lang?.id || null, syntax: null, behaviour: null, impact: { direct: [], transitive: [] }, notes: [] };
  if (!lang) { result.syntax = { ok: true, newErrors: [], newWarnings: [], resolved: 0 }; return result; }
  const before = originalText ? await lang.validateText(ws, file, originalText) : [];
  const after = await lang.validateText(ws, file, candidateText);
  const fresh = newDiagnostics(before, after);
  const resolved = newDiagnostics(after, before).filter((d) => d.severity === 'error' || d.severity === 'warning');
  result.syntax = {
    ok: !fresh.some((d) => d.severity === 'error'),
    newErrors: fresh.filter((d) => d.severity === 'error').slice(0, 20),
    newWarnings: fresh.filter((d) => d.severity === 'warning').slice(0, 20),
    resolved: resolved.length,
    compiler: after.some((d) => d.source === 'gfortran') || before.some((d) => d.source === 'gfortran') ? 'gfortran' : null,
  };
  try { if (ws.has(file)) result.impact = ws.impact(file); } catch { /* new file */ }
  if (behaviour && result.syntax.ok && originalText && ws.has(file)) {
    try {
      result.behaviour = await lang.equivalence(ws, file, candidateText);
    } catch (e) {
      result.behaviour = { equivalent: null, error: `Behaviour check could not run: ${e.message}` };
    }
  }
  return result;
}

export function validationReport(v, intent) {
  const lines = [];
  if (!v.syntax.ok) {
    lines.push(`SYNTAX: the edit introduces ${v.syntax.newErrors.length} error(s):`);
    for (const d of v.syntax.newErrors) lines.push(`- line ${d.line}:${d.col} ${d.code}: ${d.message}`);
  } else lines.push(`SYNTAX: ok${v.syntax.compiler ? ` (checked with ${v.syntax.compiler})` : ''}${v.syntax.resolved ? `; resolves ${v.syntax.resolved} existing issue(s)` : ''}.`);
  for (const d of v.syntax.newWarnings || []) lines.push(`WARNING line ${d.line}: ${d.code}: ${d.message}`);
  const b = v.behaviour;
  if (b) {
    if (b.error && b.equivalent !== true) lines.push(`BEHAVIOUR: ${b.error}`);
    else if (b.equivalent === true) lines.push(`BEHAVIOUR: identical results on all ${b.total} generated cases.`);
    else if (b.equivalent === false) {
      lines.push(`BEHAVIOUR: results differ in ${b.mismatches.length} of ${b.total} cases${intent === 'refactor' ? ' although intent is "refactor"' : ''}:`);
      for (const m of b.mismatches.slice(0, 8)) lines.push(`- ${m.program ? `${m.program} ` : ''}${m.id} ${m.title}: ${m.diffs.slice(0, 3).map((d) => `${d.field} ${d.expected} -> ${d.actual}`).join('; ')}`);
    }
  }
  if (v.impact.direct.length) lines.push(`IMPACT: also affects ${v.impact.direct.join(', ')}${v.impact.transitive.length ? ` (and indirectly ${v.impact.transitive.join(', ')})` : ''}.`);
  return lines.join('\n');
}

export function needsCorrection(v, intent) {
  if (!v.syntax.ok) return true;
  if (intent === 'refactor' && v.behaviour && v.behaviour.equivalent === false) return true;
  return false;
}

/** Tool definition for the agent. */
export function proposeEditTool({ ws, db, user, project, chatId, onProposal }) {
  const created = [];
  return {
    created,
    tool: {
      name: 'propose_edit',
      description: 'Propose a change to one file for the developer to review as a diff. Provide exact SEARCH snippets from the current file and their REPLACE text, or new_file_content to create a new file. The result reports syntax/compile validation, behaviour equivalence on generated test cases, and impacted files. Call again with corrections if validation fails.',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Project-relative path, e.g. cobol/src/INTCALC.cbl' },
          summary: { type: 'string', description: 'One or two sentences describing the change for the reviewer' },
          intent: { type: 'string', enum: ['refactor', 'behavior_change', 'fix', 'new_code'] },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: { search: { type: 'string', description: 'Exact lines copied from the current file' }, replace: { type: 'string' } },
              required: ['search', 'replace'],
            },
          },
          new_file_content: { type: 'string', description: 'Full content when creating a new file (omit edits)' },
        },
        required: ['path', 'summary', 'intent'],
      },
      validate(input) {
        if (!input || typeof input !== 'object') return 'input must be an object';
        if (typeof input.path !== 'string' || !input.path) return 'path is required';
        if (typeof input.summary !== 'string') return 'summary is required';
        if (!['refactor', 'behavior_change', 'fix', 'new_code'].includes(input.intent)) return 'intent must be refactor, behavior_change, fix or new_code';
        if (input.edits !== undefined && (!Array.isArray(input.edits) || input.edits.some((e) => typeof e?.search !== 'string' || typeof e?.replace !== 'string'))) return 'edits must be an array of {search, replace} strings';
        if (!input.edits?.length && typeof input.new_file_content !== 'string') return 'provide edits or new_file_content';
        return null;
      },
      async run(input) {
        let rel;
        try { rel = safeRel(input.path); } catch (e) { return { isError: true, content: e.message }; }
        const exists = ws.has(rel);
        const lang = languageFor(rel);
        let original = '';
        let candidate;
        if (exists) {
          original = ws.read(rel);
          if (!input.edits?.length) return { isError: true, content: `${rel} already exists; use edits with SEARCH/REPLACE instead of new_file_content.` };
          const applied = applyHunks(original, input.edits);
          if (applied.error) return { isError: true, content: applied.error };
          candidate = applied.text;
        } else {
          if (typeof input.new_file_content !== 'string') return { isError: true, content: `${rel} does not exist. Use new_file_content to create it, or check the path with list_files.` };
          candidate = input.new_file_content;
        }
        let notes = [];
        if (lang?.normalizeEdit) { const n = lang.normalizeEdit(candidate, rel, original); candidate = n.text; notes = n.notes; }
        if (candidate === original) return { isError: true, content: 'The edit does not change the file.' };
        const v = await validateCandidate(ws, rel, original, candidate);
        v.notes = notes;
        // a newer proposal for the same file in this turn supersedes the previous one
        for (const p of created.filter((x) => x.file === rel && x.status === 'pending')) { db.updateProposal(p.id, { status: 'superseded' }); p.status = 'superseded'; onProposal?.({ ...p, status: 'superseded' }); }
        const proposal = db.createProposal({ userId: user.id, projectId: project.id, chatId, file: rel, baseHash: exists ? ws.hash(rel) : 'new', original, proposed: candidate, summary: input.summary.slice(0, 600), intent: input.intent, validation: v });
        const entry = { id: proposal.id, file: rel, summary: proposal.summary, intent: proposal.intent, status: 'pending', validation: v };
        created.push(entry);
        onProposal?.(entry);
        db.audit(user.id, project.id, 'proposal_create', { id: proposal.id, file: rel, intent: input.intent, syntaxOk: v.syntax.ok, equivalent: v.behaviour?.equivalent ?? null });
        const report = validationReport(v, input.intent);
        const fix = needsCorrection(v, input.intent);
        return {
          isError: fix,
          content: `${fix ? 'VALIDATION FAILED - correct the edit with another propose_edit call.' : `Proposal ${proposal.id} is ready for the developer to review.`}\n${report}${notes.length ? `\nNORMALIZED: ${notes.slice(0, 5).join('; ')}` : ''}`,
        };
      },
    },
  };
}
