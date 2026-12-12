// Pure helpers shared by the web UI and the command line (no DOM access):
// model display names and the validation summary shown for every change.

const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;

/** 'claude-opus-5-5' -> 'Opus 5.5' */
export function modelName(id = '') {
  const g = id.match(/^gemini-([\d.]+)-(.+)$/);
  if (g) return `Gemini ${g[1]} ${g[2].split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('-').replace(/-(?!Lite)/g, ' ')}`;
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** The provider's name ("Claude" or "Gemini") from a status object. */
export const aiName = (ai) => ai?.name || 'Claude';

/** Provider and model for display, e.g. "Claude Opus 5.5" or "Gemini 4 Hydrogen". */
export function aiLabel(ai) {
  const m = modelName(ai?.model || '');
  return m.startsWith('Gemini') ? m : `${aiName(ai)} ${m}`;
}

/** What the server admin does to connect the provider. */
export const aiSetup = (ai) => (ai?.provider === 'gemini' ? 'set GEMINI_API_KEY' : 'run ant auth login or set ANTHROPIC_API_KEY');

/** Rows of [level, icon, text] where level is ok, warn, bad or info. */
export function validationChecks(v, intent) {
  const out = [];
  if (!v) return out;
  const s = v.syntax || {};
  if (s.ok === false) out.push(['bad', 'circle-x', `Introduces ${plural(s.newErrors.length, 'error')}: ${s.newErrors.slice(0, 2).map((d) => `line ${d.line} ${d.message}`).join('; ')}`]);
  else if (s.ok) out.push(['ok', 'circle-check', `${s.compiler ? `Compiles cleanly with ${s.compiler}` : 'Syntax and column rules pass'}${s.resolved ? `; fixes ${plural(s.resolved, 'existing issue')}` : ''}`]);
  if (s.newWarnings?.length) out.push(['warn', 'triangle-alert', `${plural(s.newWarnings.length, 'new warning')}: ${s.newWarnings[0].message}`]);
  const b = v.behaviour;
  if (b) {
    if (b.equivalent === true) out.push(['ok', 'circle-check', `Same results on all ${plural(b.total, 'generated case')}${b.scope === 'copybook' ? ` across ${plural(b.programs?.length || 0, 'dependent program')}` : ''}`]);
    else if (b.equivalent === false && b.mismatches?.length) {
      const changed = `Results change in ${b.mismatches.length} of ${plural(b.total, 'case')}`;
      if (!intent) out.push(['warn', 'triangle-alert', `${changed}. Check that each difference is intended.`]);
      else if (intent === 'refactor') out.push(['bad', 'circle-x', `${changed} although the change is described as a refactor`]);
      else out.push(['info', 'info', `${changed}, as the change intends. Check them in the diff review.`]);
    } else if (b.error) out.push(['warn', 'triangle-alert', b.error]);
  } else if (s.ok && v.language) out.push(['info', 'info', 'Behaviour was not compared (new file)']);
  if (v.impact?.direct?.length) out.push(['info', 'network', `Also affects ${v.impact.direct.join(', ')}${v.impact.transitive?.length ? ` and, through callers, ${v.impact.transitive.join(', ')}` : ''}`]);
  for (const n of (v.notes || []).slice(0, 2)) out.push(['info', 'wrench', n]);
  return out;
}
