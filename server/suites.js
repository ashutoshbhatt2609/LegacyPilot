// Regression suites are stored per project in .legacypilot/suite-<key>.json.
export const suiteKey = (language, unit) => `${language}-${unit}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
const fileOf = (key) => `suite-${key}.json`;

export function suiteSummary(key, s) {
  return {
    key, language: s.language, file: s.target.file, unit: s.target.unit, mode: s.mode,
    cases: s.cases.length, aiCases: s.cases.filter((c) => c.source === 'ai').length,
    coverage: s.coverage?.percent ?? null, createdAt: s.createdAt,
    findings: s.review?.findings?.length || 0,
    lastRun: s.lastRun ? { at: s.lastRun.at, passed: s.lastRun.passed, failed: s.lastRun.failed, total: s.lastRun.total } : null,
  };
}

export async function saveSuite(projects, userId, projectId, suite) {
  const key = suiteKey(suite.language, suite.target.unit);
  await projects.writeState(userId, projectId, fileOf(key), suite);
  return key;
}

export async function loadSuite(projects, userId, projectId, key) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(key))) return null;
  return projects.readState(userId, projectId, fileOf(key));
}

export async function listSuites(projects, userId, projectId) {
  const out = [];
  for (const f of await projects.listState(userId, projectId, 'suite-')) {
    const key = f.replace(/^suite-/, '').replace(/\.json$/, '');
    const s = await loadSuite(projects, userId, projectId, key);
    if (s?.target) out.push(suiteSummary(key, s));
  }
  return out.sort((a, b) => a.unit.localeCompare(b.unit));
}

export async function deleteSuite(projects, userId, projectId, key) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(key))) return;
  await projects.removeState(userId, projectId, fileOf(key));
}
