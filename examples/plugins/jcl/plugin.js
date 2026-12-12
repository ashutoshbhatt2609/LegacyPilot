// JCL language plugin: a worked example of the language contract in
// docs/EXTENDING.md. Load it with
//
//   LP_PLUGINS=examples/plugins/jcl/plugin.js
//
// It parses jobs (JOB, EXEC and DD statements, comments, continuations and
// in-stream data) and links every EXEC PGM= step to the COBOL or FORTRAN
// program in the project, for the dependency map, hover, go to definition,
// references and impact. It also checks DD statements against the files each
// COBOL program opens. To run a job it runs the steps in order on the COBOL
// runtime or gfortran and applies COND= the way z/OS does. A test suite
// replays the whole job and compares the job log.
import path from 'node:path';
import { languageFor } from '../../../server/languages/index.js';

const OPERATIONS = {
  JOB: 'Starts a job and names it. Its parameters apply to every step.',
  EXEC: 'Starts a step that runs a program (PGM=) or a cataloged procedure.',
  DD: 'Data definition: connects a file name used by the program (the DD name) to a dataset, the spool (SYSOUT) or in-stream data.',
  PROC: 'Starts a procedure: reusable steps with symbolic parameters.',
  PEND: 'Ends an in-stream procedure.',
  SET: 'Assigns values to symbolic parameters.',
  IF: 'Runs the steps that follow only when the condition on earlier return codes holds.',
  ELSE: 'Steps to run when the IF condition is false.',
  ENDIF: 'Ends an IF construct.',
  INCLUDE: 'Copies JCL from a library member (MEMBER=).',
  JCLLIB: 'Libraries searched for procedures and INCLUDE members.',
  OUTPUT: 'Options for the SYSOUT datasets that refer to it.',
  CNTL: 'Starts program control statements.',
  ENDCNTL: 'Ends program control statements.',
  EXPORT: 'Makes symbols available to programs.',
};

const PARAMS = {
  PGM: 'Program to run in this step (a load module name).',
  DSN: 'Dataset name. &&NAME is a temporary dataset that is deleted when the job ends.',
  DSNAME: 'Dataset name.',
  DISP: 'Disposition: (status, normal end, abnormal end). Status is NEW, OLD, SHR or MOD; at the end the dataset is kept (KEEP), catalogued (CATLG), deleted (DELETE), passed on (PASS) or uncatalogued (UNCATLG). The default is (NEW,DELETE,DELETE).',
  SYSOUT: 'Sends the output to the spool in this output class (* means the job\'s MSGCLASS).',
  COND: 'Skips the step when any test (code,operator[,step]) is true, comparing the code with earlier return codes. EVEN also runs the step after an abend; ONLY runs it only after an abend.',
  PARM: 'Parameter string passed to the program (up to 100 characters).',
  REGION: 'Storage available to the step. 0M means the installation maximum.',
  TIME: 'CPU time limit for the step or the job.',
  CLASS: 'Job class: selects the initiators that may run the job.',
  MSGCLASS: 'Output class of the job log.',
  MSGLEVEL: 'How much JCL and how many allocation messages go into the job log.',
  NOTIFY: 'User to notify when the job ends.',
  SPACE: 'Space for a new dataset: (unit,(primary,secondary[,directory])).',
  UNIT: 'Device type or device group for the dataset.',
  VOL: 'Volume serial that holds the dataset.',
  DCB: 'Record attributes: RECFM, LRECL and BLKSIZE.',
  LRECL: 'Logical record length in bytes.',
  RECFM: 'Record format: F fixed, V variable, B blocked, A with ASA print control.',
  BLKSIZE: 'Block size in bytes.',
  RESTART: 'Step at which the job restarts.',
  TYPRUN: 'SCAN checks the JCL without running it; HOLD holds the job until it is released.',
};

const UTILITIES = {
  IEFBR14: 'does nothing; the step exists so that its DD statements create or delete datasets',
  IEBGENER: 'copies a sequential dataset from SYSUT1 to SYSUT2',
  IEBCOPY: 'copies, merges or compresses partitioned datasets',
  IEBUPDTE: 'adds or updates members of a partitioned dataset',
  IDCAMS: 'defines, deletes and copies VSAM and other datasets (Access Method Services commands in SYSIN)',
  SORT: 'sorts or merges records from SORTIN to SORTOUT (control statements in SYSIN)',
  ICEMAN: 'sorts or merges records from SORTIN to SORTOUT (DFSORT)',
  DFSORT: 'sorts or merges records from SORTIN to SORTOUT',
  IKJEFT01: 'runs TSO commands in batch, often a DB2 program through DSN RUN',
  IKJEFT1B: 'runs TSO commands in batch',
  DFSRRC00: 'is the IMS region controller and runs an IMS batch program',
  ADRDSSU: 'dumps, restores and copies datasets and volumes (DFSMSdss)',
  IEHLIST: 'lists catalog and VTOC entries',
};

const NAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
const CMP = { GT: (a, b) => a > b, GE: (a, b) => a >= b, EQ: (a, b) => a === b, NE: (a, b) => a !== b, LT: (a, b) => a < b, LE: (a, b) => a <= b };
const COND_WORDS = { GT: (c) => `less than ${c}`, GE: (c) => `${c} or less`, EQ: (c) => `exactly ${c}`, NE: (c) => `anything but ${c}`, LT: (c) => `more than ${c}`, LE: (c) => `${c} or more` };
const SYSTEM_DDS = new Set(['SYSOUT', 'SYSPRINT', 'SYSUDUMP', 'SYSABEND', 'SYSMDUMP', 'CEEDUMP', 'STEPLIB', 'JOBLIB', 'SYSTSPRT']);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// ----- parsing ------------------------------------------------------------------------------

/** Splits at commas outside quotes and parentheses. */
function splitTop(s) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === "'") { if (s[i + 1] === "'") i++; else quoted = false; }
    } else if (ch === "'") quoted = true;
    else if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth < 0) return { parts, error: 'unmatched )' }; }
    else if (ch === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return { parts, error: quoted ? 'unclosed quote' : depth ? 'unclosed (' : null };
}

/** "(NEW,CATLG)" -> ['NEW', 'CATLG']; "((4,LT),EVEN)" -> [['4', 'LT'], 'EVEN']; "SHR" -> 'SHR' */
function parseValue(v) {
  const s = String(v ?? '').trim();
  if (s.startsWith('(') && s.endsWith(')')) {
    const inner = splitTop(s.slice(1, -1));
    if (!inner.error) return inner.parts.map(parseValue);
  }
  return s;
}

/** The operand field ends at the first blank outside quotes; the rest of the line is a comment. */
function operandField(s) {
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "'") quoted = !quoted;
    else if (s[i] === ' ' && !quoted) return s.slice(0, i);
  }
  return s;
}

/** COND=... -> { tests: [{ code, op, step }], even, only } or { error } */
function parseCond(text) {
  const v = parseValue(text);
  const items = typeof v === 'string' ? [v] : typeof v[0] === 'string' && /^\d+$/.test(v[0]) ? [v] : v;
  const out = { tests: [], even: false, only: false };
  for (const it of items) {
    if (it === 'EVEN') out.even = true;
    else if (it === 'ONLY') out.only = true;
    else if (Array.isArray(it) && (it.length === 2 || it.length === 3) && /^\d{1,4}$/.test(it[0]) && Number(it[0]) <= 4095 && CMP[it[1]]) out.tests.push({ code: Number(it[0]), op: it[1], step: it[2] || null });
    else return { error: `COND test ${Array.isArray(it) ? `(${it.join(',')})` : it} is not valid: use (code,GT|GE|EQ|NE|LT|LE[,step]), EVEN or ONLY` };
  }
  if (out.tests.length > 8) return { error: 'COND takes at most 8 tests' };
  if (out.even && out.only) return { error: 'COND cannot have both EVEN and ONLY' };
  return out;
}

function condWords(cond) {
  const parts = cond.tests.map((t) => `${t.step || 'an earlier step'} returns ${COND_WORDS[t.op](t.code)}`);
  const when = parts.length ? `skipped when ${parts.join(' or ')}` : '';
  const abend = cond.even ? 'run even after an abend' : cond.only ? 'run only after an abend' : '';
  return [when, abend].filter(Boolean).join(', and ');
}

/** Where a piece of operand text sits in the source. */
function where(st, needle) {
  for (const s of st.segments) {
    const k = s.text.indexOf(needle);
    if (k >= 0) return { line: s.line, col: s.col + k, endCol: s.col + k + needle.length };
  }
  return { line: st.line, col: st.opCol, endCol: st.opCol + st.op.length };
}

export function parseJcl(text) {
  const lines = String(text).split(/\r?\n/);
  const stmts = [];
  const diags = [];
  const diag = (severity, code, message, line, col = 1, endCol = col + 1) => diags.push({ severity, code, message, line, col, endCol, source: 'jcl' });
  let open = null; // statement whose operand field ends with a comma
  let data = null; // in-stream data being read: { dd, delim, slashEnds }

  const complete = (st) => {
    if (st.op !== 'DD') return;
    const first = splitTop(st.operands).parts[0];
    if (first !== '*' && first !== 'DATA') return;
    const dlm = /(?:^|,)DLM=(?:'(..)'|([^,']{2}))/.exec(st.operands);
    st.data = [];
    data = { dd: st, delim: dlm ? dlm[1] || dlm[2] : '/*', slashEnds: first === '*' };
  };

  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i].replace(/\s+$/, '');
    if (data) {
      const delimiter = raw.startsWith(data.delim);
      if (!delimiter && !(data.slashEnds && raw.startsWith('//'))) { data.dd.data.push(lines[i]); continue; }
      data = null;
      if (delimiter) continue;
    }
    if (!raw || raw.startsWith('//*') || raw.startsWith('/*')) continue;
    if (!raw.startsWith('//')) { diag('error', 'JCL_PREFIX', 'JCL statements start with // in columns 1-2. Data lines need a DD * statement before them.', n, 1, raw.length + 1); open = null; continue; }
    if (raw.length >= 72 && raw[71] !== ' ') diag('warning', 'JCL_COL72', 'Column 72 is the continuation column: statement text must end by column 71', n, 72, Math.min(raw.length, 80) + 1);
    const body = raw.slice(0, 71).replace(/\s+$/, '');
    if (body === '//') { stmts.push({ line: n, endLine: n, name: '', op: 'NULL', opCol: 1, operands: '', segments: [] }); open = null; continue; }

    if (open) {
      const c = /^\/\/(\s+)(\S.*)$/.exec(body);
      if (c) {
        const col = 3 + c[1].length;
        if (col > 16) diag('error', 'JCL_CONT_COL', `A continued operand must start between columns 4 and 16, not in column ${col}`, n, col, col + 1);
        const f = operandField(c[2]);
        open.operands += f;
        open.endLine = n;
        open.segments.push({ line: n, col, text: f });
        if (!f.endsWith(',')) { complete(open); open = null; }
        continue;
      }
      diag('error', 'JCL_CONT', `Line ${open.line} ends with a comma, so this line must continue it: // and blanks, then the operands`, n, 1, 3);
      open = null;
    }

    const m = /^\/\/(\S*)(\s+)(\S+)(\s*)(.*)$/.exec(body);
    if (!m) { diag('error', 'JCL_SYNTAX', 'Expected //name operation operands', n, 1, body.length + 1); continue; }
    const [, name, gap, op, gap2, rest] = m;
    const opCol = 3 + name.length + gap.length;
    if (name && !name.split('.').every((x) => NAME.test(x))) diag('error', 'JCL_NAME', `${name} is not a valid name: 1-8 letters, digits, @, # or $, not starting with a digit`, n, 3, 3 + name.length);
    if (!OPERATIONS[op]) {
      const prev = stmts[stmts.length - 1];
      if (!name && op.includes('=') && prev && prev.op !== 'NULL') diag('error', 'JCL_CONT_MISSING', `This line continues the statement on line ${prev.line}, so that statement's operands must end with a comma`, n, opCol, opCol + op.length);
      else diag('error', 'JCL_OP', `Unknown operation ${op}`, n, opCol, opCol + op.length);
      continue;
    }
    const st = { line: n, endLine: n, name, op, opCol, operands: '', segments: [] };
    stmts.push(st);
    if (op === 'IF' || op === 'ELSE' || op === 'ENDIF') { st.operands = rest; continue; }
    const f = operandField(rest);
    st.operands = f;
    st.segments.push({ line: n, col: opCol + op.length + gap2.length, text: f });
    if (f.endsWith(',')) open = st;
    else complete(st);
  }
  if (open) diag('error', 'JCL_CONT', `Line ${open.line} ends with a comma but the statement is not continued`, open.endLine, 1, 3);

  let job = null;
  let step = null;
  let usesIf = false;
  const steps = [];
  const procs = [];
  stmts.forEach((st, idx) => {
    if (st.op === 'NULL') { step = null; return; }
    const sp = splitTop(st.operands.replace(/,$/, ''));
    if (sp.error && !['IF', 'ELSE', 'ENDIF'].includes(st.op)) {
      const s0 = st.segments[0] || { line: st.line, col: st.opCol, text: st.op };
      diag('error', 'JCL_PAREN', `The operands of this ${st.op} statement have an ${sp.error}`, s0.line, s0.col, s0.col + Math.max(1, s0.text.length));
    }
    const kw = new Map();
    const positional = [];
    for (const p of sp.parts) {
      const e = /^([A-Z][A-Z0-9]*)=([\s\S]*)$/.exec(p);
      if (e) kw.set(e[1], e[2]);
      else if (p) positional.push(p);
    }
    st.kw = kw;
    st.positional = positional;

    if (st.op === 'JOB') {
      if (job) { diag('error', 'JCL_JOB_TWICE', 'A file holds one job: this JOB statement starts a second one', st.line, st.opCol, st.opCol + 3); return; }
      job = { name: st.name, line: st.line, kw, dds: [], cond: null, stmt: st };
      if (!st.name) diag('error', 'JCL_JOB_NAME', 'The JOB statement needs a job name in columns 3-10', st.line, 3, 4);
      if (idx > 0) diag('error', 'JCL_JOB_FIRST', 'The JOB statement must be the first statement', st.line, st.opCol, st.opCol + 3);
      if (kw.has('COND')) {
        const c = parseCond(kw.get('COND'));
        if (c.error) { const w = where(st, 'COND='); diag('error', 'JCL_COND', c.error, w.line, w.col, w.endCol); } else job.cond = c;
      }
    } else if (st.op === 'EXEC') {
      const s = { name: st.name, line: st.line, endLine: st.endLine, pgm: kw.get('PGM')?.toUpperCase() || null, proc: kw.get('PROC') || positional[0] || null, parm: kw.has('PARM') ? kw.get('PARM') : null, cond: null, dds: [], stmt: st };
      if (s.name && steps.some((x) => x.name === s.name)) diag('error', 'JCL_DUP_STEP', `Step name ${s.name} is used twice in this job`, st.line, 3, 3 + s.name.length);
      if (!s.pgm && !s.proc) diag('error', 'JCL_EXEC', 'EXEC needs PGM=program or the name of a procedure', st.line, st.opCol, st.opCol + 4);
      if (kw.has('COND')) {
        const c = parseCond(kw.get('COND'));
        const w = where(st, 'COND=');
        if (c.error) diag('error', 'JCL_COND', c.error, w.line, w.col, w.endCol);
        else {
          s.cond = c;
          for (const t of c.tests) if (t.step && !steps.some((x) => x.name === t.step.split('.')[0])) diag('error', 'JCL_COND_STEP', `COND refers to step ${t.step}, which does not run before this step`, w.line, w.col, w.endCol);
        }
      }
      steps.push(s);
      step = s;
    } else if (st.op === 'DD') {
      const dsn = kw.get('DSN') ?? kw.get('DSNAME') ?? null;
      const dd = { name: st.name, line: st.line, dsn, disp: kw.get('DISP') ?? null, sysout: kw.has('SYSOUT') ? kw.get('SYSOUT') : null, dummy: positional[0] === 'DUMMY', data: st.data || null, stmt: st };
      if (step) { step.dds.push(dd); step.endLine = Math.max(step.endLine, st.endLine + (st.data ? st.data.length + 1 : 0)); }
      else if (job && (st.name === 'JOBLIB' || st.name === 'JOBCAT')) job.dds.push(dd);
      else diag('error', 'JCL_DD_ORPHAN', 'A DD statement belongs to a step: put an EXEC statement before it', st.line, st.opCol, st.opCol + 2);
      if (dsn && !dd.disp && !dsn.startsWith('&&')) {
        const w = where(st, 'DSN');
        diag('warning', 'JCL_DISP', `${dsn} has no DISP, so the default (NEW,DELETE,DELETE) applies: the step creates the dataset and deletes it at the end`, w.line, w.col, w.endCol);
      }
    } else if (st.op === 'PROC') procs.push({ name: st.name, line: st.line });
    else if (st.op === 'IF' || st.op === 'ELSE' || st.op === 'ENDIF') usesIf = true;
  });
  return { stmts, diags, job, steps, procs, usesIf, kind: job ? 'job' : procs.length ? 'proc' : 'jcl' };
}

// ----- links to the rest of the project ----------------------------------------------------------

const programCache = new WeakMap();
/** Main programs of the other languages in the project, by name: { file, line, language }. */
function programs(ws) {
  let c = programCache.get(ws);
  if (!c || c.version !== ws.version) {
    const map = new Map();
    for (const s of ws.symbols()) if (s.kind === 'program' && s.language !== 'jcl' && !map.has(s.name)) map.set(s.name, { file: s.file, line: s.line, language: s.language });
    c = { version: ws.version, map };
    programCache.set(ws, c);
  }
  return c.map;
}

/** ASSIGN TO 'ACCTIN.DAT', ASSIGN TO ACCTIN and ASSIGN TO UT-S-ACCTIN all name DD ACCTIN. */
const ddNameOf = (assign) => String(assign).replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '').split('-').pop().toUpperCase().slice(0, 8);

/** Files a COBOL program opens, with the DD name each one needs. */
function filesOpened(ws, target, name) {
  if (target?.language !== 'cobol') return [];
  try {
    const prog = ws.model(target.file).parsed.programs.find((p) => p.programId === name);
    return (prog?.selects || []).filter((s) => s.assign).map((s) => ({ select: s.name, assign: s.assign, dd: ddNameOf(s.assign), file: s.file || target.file, line: s.line }));
  } catch { return []; }
}

function localCopy(ws, assign) {
  const base = String(assign).replace(/^.*[\\/]/, '').toUpperCase();
  return [...ws.files.keys()].find((r) => path.posix.basename(r).toUpperCase() === base) || null;
}

function crossChecks(ws, m) {
  const out = [];
  const progs = programs(ws);
  for (const s of m.steps) {
    if (!s.pgm) continue;
    const t = progs.get(s.pgm);
    if (!t) {
      if (!UTILITIES[s.pgm]) { const w = where(s.stmt, `PGM=${s.pgm}`); out.push({ severity: 'info', code: 'JCL_PGM_EXTERNAL', message: `${s.pgm} is not in this project: it runs from a load library, and the job runner skips it`, line: w.line, col: w.col + 4, endCol: w.endCol, source: 'jcl' }); }
      continue;
    }
    for (const f of filesOpened(ws, t, s.pgm)) {
      if (!s.dds.some((d) => d.name === f.dd)) out.push({ severity: 'warning', code: 'JCL_DD_MISSING', message: `${s.pgm} opens ${f.dd} (SELECT ${f.select}), but step ${s.name || '(unnamed)'} has no //${f.dd} DD statement`, line: s.line, col: 3, endCol: 3 + Math.max(1, s.name.length), source: 'jcl' });
    }
  }
  return out;
}

// ----- descriptions --------------------------------------------------------------------------------

function dispWords(disp) {
  const v = parseValue(disp);
  const [status = 'NEW', normal, abnormal] = (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? x : ''));
  const st = { NEW: 'created by this step', OLD: 'used by this job alone', SHR: 'shared with other jobs', MOD: 'extended, or created if it does not exist' }[status || 'NEW'] || status;
  const end = { KEEP: 'kept', CATLG: 'catalogued', DELETE: 'deleted', PASS: 'passed to later steps', UNCATLG: 'uncatalogued' };
  const n = normal || ((status || 'NEW') === 'NEW' ? 'DELETE' : 'KEEP');
  const a = abnormal || (n === 'PASS' ? ((status || 'NEW') === 'NEW' ? 'DELETE' : 'KEEP') : n);
  return `The dataset is ${st}. When the step ends it is ${end[n] || n}${a !== n ? `, or ${end[a] || a} if the step fails` : ''}.`;
}

const ddWhat = (d) => (d.dsn ? `${d.dsn}${d.disp ? `, DISP=${d.disp}` : ''}` : d.sysout !== null ? `SYSOUT=${d.sysout}` : d.data ? `${d.data.length} lines of in-stream data` : d.dummy ? 'DUMMY (no data)' : '');

function programHover(ws, name) {
  const t = programs(ws).get(name);
  if (t) {
    const lines = [`**${name}**, ${languageFor(t.file)?.name || t.language} program in \`${t.file}\``];
    try { const calls = ws.model(t.file).deps?.calls || []; if (calls.length) lines.push(`Calls ${list(calls)}.`); } catch { /* analysis failed */ }
    const opened = filesOpened(ws, t, name);
    if (opened.length) lines.push(`Opens ${opened.map((f) => `${f.dd} (SELECT ${f.select})`).join(', ')}.`);
    return lines.join('\n\n');
  }
  if (UTILITIES[name]) return `**${name}**, system utility\n\n${cap(UTILITIES[name])}.`;
  return `**${name}** is not in this project. It runs from a load library (STEPLIB or JOBLIB).`;
}

function stepHover(s) {
  const lines = [`Step **${s.name || '(unnamed)'}** ${s.pgm ? `runs ${s.pgm}` : `calls procedure ${s.proc}`}.`];
  if (s.cond) lines.push(`${cap(condWords(s.cond))}.`);
  if (s.parm !== null) lines.push(`PARM=${s.parm}`);
  if (s.dds.length) lines.push(s.dds.map((d) => `- ${d.name || '(concatenated)'}: ${ddWhat(d) || 'no dataset'}`).join('\n'));
  return lines.join('\n\n');
}

function ddHover(ws, step, dd) {
  const lines = [`DD **${dd.name || '(concatenated)'}**: ${ddWhat(dd) || 'no dataset'}`];
  const t = step?.pgm ? programs(ws).get(step.pgm) : null;
  const f = t ? filesOpened(ws, t, step.pgm).find((x) => x.dd === dd.name) : null;
  if (f) {
    lines.push(`${step.pgm} opens it as SELECT ${f.select} (ASSIGN TO ${f.assign}).`);
    const local = localCopy(ws, f.assign);
    if (local) lines.push(`The runtime reads the project copy \`${local}\`.`);
  }
  if (dd.disp) lines.push(dispWords(dd.disp));
  return lines.join('\n\n');
}

function datasetHover(m, dsn) {
  if (dsn.startsWith('&&')) return `**${dsn}** is a temporary dataset: it exists until the job ends.`;
  const uses = m.steps.flatMap((s) => s.dds.filter((d) => d.dsn?.toUpperCase() === dsn).map((d) => `${s.name || '(unnamed)'}.${d.name || '(concatenated)'}${d.disp ? ` with DISP=${d.disp}` : ''}`));
  return `Dataset **${dsn}**${uses.length ? `\n\nUsed by ${uses.join(', ')}.` : ''}`;
}

function tokenAt(text, line, col) {
  const ln = String(text).split(/\r?\n/)[line - 1];
  if (ln === undefined) return null;
  const re = /[A-Za-z0-9@#$&][A-Za-z0-9@#$&.]*/g;
  let m;
  while ((m = re.exec(ln))) {
    const start = m.index + 1;
    const end = start + m[0].length;
    if (col >= start && col <= end) return { word: m[0].replace(/\.$/, '').toUpperCase(), before: ln.slice(0, m.index), after: ln.slice(m.index + m[0].length), line: ln };
  }
  return null;
}

// ----- running a job -----------------------------------------------------------------------------

function bypassReason(cond, jobCond, rcs, abend) {
  if (abend && !cond?.even && !cond?.only) return `step ${abend.step} ended abnormally`;
  if (!abend && cond?.only) return 'COND=ONLY and no earlier step ended abnormally';
  const check = (tests, label) => {
    for (const t of tests) {
      const ran = t.step ? [rcs.get(t.step.split('.')[0])] : [...rcs.values()];
      for (const rc of ran) if (rc !== undefined && CMP[t.op](t.code, rc)) return `${label} (${t.code},${t.op}${t.step ? `,${t.step}` : ''}) is true, return code ${rc}`;
    }
    return null;
  };
  return check(jobCond?.tests || [], 'the job COND') || check(cond?.tests || [], 'COND');
}

/** Runs every step in order. Returns { fatal } when the job cannot start. */
async function runJob(ws, rel, text) {
  const m = plugin.analyze(ws, rel, text);
  const errors = m.parsed.diags.filter((d) => d.severity === 'error');
  if (errors.length) return { fatal: `Fix the JCL first: line ${errors[0].line}, ${errors[0].message}` };
  if (!m.job) return { fatal: 'Only jobs can run, and this file has no JOB statement' };
  if (m.parsed.usesIf) return { fatal: 'This job uses IF/THEN/ELSE, which the job runner does not evaluate' };
  if (!m.steps.length) return { fatal: 'The job has no steps' };
  const progs = programs(ws);
  const t0 = Date.now();
  const rcs = new Map();
  const rows = [];
  const logs = [];
  const files = {};
  const engines = new Set();
  let abend = null;
  let highest = 0;
  for (const [i, s] of m.steps.entries()) {
    const label = s.name || `#${i + 1}`;
    const row = { step: label, pgm: s.pgm || s.proc || '', rc: '-', note: '' };
    rows.push(row);
    if (!s.pgm) { row.note = `not run: procedure ${s.proc} is not expanded by the job runner`; continue; }
    const why = bypassReason(s.cond, m.job.cond, rcs, abend);
    if (why) { row.rc = 'FLUSH'; row.note = `skipped: ${why}`; continue; }
    const t = progs.get(s.pgm);
    if (!t) { row.note = UTILITIES[s.pgm] ? 'not run: system utility' : 'not run: not in this project'; continue; }
    const lang = languageFor(t.file);
    const r = await lang.runProgram(ws, t.file);
    // no status: the program could not start (a subprogram, or no compiler on this machine)
    if (!r.status) { row.note = `not run: ${typeof r.error === 'string' ? r.error : r.error?.message || 'the program cannot be run'}`; continue; }
    if (r.engine) engines.add(r.engine);
    for (const [k, v] of Object.entries(r.files || {})) files[`${label}.${k}`] = v;
    logs.push('', `---- ${label}  PGM=${s.pgm}  ${t.file}`, r.stdout ? r.stdout.replace(/\n+$/, '') : '(no output)');
    if (r.status === 'ok') {
      const rc = Number.isInteger(r.returnCode) ? r.returnCode : 0;
      rcs.set(s.name || label, rc);
      highest = Math.max(highest, rc);
      row.rc = String(rc).padStart(4, '0');
      row.note = `${lang.name}  ${t.file}`;
    } else {
      const message = typeof r.error === 'string' ? r.error : r.error?.message || 'the program ended abnormally';
      abend = { step: label, message };
      row.rc = 'ABEND';
      row.note = message;
    }
  }
  const w = Math.max(8, ...rows.map((r) => r.step.length));
  const stdout = [
    `JOB ${m.job.name}`,
    '',
    `${'STEP'.padEnd(w)}  ${'PROGRAM'.padEnd(8)}  ${'RC'.padEnd(5)}  NOTE`,
    ...rows.map((r) => `${r.step.padEnd(w)}  ${r.pgm.padEnd(8)}  ${r.rc.padEnd(5)}  ${r.note}`),
    ...logs,
    '',
    abend ? `Job ended abnormally in step ${abend.step}` : `Highest return code ${String(highest).padStart(4, '0')}`,
  ].join('\n');
  return {
    status: abend ? 'error' : 'ok', error: abend ? `Step ${abend.step} ended abnormally: ${abend.message}` : null,
    stdout, returnCode: abend ? null : highest, files, ms: Date.now() - t0,
    engine: ['LegacyPilot job runner', ...engines].join(' · '),
  };
}

function compareLogs(expected, actual) {
  const diffs = [];
  if ((expected.returnCode ?? null) !== (actual.returnCode ?? null)) diffs.push({ field: 'highest return code', expected: String(expected.returnCode ?? 'abend'), actual: String(actual.returnCode ?? 'abend') });
  const a = String(expected.stdout || '').split('\n');
  const b = String(actual.stdout || '').split('\n');
  for (let i = 0; i < Math.max(a.length, b.length) && diffs.length < 30; i++) if ((a[i] ?? '') !== (b[i] ?? '')) diffs.push({ field: `job log line ${i + 1}`, expected: a[i] ?? '(none)', actual: b[i] ?? '(none)' });
  return diffs;
}

// ----- the plugin ---------------------------------------------------------------------------------

const plugin = {
  id: 'jcl',
  name: 'JCL',
  extensions: ['.jcl'],
  comment: '//*',
  editor: { wordPattern: '[A-Za-z0-9@#$&][A-Za-z0-9@#$&.]*', lineComment: '//*', rulers: [71] },
  grammar: {
    defaultToken: '',
    tokenizer: {
      root: [
        ['^//\\*.*$', 'comment'],
        ['^/\\*.*$', 'delimiter'],
        ['^(//)([A-Za-z@#$][A-Za-z0-9@#$.]*)', ['delimiter', 'number.label']],
        ['^//', 'delimiter'],
        ['(\\s)(JOB|EXEC|DD|PROC|PEND|SET|IF|THEN|ELSE|ENDIF|INCLUDE|JCLLIB|OUTPUT|CNTL|ENDCNTL|EXPORT)(?=\\s|$)', ['', 'keyword']],
        ["'([^']|'')*'", 'string'],
        ['&&?[A-Za-z@#$][A-Za-z0-9@#$]*\\.?', 'constant'],
        ['[A-Za-z][A-Za-z0-9]*(?==)', 'type'],
        ['\\d+', 'number'],
        ['[=(),*]', 'operator'],
        ['[A-Za-z@#$][A-Za-z0-9@#$.]*', 'identifier'],
      ],
    },
  },
  promptGuide: [
    'JCL: statements start with // in columns 1-2, names go in columns 3-10, and statement text ends by column 71 (column 72 marks a continuation, 73-80 are sequence numbers). //* starts a comment line.',
    'To continue a statement, end the operand field with a comma and resume on the next line between columns 4 and 16. Blanks are only allowed inside quotes.',
    'Keep DD names matching the SELECT ... ASSIGN names of the COBOL program each step runs. Keep DISP semantics unless asked (SHR for shared input, (NEW,CATLG,DELETE) for new output), and explain a COND change by the return codes that skip the step.',
  ].join('\n'),

  kindOf() { return 'job'; },

  analyze(ws, rel, textOverride = null) {
    const text = textOverride ?? ws.read(rel);
    const parsed = parseJcl(text);
    const { job, steps, procs } = parsed;
    return {
      lang: 'jcl', rel, text, parsed, kind: parsed.kind, job, steps, procs,
      provides: [
        ...(job?.name ? [{ kind: 'job', name: job.name, line: job.line }] : []),
        ...procs.filter((p) => p.name).map((p) => ({ kind: 'proc', name: p.name, line: p.line })),
        ...steps.filter((s) => s.name).map((s) => ({ kind: 'step', name: s.name, line: s.line })),
      ],
      deps: { includes: [], calls: [...new Set(steps.map((s) => s.pgm).filter(Boolean))], datasets: [...new Set(steps.flatMap((s) => s.dds.map((d) => d.dsn)).filter(Boolean))] },
    };
  },

  diagnostics(ws, rel) {
    const m = ws.model(rel);
    return [...m.parsed.diags, ...crossChecks(ws, m)].map((d) => ({ ...d, file: rel }));
  },

  validateText(ws, rel, text) {
    const m = plugin.analyze(ws, rel, text);
    return [...m.parsed.diags, ...crossChecks(ws, m)].map((d) => ({ ...d, file: rel }));
  },

  hover(ws, rel, line, col) {
    const m = ws.model(rel);
    const w = tokenAt(m.text, line, col);
    if (!w || w.line.startsWith('//*')) return null;
    const key = /([A-Z]+)=$/i.exec(w.before)?.[1]?.toUpperCase();
    if (key === 'PGM') return programHover(ws, w.word);
    if (w.after.startsWith('=') && PARAMS[w.word]) return `**${w.word}**: ${PARAMS[w.word]}`;
    if (OPERATIONS[w.word] && /^\/\/\S*\s+$/.test(w.before)) return `**${w.word}**: ${OPERATIONS[w.word]}`;
    if (key === 'DSN' || key === 'DSNAME') return datasetHover(m, w.word);
    if (w.before === '//') {
      const st = m.parsed.stmts.find((s) => s.line === line);
      if (st?.op === 'JOB' && m.job) return `Job **${m.job.name}** with ${m.steps.length === 1 ? 'one step' : `${m.steps.length} steps`}: ${m.steps.map((s) => s.name || '(unnamed)').join(', ')}.`;
      if (st?.op === 'EXEC') { const s = m.steps.find((x) => x.line === line); if (s) return stepHover(s); }
      if (st?.op === 'DD') {
        const step = m.steps.find((s) => s.dds.some((d) => d.line === line));
        const dd = step?.dds.find((d) => d.line === line) || m.job?.dds.find((d) => d.line === line);
        if (dd) return ddHover(ws, step, dd);
      }
    }
    const s = m.steps.find((x) => x.name === w.word);
    return s ? stepHover(s) : null;
  },

  definition(ws, rel, line, col) {
    const m = ws.model(rel);
    const w = tokenAt(m.text, line, col);
    if (!w || w.line.startsWith('//*')) return [];
    if (/PGM=$/i.test(w.before)) { const t = programs(ws).get(w.word); return t ? [{ file: t.file, line: t.line, col: 1 }] : []; }
    if (w.before === '//') {
      const step = m.steps.find((s) => s.dds.some((d) => d.line === line));
      const t = step?.pgm ? programs(ws).get(step.pgm) : null;
      const f = t ? filesOpened(ws, t, step.pgm).find((x) => x.dd === w.word) : null;
      if (f) return [{ file: f.file, line: f.line, col: 1 }];
    }
    const s = m.steps.find((x) => x.name === w.word && x.line !== line);
    return s ? [{ file: rel, line: s.line, col: 3 }] : [];
  },

  references(ws, rel, line, col) {
    const w = tokenAt(ws.model(rel).text, line, col);
    if (!w) return [];
    const out = [];
    const t = programs(ws).get(w.word);
    if (t) out.push({ file: t.file, line: t.line, col: 1, endCol: 1 });
    const escaped = w.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(?<![A-Z0-9@#$&.])' + escaped + '(?![A-Z0-9@#$]|\\.[A-Z0-9@#$])', 'gi');
    for (const f of ws.filesOf('jcl')) {
      ws.read(f).split(/\r?\n/).forEach((ln, i) => {
        if (ln.startsWith('//*')) return;
        re.lastIndex = 0;
        let x;
        while ((x = re.exec(ln))) out.push({ file: f, line: i + 1, col: x.index + 1, endCol: x.index + 1 + w.word.length });
      });
    }
    return out;
  },

  completions(ws) {
    const items = Object.keys(OPERATIONS).map((k) => ({ label: k, kind: 'keyword', detail: 'operation' }));
    for (const [k, d] of Object.entries(PARAMS)) items.push({ label: `${k}=`, kind: 'field', detail: d.split('. ')[0] });
    for (const v of ['DISP=SHR', 'DISP=OLD', 'DISP=(NEW,CATLG,DELETE)', 'DISP=(MOD,DELETE,DELETE)', 'SYSOUT=*', 'COND=(4,LT)']) items.push({ label: v, kind: 'enum', detail: 'common value' });
    for (const [name, t] of programs(ws)) items.push({ label: `PGM=${name}`, kind: 'function', detail: `${languageFor(t.file)?.name || t.language} program, ${t.file}` });
    for (const [name, d] of Object.entries(UTILITIES)) items.push({ label: `PGM=${name}`, kind: 'module', detail: `utility: ${d}` });
    return items;
  },

  outline(ws, rel) {
    const m = ws.model(rel);
    const steps = m.steps.map((s) => ({
      kind: 'step', name: s.name || '(unnamed)', line: s.line, detail: s.pgm ? `PGM=${s.pgm}` : s.proc ? `PROC ${s.proc}` : '',
      children: s.dds.map((d) => ({ kind: 'dd', name: d.name || '(concat.)', line: d.line, detail: ddWhat(d), children: [] })),
    }));
    if (m.job) return [{ kind: 'job', name: m.job.name || '(unnamed)', line: m.job.line, detail: m.job.kw.has('CLASS') ? `CLASS=${m.job.kw.get('CLASS')}` : '', children: steps }];
    if (m.procs.length) return [{ kind: 'proc', name: m.procs[0].name || '(unnamed)', line: m.procs[0].line, detail: '', children: steps }];
    return steps;
  },

  layouts() { return []; },

  facts(ws, rel, range = null) {
    const m = ws.model(rel);
    const progs = programs(ws);
    const steps = m.steps.filter((s) => !range || (s.line <= range.end && s.endLine >= range.start));
    return {
      kind: m.kind, name: path.basename(rel), file: rel,
      job: m.job ? { name: m.job.name, line: m.job.line, class: m.job.kw.get('CLASS') || null, cond: m.job.cond ? condWords(m.job.cond) : null } : null,
      steps: steps.map((s) => {
        const t = s.pgm ? progs.get(s.pgm) : null;
        return {
          step: s.name || null, line: s.line, program: s.pgm, procedure: s.pgm ? null : s.proc,
          source: t?.file || null, language: t ? languageFor(t.file)?.name || t.language : null,
          utility: s.pgm && UTILITIES[s.pgm] ? UTILITIES[s.pgm] : undefined,
          cond: s.cond ? condWords(s.cond) : undefined, parm: s.parm ?? undefined,
          dds: s.dds.map((d) => ({ dd: d.name || null, dataset: d.dsn || undefined, disp: d.disp || undefined, sysout: d.sysout ?? undefined, instreamLines: d.data?.length, dummy: d.dummy || undefined })),
        };
      }),
    };
  },

  /** Offline explanation (no Claude): the job in plain words. */
  explainOffline(ws, rel, facts, range, diags) {
    const m = ws.model(rel);
    const out = [];
    if (m.job) out.push(`**${rel}** holds job **${m.job.name}**${m.job.kw.has('CLASS') ? `, class ${m.job.kw.get('CLASS')}` : ''}.${m.job.cond ? ` The job stops when ${condWords(m.job.cond).replace(/^skipped when /, '')}.` : ''}`);
    else out.push(`**${rel}** holds ${m.procs.length ? `procedure **${m.procs[0].name}**` : 'JCL without a JOB statement'}.`);
    if (!facts.steps.length) out.push('There are no EXEC steps in this part of the file.');
    else {
      out.push(facts.steps.length === 1 ? 'It runs one step:' : `It runs ${facts.steps.length} steps in order:`);
      out.push(facts.steps.map((s, i) => {
        let what;
        if (s.procedure) what = `calls procedure ${s.procedure}`;
        else if (s.source) {
          let calls = [];
          try { calls = ws.model(s.source).deps?.calls || []; } catch { /* analysis failed */ }
          what = `runs **${s.program}** (${s.language}, \`${s.source}\`)${calls.length ? `, which calls ${list(calls)}` : ''}`;
        } else if (s.utility) what = `runs ${s.program}, a system utility that ${s.utility}`;
        else what = `runs ${s.program}, which is not in this project`;
        const files = s.dds.filter((d) => d.dd && !SYSTEM_DDS.has(d.dd)).map((d) => `${d.dd} is ${d.dataset ? `${d.dataset}${d.disp ? ` (DISP=${d.disp})` : ''}` : d.instreamLines !== undefined ? `${d.instreamLines} lines of in-stream data` : d.dummy ? 'DUMMY' : 'the spool'}`);
        return `${i + 1}. **${s.step || '(unnamed step)'}** ${what}.${s.cond ? ` It is ${s.cond}.` : ''}${files.length ? ` ${cap(files.join('; '))}.` : ''}`;
      }).join('\n'));
    }
    if (diags.length) out.push(`**Things to watch**\n\n${diags.slice(0, 10).map((d) => `- line ${d.line}: ${d.message}`).join('\n')}`);
    return out.join('\n\n');
  },

  testTargets(ws, rel) {
    const m = ws.model(rel);
    if (!m.job) return [{ unit: m.procs[0]?.name || path.basename(rel, path.extname(rel)).toUpperCase(), kind: 'proc', callable: false, reason: 'Procedures run through the jobs that call them: generate a suite for a job instead' }];
    const progs = programs(ws);
    const runnable = m.steps.filter((s) => s.pgm && progs.has(s.pgm));
    if (!runnable.length) return [{ unit: m.job.name, kind: 'job', callable: false, reason: 'None of the steps runs a program from this project' }];
    return [{ unit: m.job.name, kind: 'job', callable: true, mode: 'run', reason: `Replays the job (${runnable.map((s) => s.pgm).join(', ')}) and compares the job log` }];
  },

  async generateTests(ws, rel, unit) {
    const m = ws.model(rel);
    if (!m.job || m.job.name !== String(unit).toUpperCase()) throw new Error(`${unit} is not the job in ${rel}`);
    const r = await runJob(ws, rel, m.text);
    if (r.fatal) throw new Error(r.fatal);
    return {
      version: 1, language: 'jcl', target: { file: rel, unit: m.job.name }, mode: 'run', createdAt: new Date().toISOString(),
      inputs: [], outputs: [{ key: 'JOBLOG' }],
      cases: [{ id: 'C01', title: 'Full job run', rationale: 'Golden master of the job log: every step, its return code and its output', inputs: {}, expected: { status: r.status, returnCode: r.returnCode, stdout: r.stdout } }],
    };
  },

  async runTests(ws, suite, { overrides = null } = {}) {
    const rel = suite.target.file;
    const r = await runJob(ws, rel, overrides?.get(rel) ?? ws.read(rel));
    if (r.fatal) return { error: r.fatal };
    const c = suite.cases[0];
    const diffs = compareLogs(c.expected, r);
    return { passed: diffs.length ? 0 : 1, failed: diffs.length ? 1 : 0, total: 1, cases: [{ id: c.id, title: c.title, ok: !diffs.length, diffs, actual: { status: r.status, returnCode: r.returnCode, stdout: r.stdout } }] };
  },

  async equivalence(ws, rel, candidateText) {
    const before = await runJob(ws, rel, ws.read(rel));
    if (before.fatal) return { scope: 'job', equivalent: null, skipped: true, error: `Behaviour was not compared: ${before.fatal}` };
    const after = await runJob(ws, rel, candidateText);
    const unit = ws.model(rel).job?.name || rel;
    if (after.fatal) return { scope: 'job', equivalent: false, total: 1, error: after.fatal, units: [{ unit, equivalent: false, error: after.fatal }], mismatches: [{ id: 'C01', title: 'Full job run', program: unit, diffs: [{ field: 'job', expected: 'runs', actual: after.fatal }] }] };
    const diffs = compareLogs(before, after);
    return { scope: 'job', equivalent: !diffs.length, total: 1, units: [{ unit, equivalent: !diffs.length, total: 1 }], mismatches: diffs.length ? [{ id: 'C01', title: 'Full job run', program: unit, diffs }] : [] };
  },

  async runProgram(ws, rel) {
    const r = await runJob(ws, rel, ws.read(rel));
    return r.fatal ? { status: 'error', error: r.fatal, stdout: '' } : r;
  },

  // optional hooks: the dependency map, impact analysis, and the files that depend on another file
  graph(ws, rel, m, { node, edge }) {
    const progs = programs(ws);
    const owner = m.job?.name || m.procs[0]?.name || path.basename(rel, path.extname(rel)).toUpperCase();
    const id = node(`jcl:${owner}`, { label: owner, kind: m.job ? 'job' : 'proc', language: 'jcl', file: rel });
    for (const s of m.steps) {
      if (!s.pgm) continue;
      const t = progs.get(s.pgm);
      const target = t ? `${t.language === 'fortran' ? 'f' : t.language}:${s.pgm}` : `jcl-pgm:${s.pgm}`;
      node(target, t ? { label: s.pgm, kind: 'program', language: t.language, file: t.file } : { label: s.pgm, kind: 'external', language: 'jcl', file: null });
      edge({ from: id, to: target, kind: 'runs' });
    }
  },

  impact() { return { direct: [], transitive: [] }; },

  /** Jobs that run a program defined in `rel` (any language). */
  dependents(ws, rel) {
    let names;
    try { names = new Set(ws.model(rel).provides.filter((p) => p.kind === 'program').map((p) => p.name)); } catch { return []; }
    if (!names.size) return [];
    return ws.filesOf('jcl').filter((f) => { try { return ws.model(f).steps.some((s) => names.has(s.pgm)); } catch { return false; } });
  },
};

export default plugin;
