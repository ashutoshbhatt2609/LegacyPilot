// A COBOL interpreter for the subset used by typical batch / subprogram code.
// Storage is byte-accurate (DISPLAY zoned with overpunch signs, COMP-3 packed,
// COMP binary, SIGN SEPARATE, REDEFINES, OCCURS) so group moves and REDEFINES
// behave like the real thing. Arithmetic is exact decimal (see decimal.js).
import { Dec, DivideByZero, pow10 } from './decimal.js';
import { editInfo } from './pic.js';
import { resolveRef } from './parser.js';

export class CobolRuntimeError extends Error {
  constructor(message, stmt) {
    super(message);
    this.line = stmt?.line;
    this.file = stmt?.file;
  }
}
class StopRun { constructor(code) { this.code = code; } }
class Goback {}
class GoTo { constructor(idx) { this.idx = idx; } }
class NextSentence {}
class ExitParagraph {}
class ExitSection {}
class ExitPerform { constructor(cycle) { this.cycle = cycle; } }

const POS_OVER = '{ABCDEFGHI';
const NEG_OVER = '}JKLMNOPQR';
const SPACE = 0x20;

const latin1 = (buf, off, len) => {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(buf[off + i] ?? SPACE);
  return s;
};
const writeStr = (buf, off, len, s) => {
  for (let i = 0; i < len; i++) buf[off + i] = i < s.length ? (s.charCodeAt(i) & 0xff) : SPACE;
};

function figChar(f) {
  switch (f) {
    case 'ZERO': return '0';
    case 'SPACE': return ' ';
    case 'HIGH-VALUE': return '\xff';
    case 'LOW-VALUE': return '\x00';
    case 'QUOTE': return '"';
    default: return ' ';
  }
}

// ----------------------------------------------------------------------------
// Encoding / decoding of elementary items
// ----------------------------------------------------------------------------
function decodeNumeric(item, buf, off) {
  const usage = item.usage || 'display';
  const scale = Math.max(item.scale || 0, 0);
  if (usage === 'packed') {
    let digits = '';
    let neg = false;
    for (let i = 0; i < item.size; i++) {
      const b = buf[off + i] ?? 0;
      const hi = b >> 4;
      const lo = b & 0x0f;
      if (i === item.size - 1) {
        digits += hi <= 9 ? String(hi) : '0';
        neg = lo === 0x0d || lo === 0x0b;
      } else {
        digits += (hi <= 9 ? String(hi) : '0') + (lo <= 9 ? String(lo) : '0');
      }
    }
    let m = BigInt(digits || '0');
    if (neg) m = -m;
    return new Dec(m, scale);
  }
  if (usage === 'binary' || usage === 'index') {
    let v = 0n;
    for (let i = 0; i < item.size; i++) v = (v << 8n) | BigInt(buf[off + i] ?? 0);
    if (item.signed || usage === 'index') {
      const bits = BigInt(item.size * 8);
      if (v >= (1n << (bits - 1n))) v -= (1n << bits);
    }
    return new Dec(v, usage === 'index' ? 0 : scale);
  }
  if (usage === 'float4' || usage === 'float8') {
    const dv = new DataView(buf.buffer, buf.byteOffset + off, item.size);
    return Dec.fromNumber(item.size === 4 ? dv.getFloat32(0) : dv.getFloat64(0));
  }
  // DISPLAY
  let s = latin1(buf, off, item.size);
  let neg = false;
  if (item.signed) {
    if (item.sign?.separate) {
      const c = item.sign.leading ? s[0] : s[s.length - 1];
      neg = c === '-';
      s = item.sign.leading ? s.slice(1) : s.slice(0, -1);
    } else {
      const idx = item.sign?.leading ? 0 : s.length - 1;
      const c = s[idx];
      let d = c;
      if (POS_OVER.includes(c)) d = String(POS_OVER.indexOf(c));
      else if (NEG_OVER.includes(c)) { d = String(NEG_OVER.indexOf(c)); neg = true; }
      else if (c === 'p' || (c >= 'p' && c <= 'y')) { d = String(c.charCodeAt(0) - 0x70); neg = true; }
      s = s.slice(0, idx) + d + s.slice(idx + 1);
    }
  }
  let digits = '';
  for (const ch of s) digits += ch >= '0' && ch <= '9' ? ch : '0';
  let m = BigInt(digits || '0');
  if (neg) m = -m;
  return new Dec(m, scale);
}

function encodeNumeric(item, buf, off, value) {
  // value already scaled to item.scale and truncated to item.digits
  const usage = item.usage || 'display';
  const scale = Math.max(item.scale || 0, 0);
  const v = value.rescale(scale, false);
  let m = v.m;
  const neg = m < 0n;
  const abs = neg ? -m : m;
  if (usage === 'packed') {
    const nDigits = item.size * 2 - 1;
    const ds = abs.toString().padStart(nDigits, '0').slice(-nDigits);
    const sign = item.signed ? (neg ? 0x0d : 0x0c) : 0x0f;
    const nib = [...ds].map(Number);
    nib.push(sign);
    for (let i = 0; i < item.size; i++) buf[off + i] = (nib[i * 2] << 4) | nib[i * 2 + 1];
    return;
  }
  if (usage === 'binary' || usage === 'index') {
    const bits = BigInt(item.size * 8);
    let u = m;
    if (u < 0n) u += (1n << bits);
    for (let i = item.size - 1; i >= 0; i--) { buf[off + i] = Number(u & 0xffn); u >>= 8n; }
    return;
  }
  if (usage === 'float4' || usage === 'float8') {
    const dv = new DataView(buf.buffer, buf.byteOffset + off, item.size);
    if (item.size === 4) dv.setFloat32(0, v.toNumber()); else dv.setFloat64(0, v.toNumber());
    return;
  }
  const nd = item.digits;
  let ds = abs.toString().padStart(nd, '0').slice(-nd);
  if (item.signed) {
    if (item.sign?.separate) {
      ds = item.sign.leading ? (neg ? '-' : '+') + ds : ds + (neg ? '-' : '+');
    } else {
      const idx = item.sign?.leading ? 0 : ds.length - 1;
      const d = Number(ds[idx]);
      ds = ds.slice(0, idx) + (neg ? NEG_OVER[d] : POS_OVER[d]) + ds.slice(idx + 1);
    }
  }
  writeStr(buf, off, item.size, ds);
}

/** Format a value with a numeric-edited picture. */
export function formatEdited(item, value) {
  const ex = item.expanded.replace(/V/g, (m, i) => (item.expanded.includes('.') ? '' : 'V'));
  const info = editInfo(ex);
  const neg = value.sign() < 0;
  const v = value.abs().rescale(info.fracDigits, false);
  const total = info.intDigits + info.fracDigits;
  let digits = v.m.toString().padStart(total, '0').slice(-total);
  if (item.blankWhenZero && v.isZero()) return ' '.repeat(item.size);

  const out = [];
  let di = 0;
  let significant = false;
  let floatPlaced = false;
  let floatStarted = false;
  const fc = info.floatChar;
  const signChar = (c) => (c === '+' ? (neg ? '-' : '+') : (neg ? '-' : ' '));
  const tokens = [];
  for (let i = 0; i < ex.length; i++) {
    if ((ex[i] === 'C' && ex[i + 1] === 'R') || (ex[i] === 'D' && ex[i + 1] === 'B')) { tokens.push(ex.slice(i, i + 2)); i++; }
    else tokens.push(ex[i]);
  }
  // index of the first floating symbol (not a digit position)
  const firstFloat = fc ? tokens.indexOf(fc) : -1;
  const pointIdx = tokens.findIndex((t) => t === '.' || t === 'V');
  const allZ = !tokens.some((t) => t === '9') && v.isZero();
  for (let ti = 0; ti < tokens.length; ti++) {
    const t = tokens[ti];
    const afterPoint = pointIdx >= 0 && ti > pointIdx;
    if (t === '9') {
      out.push(digits[di++]);
      significant = true;
    } else if (t === 'Z' || t === '*') {
      const d = digits[di++];
      if (!significant && d === '0' && !afterPoint) out.push(t === '*' ? '*' : ' ');
      else if (afterPoint && !significant && allZ) out.push(t === '*' ? '*' : ' ');
      else { out.push(d); significant = true; }
    } else if (fc && t === fc) {
      if (ti === firstFloat) { out.push(' '); floatStarted = true; continue; }
      const d = digits[di++];
      if (!significant && d === '0' && !afterPoint) {
        out.push(' ');
      } else {
        if (!significant && !floatPlaced) {
          // place the floating symbol immediately left of the first significant digit
          let k = out.length - 1;
          while (k >= 0 && out[k] !== ' ') k--;
          if (k >= 0) out[k] = fc === '$' ? '$' : signChar(fc);
          floatPlaced = true;
        }
        out.push(d);
        significant = true;
      }
    } else if (t === '.') {
      if (allZ && !tokens.some((x) => x === '9')) out.push(' ');
      else {
        if (fc && !floatPlaced && floatStarted) {
          let k = out.length - 1;
          while (k >= 0 && out[k] !== ' ') k--;
          if (k >= 0) out[k] = fc === '$' ? '$' : signChar(fc);
          floatPlaced = true;
        }
        out.push('.');
        significant = true;
      }
    } else if (t === 'V') {
      // implied decimal point: nothing printed
    } else if (t === ',' || t === 'B' || t === '0' || t === '/') {
      const ch = t === 'B' ? ' ' : t;
      if (!significant && !afterPoint) {
        const prev = out[out.length - 1];
        out.push(prev === '*' ? '*' : ' ');
      } else out.push(ch);
    } else if (t === '+' || t === '-') {
      out.push(signChar(t));
    } else if (t === 'CR' || t === 'DB') {
      out.push(...(neg ? t : '  '));
    } else if (t === '$') {
      out.push('$');
    } else out.push(t);
  }
  if (fc && !floatPlaced && floatStarted && !v.isZero()) {
    let k = out.findIndex((c) => c !== ' ');
    if (k > 0) out[k - 1] = fc === '$' ? '$' : signChar(fc);
  }
  return out.join('').padEnd(item.size, ' ').slice(0, item.size);
}

function deEdit(s) {
  const neg = /-|CR|DB/.test(s);
  const cleaned = s.replace(/[^0-9.]/g, '');
  const d = Dec.parse(cleaned || '0') || Dec.zero();
  return neg ? d.neg() : d;
}

// ----------------------------------------------------------------------------
// Runtime
// ----------------------------------------------------------------------------
export class CobolRuntime {
  /**
   * @param {object} opts
   *  resolveProgram(name) -> program model | null
   *  readFile(assignName) -> string | null
   *  stdin: string[]
   *  maxSteps, timeoutMs, clock: Date
   */
  constructor(opts = {}) {
    this.resolveProgram = opts.resolveProgram || (() => null);
    this.readFile = opts.readFile || (() => null);
    this.stdin = [...(opts.stdin || [])];
    this.maxSteps = opts.maxSteps || 2_000_000;
    this.deadline = Date.now() + (opts.timeoutMs || 8000);
    this.clock = opts.clock || new Date();
    this.steps = 0;
    this.displays = [];
    this.outputs = {};
    this.instances = new Map();
    this.returnCode = Dec.zero();
    this.tally = Dec.zero();
    this.warnings = [];
    this.coverage = new Map(); // file -> Set(lines executed)
    this.callDepth = 0;
  }

  // ---------------- instances & storage ----------------
  instance(prog) {
    let inst = this.instances.get(prog.programId);
    if (inst) return inst;
    inst = { prog, bufs: new Map(), fdBufs: new Map(), files: new Map(), indexes: new Map(), paraIndex: new Map(), sections: new Map() };
    prog.paragraphs.forEach((p, i) => { if (!inst.paraIndex.has(p.name)) inst.paraIndex.set(p.name, i); });
    for (const s of prog.sections || []) {
      const idxs = s.paragraphs.map((n) => inst.paraIndex.get(n)).filter((x) => x !== undefined);
      if (idxs.length) inst.sections.set(s.name, { start: Math.min(...idxs), end: Math.max(...idxs) });
    }
    // allocate storage for non-linkage records
    for (const r of prog.records) {
      if (r.level === 66) continue;
      if (r.section === 'LINKAGE') continue;
      if (r.storageOf) continue;
      if (r.section === 'FILE' && r.fd) {
        let fb = inst.fdBufs.get(r.fd);
        const size = Math.max(...prog.records.filter((x) => x.fd === r.fd).map((x) => x.size || 0), 1);
        if (!fb) { fb = { buf: new Uint8Array(size).fill(SPACE), base: 0 }; inst.fdBufs.set(r.fd, fb); }
        inst.bufs.set(r, fb);
        continue;
      }
      inst.bufs.set(r, { buf: new Uint8Array(Math.max(r.size || 0, 1)), base: 0 });
    }
    for (const r of prog.records) {
      if (r.storageOf && inst.bufs.has(r.storageOf)) {
        const target = inst.bufs.get(r.storageOf);
        if ((r.size || 0) > target.buf.length) {
          const nb = new Uint8Array(r.size).fill(SPACE);
          nb.set(target.buf);
          target.buf = nb;
        }
        inst.bufs.set(r, target);
      }
    }
    // initialize: numeric zero / alphanumeric spaces, then VALUE clauses
    for (const r of prog.records) {
      if (r.section === 'LINKAGE' || r.level === 66 || r.storageOf || r.section === 'FILE') continue;
      const loc = inst.bufs.get(r);
      this.initializeItem(inst, r, loc.buf, loc.base + r.offset, { includeFiller: true });
    }
    for (const it of prog.items) {
      if (it.section === 'LINKAGE' || it.section === 'FILE' || it.level === 88 || it.level === 66) continue;
      if (!it.value) continue;
      const rec = it.record;
      const loc = inst.bufs.get(rec);
      if (!loc) continue;
      this.forEachOccurrence(it, loc.buf, loc.base + it.offset, (off) => {
        this.storeValue(inst, it, loc.buf, off, this.literalValue(it.value), { isInit: true });
      });
    }
    for (const s of prog.selects || []) {
      inst.files.set(s.name, { select: s, open: null, lines: [], pos: 0, out: [] });
    }
    this.instances.set(prog.programId, inst);
    return inst;
  }

  forEachOccurrence(item, buf, off, fn) {
    // iterate all occurrences of item's own OCCURS (and of ancestors') within a record
    const dims = item.dims || [];
    if (!dims.length) { fn(off); return; }
    const rec = (d, base) => {
      if (d === dims.length) { fn(base); return; }
      for (let k = 0; k < dims[d].count; k++) rec(d + 1, base + k * dims[d].stride);
    };
    rec(0, off);
  }

  initializeItem(inst, item, buf, off, { includeFiller = false, replacing = null } = {}) {
    // Initialize one occurrence of item at off (item.dims of ancestors already applied by caller).
    const ownOcc = item.occurs ? item.occurs.max : 1;
    for (let k = 0; k < ownOcc; k++) {
      const base = off + k * (item.occurs ? item.size : 0);
      if (item.elementary) {
        if (item.filler && !includeFiller) continue;
        if (item.usage === 'index' || item.usage === 'pointer') continue;
        const repl = replacing?.find((r) => (r.cat === 'NUMERIC' && item.category === 'numeric') || (r.cat === 'ALPHANUMERIC' && item.category === 'alphanumeric'));
        if (repl) { this.storeValue(inst, item, buf, base, this.evalOperand(inst, repl.value)); continue; }
        if (item.category === 'numeric') encodeNumeric(item, buf, base, Dec.zero());
        else if (item.category === 'numeric-edited') writeStr(buf, base, item.size, formatEdited(item, Dec.zero()));
        else writeStr(buf, base, item.size, '');
      } else {
        for (const c of item.children) {
          if (c.level === 88) continue;
          if (c.redefines) continue;
          if (c.filler && !includeFiller && c.elementary) continue;
          this.initializeItem(inst, c, buf, base + (c.offset - item.offset), { includeFiller, replacing });
        }
      }
    }
  }

  literalValue(v) {
    if (!v) return { t: 'str', s: '' };
    if (v.k === 'num') return { t: 'num', d: Dec.parse(v.v), lit: v.v };
    if (v.k === 'str') return { t: 'str', s: v.v };
    if (v.k === 'fig') return { t: 'fig', f: v.v };
    if (v.k === 'all') {
      const inner = this.literalValue(v.v);
      return { t: 'all', s: inner.t === 'str' ? inner.s : inner.t === 'fig' ? figChar(inner.f) : String(inner.lit ?? '') };
    }
    return { t: 'str', s: '' };
  }

  // ---------------- reference resolution ----------------
  findItem(inst, ref, stmt) {
    const cands = resolveRef(inst.prog, ref);
    if (cands.length === 0) {
      throw new CobolRuntimeError(`Undefined data item ${ref.name}`, stmt);
    }
    if (cands.length > 1) {
      // prefer a non-88 elementary match when ambiguity remains
      return cands.find((c) => c.level !== 88) || cands[0];
    }
    return cands[0];
  }

  locate(inst, ref, stmt) {
    const item = this.findItem(inst, ref, stmt);
    const holder = item.level === 88 ? item.parent : item;
    const rec = holder.record;
    const loc = inst.bufs.get(rec) || (rec?.storageOf && inst.bufs.get(rec.storageOf));
    if (!loc) {
      if (holder.section === 'LINKAGE') throw new CobolRuntimeError(`Linkage item ${holder.name} is not bound (program was not CALLed with it)`, stmt);
      throw new CobolRuntimeError(`No storage for ${holder.name}`, stmt);
    }
    let off = loc.base + holder.offset;
    const dims = holder.dims || [];
    const subs = ref.subs ? ref.subs.map((e) => this.subscriptValue(inst, e, stmt)) : [];
    if (subs.length) {
      if (subs.length !== dims.length) {
        throw new CobolRuntimeError(`${holder.name} needs ${dims.length} ${dims.length === 1 ? 'subscript' : 'subscripts'}, got ${subs.length}`, stmt);
      }
      for (let i = 0; i < subs.length; i++) {
        const sv = subs[i];
        if (sv < 1 || sv > dims[i].count) throw new CobolRuntimeError(`Subscript ${sv} out of range 1..${dims[i].count} for ${holder.name}`, stmt);
        off += (sv - 1) * dims[i].stride;
      }
    } else if (dims.length && !item.dimsOk) {
      // whole-table reference without subscripts (allowed for groups containing the table)
      if (holder.occurs) throw new CobolRuntimeError(`Subscript required for ${holder.name}`, stmt);
    }
    let len = holder.size;
    if (ref.refmod) {
      const st = this.subscriptValue(inst, ref.refmod.start, stmt);
      const ln = ref.refmod.len ? this.subscriptValue(inst, ref.refmod.len, stmt) : len - st + 1;
      if (st < 1 || st > len || ln < 1 || st + ln - 1 > len) throw new CobolRuntimeError(`Reference modification (${st}:${ln}) out of range for ${holder.name}`, stmt);
      off += st - 1;
      len = ln;
      return { item: holder, cond: item.level === 88 ? item : null, buf: loc.buf, off, len, refmod: true };
    }
    return { item: holder, cond: item.level === 88 ? item : null, buf: loc.buf, off, len, refmod: false };
  }

  subscriptValue(inst, e, stmt) {
    if (e.k === 'ref' && !e.subs && inst.indexes.has(e.name)) return inst.indexes.get(e.name);
    if (e.k === 'bin' && e.l.k === 'ref' && inst.indexes.has(e.l.name)) {
      const base = inst.indexes.get(e.l.name);
      const off = Number(this.numOf(inst, this.evalExpr(inst, e.r, stmt), stmt).integerPart().m);
      return e.op === '+' ? base + off : base - off;
    }
    const d = this.numOf(inst, this.evalExpr(inst, e, stmt), stmt);
    return Number(d.integerPart().m);
  }

  // ---------------- values ----------------
  /** Evaluate an operand to a typed value. */
  evalOperand(inst, op, stmt) {
    if (!op) return { t: 'str', s: '' };
    switch (op.k) {
      case 'num': return { t: 'num', d: Dec.parse(op.v), lit: op.v };
      case 'str': return { t: 'str', s: op.v };
      case 'fig': return { t: 'fig', f: op.v };
      case 'all': return this.literalValue(op);
      case 'ref': {
        if (op.name === 'RETURN-CODE') return { t: 'num', d: this.returnCode };
        if (op.name === 'TALLY') return { t: 'num', d: this.tally };
        if (inst.indexes.has(op.name) && !resolveRef(inst.prog, op).length) return { t: 'num', d: new Dec(BigInt(inst.indexes.get(op.name)), 0) };
        const loc = this.locate(inst, op, stmt);
        if (loc.cond) return { t: 'bool', b: this.condNameTrue(inst, loc) };
        return { t: 'item', loc };
      }
      case 'func': return this.callFunction(inst, op, stmt);
      case 'lengthof': {
        const loc = this.locate(inst, op.ref, stmt);
        return { t: 'num', d: new Dec(BigInt(loc.len), 0) };
      }
      case 'bin': case 'neg': case 'paren':
        return { t: 'num', d: this.numOf(inst, this.evalExpr(inst, op, stmt), stmt) };
      default:
        throw new CobolRuntimeError(`Unsupported operand ${op.k}`, stmt);
    }
  }

  evalExpr(inst, e, stmt) {
    if (!e) return { t: 'num', d: Dec.zero() };
    if (e.k === 'paren') return this.evalExpr(inst, e.e, stmt);
    if (e.k === 'neg') return { t: 'num', d: this.numOf(inst, this.evalExpr(inst, e.e, stmt), stmt).neg() };
    if (e.k === 'bin') {
      const a = this.numOf(inst, this.evalExpr(inst, e.l, stmt), stmt);
      const b = this.numOf(inst, this.evalExpr(inst, e.r, stmt), stmt);
      switch (e.op) {
        case '+': return { t: 'num', d: a.add(b) };
        case '-': return { t: 'num', d: a.sub(b) };
        case '*': return { t: 'num', d: a.mul(b) };
        case '/': return { t: 'num', d: a.div(b) };
        case '**': return { t: 'num', d: a.pow(b) };
        default: throw new CobolRuntimeError(`Unknown operator ${e.op}`, stmt);
      }
    }
    return this.evalOperand(inst, e, stmt);
  }

  numOf(inst, v, stmt) {
    switch (v.t) {
      case 'num': return v.d;
      case 'fig': if (v.f === 'ZERO') return Dec.zero(); throw new CobolRuntimeError(`Figurative ${v.f} used as a number`, stmt);
      case 'str': { const d = Dec.parse(v.s.trim()); if (d) return d; throw new CobolRuntimeError(`Non-numeric value '${v.s}' used in arithmetic`, stmt); }
      case 'item': {
        const { item, buf, off, len, refmod } = v.loc;
        if (!refmod && item.category === 'numeric') return decodeNumeric(item, buf, off);
        if (!refmod && item.category === 'numeric-edited') return deEdit(latin1(buf, off, len));
        const s = latin1(buf, off, len);
        const d = Dec.parse(s.trim() === '' ? '0' : s.trim());
        if (d) return d;
        throw new CobolRuntimeError(`${item.name} contains non-numeric data '${s}'`, stmt);
      }
      case 'bool': throw new CobolRuntimeError('Condition used as a number', stmt);
      default: return Dec.zero();
    }
  }

  /** Alphanumeric view used for alphanumeric moves and comparisons. */
  strOf(v) {
    switch (v.t) {
      case 'str': return v.s;
      case 'num': {
        const lit = v.lit ?? v.d.toPlain();
        return lit.replace(/^[+-]/, '').replace('.', '');
      }
      case 'fig': return figChar(v.f);
      case 'all': return v.s;
      case 'item': {
        const { item, buf, off, len, refmod } = v.loc;
        if (!refmod && item.category === 'numeric' && item.elementary) {
          // the item's digits, unsigned
          const d = decodeNumeric(item, buf, off).abs();
          return d.m.toString().padStart(item.digits, '0').slice(-item.digits);
        }
        return latin1(buf, off, len);
      }
      default: return '';
    }
  }

  /** Text shown by DISPLAY. */
  displayOf(v) {
    switch (v.t) {
      case 'str': return v.s;
      case 'num': return v.lit ? v.lit.replace(/^\+/, '') : v.d.toPlain();
      case 'fig': return figChar(v.f);
      case 'all': return v.s;
      case 'bool': return v.b ? 'TRUE' : 'FALSE';
      case 'item': {
        const { item, buf, off, len, refmod } = v.loc;
        if (!refmod && item.elementary && item.category === 'numeric') {
          const d = decodeNumeric(item, buf, off);
          const scale = Math.max(item.scale || 0, 0);
          const intDigits = Math.max(item.digits - scale, 0);
          const a = d.abs();
          const ds = a.m.toString().padStart(item.digits, '0').slice(-item.digits);
          const txt = scale > 0 ? `${ds.slice(0, intDigits)}.${ds.slice(intDigits)}` : ds;
          return item.signed ? (d.sign() < 0 ? '-' : '+') + txt : txt;
        }
        return latin1(buf, off, len).replace(/[\x00-\x1f\x7f-\xff]/g, '.');
      }
      default: return '';
    }
  }

  // ---------------- stores ----------------
  /**
   * Store a typed value into an elementary or group item (MOVE semantics).
   * Returns { sizeError }.
   */
  storeValue(inst, item, buf, off, v, { rounded = false, len = null, refmod = false, isInit = false } = {}) {
    const size = len ?? item.size;
    if (refmod || !item.elementary) {
      // alphanumeric (group / reference-modified) move
      if (v.t === 'fig' || v.t === 'all') {
        const pat = v.t === 'fig' ? figChar(v.f) : v.s;
        let s = '';
        while (s.length < size) s += pat;
        writeStr(buf, off, size, s.slice(0, size));
      } else if (v.t === 'item' && !v.loc.refmod && v.loc.item.category === 'numeric' && v.loc.item.elementary && v.loc.item.usage !== 'display') {
        // group move from a binary/packed item copies raw bytes
        const src = v.loc;
        for (let i = 0; i < size; i++) buf[off + i] = i < src.len ? src.buf[src.off + i] : SPACE;
      } else {
        const s = v.t === 'item' ? latin1(v.loc.buf, v.loc.off, v.loc.len) : this.strOf(v);
        writeStr(buf, off, size, s);
      }
      return { sizeError: false };
    }
    const cat = item.category;
    if (cat === 'numeric') {
      if (v.t === 'fig' && v.f !== 'ZERO') {
        writeStr(buf, off, size, figChar(v.f).repeat(size));
        return { sizeError: false };
      }
      let d;
      if (v.t === 'str' || (v.t === 'item' && v.loc.item.category !== 'numeric' && v.loc.item.category !== 'numeric-edited')) {
        const s = v.t === 'str' ? v.s : latin1(v.loc.buf, v.loc.off, v.loc.len);
        const t = s.trim();
        d = Dec.parse(t === '' ? '0' : t);
        if (!d) {
          const digits = s.replace(/[^0-9]/g, '');
          d = new Dec(BigInt(digits || '0'), 0);
        }
        if (isInit && v.t === 'str') {
          // VALUE 'literal' on a numeric item: store the characters verbatim
          writeStr(buf, off, size, s.padStart(size, '0').slice(-size));
          return { sizeError: false };
        }
      } else {
        d = this.numOf(inst, v);
      }
      return this.storeNumber(item, buf, off, d, { rounded });
    }
    if (cat === 'numeric-edited') {
      let d;
      if (v.t === 'str' && isInit) { writeStr(buf, off, size, v.s); return { sizeError: false }; }
      if (v.t === 'fig' && v.f !== 'ZERO') { writeStr(buf, off, size, figChar(v.f).repeat(size)); return { sizeError: false }; }
      d = v.t === 'str' ? (Dec.parse(v.s.trim()) || deEdit(v.s)) : this.numOf(inst, v);
      const scaled = d.rescale(item.scale, rounded);
      const maxInt = item.digits - item.scale;
      let sizeError = scaled.intDigits() > maxInt;
      let stored = scaled;
      if (sizeError) stored = new Dec(scaled.m % pow10(item.digits), scaled.s);
      writeStr(buf, off, size, formatEdited(item, stored));
      return { sizeError };
    }
    // alphanumeric / alphabetic
    let s;
    if (v.t === 'fig' || v.t === 'all') {
      const pat = v.t === 'fig' ? figChar(v.f) : v.s;
      s = '';
      while (s.length < size) s += pat;
      s = s.slice(0, size);
    } else s = this.strOf(v);
    if (item.justified && s.length < size) s = s.padStart(size, ' ');
    else if (item.justified && s.length > size) s = s.slice(s.length - size);
    writeStr(buf, off, size, s);
    return { sizeError: false };
  }

  storeNumber(item, buf, off, d, { rounded = false } = {}) {
    let v = d.rescale(Math.max(item.scale || 0, 0), rounded);
    if (!item.signed && item.usage !== 'float4' && item.usage !== 'float8') v = v.abs();
    const maxInt = item.digits - Math.max(item.scale || 0, 0);
    let sizeError = false;
    if (item.usage !== 'float4' && item.usage !== 'float8' && v.intDigits() > maxInt) {
      sizeError = true;
      v = new Dec(v.m % pow10(item.digits), v.s);
    }
    encodeNumeric(item, buf, off, v);
    return { sizeError, value: v };
  }

  /** Store into a reference with arithmetic semantics (honours ROUNDED). */
  storeArith(inst, ref, d, rounded, stmt, { dryRun = false } = {}) {
    if (ref.name === 'RETURN-CODE') { this.returnCode = d.rescale(0, rounded); return { sizeError: false }; }
    const loc = this.locate(inst, ref, stmt);
    const item = loc.item;
    if (item.category === 'numeric') {
      const v = d.rescale(Math.max(item.scale || 0, 0), rounded);
      const maxInt = item.digits - Math.max(item.scale || 0, 0);
      const sizeError = !['float4', 'float8'].includes(item.usage) && v.intDigits() > maxInt;
      if (dryRun) return { sizeError };
      if (sizeError) return { sizeError, pending: () => this.storeNumber(item, loc.buf, loc.off, d, { rounded }) };
      this.storeNumber(item, loc.buf, loc.off, d, { rounded });
      return { sizeError: false };
    }
    if (item.category === 'numeric-edited') {
      if (dryRun) return { sizeError: false };
      return this.storeValue(inst, item, loc.buf, loc.off, { t: 'num', d }, { rounded });
    }
    throw new CobolRuntimeError(`${item.name} is not numeric and cannot receive an arithmetic result`, stmt);
  }

  moveTo(inst, v, ref, stmt) {
    if (ref.name === 'RETURN-CODE') { this.returnCode = this.numOf(inst, v, stmt).rescale(0); return; }
    const loc = this.locate(inst, ref, stmt);
    if (loc.cond) throw new CobolRuntimeError(`Cannot MOVE to condition-name ${ref.name}`, stmt);
    this.storeValue(inst, loc.item, loc.buf, loc.off, v, { len: loc.len, refmod: loc.refmod });
  }

  // ---------------- conditions ----------------
  condNameTrue(inst, loc) {
    const c = loc.cond;
    const parentVal = { t: 'item', loc: { ...loc, cond: null } };
    for (const { v, thru } of c.values || []) {
      const lo = this.literalValue(v);
      if (thru) {
        const hi = this.literalValue(thru);
        if (this.compare(inst, parentVal, lo) >= 0 && this.compare(inst, parentVal, hi) <= 0) return true;
      } else if (this.compare(inst, parentVal, lo) === 0) return true;
    }
    return false;
  }

  isNumericVal(v) {
    if (v.t === 'num') return true;
    if (v.t === 'item') return !v.loc.refmod && v.loc.item.elementary && v.loc.item.category === 'numeric';
    return false;
  }

  compare(inst, a, b, stmt) {
    const an = this.isNumericVal(a);
    const bn = this.isNumericVal(b);
    if ((an && bn) || (an && b.t === 'fig' && b.f === 'ZERO') || (bn && a.t === 'fig' && a.f === 'ZERO')) {
      return this.numOf(inst, a, stmt).cmp(this.numOf(inst, b, stmt));
    }
    // alphanumeric comparison, shorter operand padded with spaces
    const fill = (v, n) => {
      const pat = v.t === 'fig' ? figChar(v.f) : v.s;
      let s = '';
      while (s.length < n) s += pat;
      return s.slice(0, n);
    };
    let sa = (a.t === 'fig' || a.t === 'all') ? null : this.strOf(a);
    let sb = (b.t === 'fig' || b.t === 'all') ? null : this.strOf(b);
    if (sa === null && sb === null) { sa = ''; sb = ''; }
    if (sa === null) sa = fill(a, sb.length || 1);
    if (sb === null) sb = fill(b, sa.length || 1);
    const n = Math.max(sa.length, sb.length);
    sa = sa.padEnd(n, ' ');
    sb = sb.padEnd(n, ' ');
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  evalCond(inst, c, stmt) {
    switch (c.k) {
      case 'or': return this.evalCond(inst, c.l, stmt) || this.evalCond(inst, c.r, stmt);
      case 'and': return this.evalCond(inst, c.l, stmt) && this.evalCond(inst, c.r, stmt);
      case 'not': return !this.evalCond(inst, c.c, stmt);
      case 'group': return this.evalCond(inst, c.c, stmt);
      case 'cond': {
        const loc = this.locate(inst, c.ref, stmt);
        if (!loc.cond) throw new CobolRuntimeError(`${c.ref.name} is not a condition-name`, stmt);
        return this.condNameTrue(inst, loc);
      }
      case 'rel': {
        const a = this.evalExpr(inst, c.l, stmt);
        const b = this.evalExpr(inst, c.r, stmt);
        const r = this.compare(inst, a, b, stmt);
        let res;
        switch (c.op) {
          case '=': res = r === 0; break;
          case '>': res = r > 0; break;
          case '<': res = r < 0; break;
          case '>=': res = r >= 0; break;
          case '<=': res = r <= 0; break;
          default: res = false;
        }
        return c.neg ? !res : res;
      }
      case 'class': {
        const v = this.evalExpr(inst, c.e, stmt);
        let res;
        if (c.cls === 'NUMERIC') {
          if (v.t === 'item' && v.loc.item.category === 'numeric' && v.loc.item.usage === 'display' && !v.loc.refmod) {
            const s = latin1(v.loc.buf, v.loc.off, v.loc.len);
            res = v.loc.item.signed ? /^[+-]?[0-9]*[0-9{}A-R]?[+-]?$/.test(s) && !/ /.test(s) : /^[0-9]+$/.test(s);
          } else if (v.t === 'item' && v.loc.item.category === 'numeric') res = true;
          else res = /^[0-9]+$/.test(this.strOf(v));
        } else if (c.cls === 'ALPHABETIC') res = /^[A-Za-z ]*$/.test(this.strOf(v));
        else if (c.cls === 'ALPHABETIC-UPPER') res = /^[A-Z ]*$/.test(this.strOf(v));
        else res = /^[a-z ]*$/.test(this.strOf(v));
        return c.neg ? !res : res;
      }
      case 'sign': {
        const d = this.numOf(inst, this.evalExpr(inst, c.e, stmt), stmt);
        const sg = d.sign();
        const res = c.sign === 'POSITIVE' ? sg > 0 : c.sign === 'NEGATIVE' ? sg < 0 : sg === 0;
        return c.neg ? !res : res;
      }
      default: throw new CobolRuntimeError(`Unsupported condition ${c.k}`, stmt);
    }
  }

  // ---------------- execution ----------------
  tick(stmt) {
    this.steps++;
    if (this.steps > this.maxSteps) throw new CobolRuntimeError(`Execution limit of ${this.maxSteps} statements exceeded (possible infinite loop)`, stmt);
    if ((this.steps & 1023) === 0 && Date.now() > this.deadline) throw new CobolRuntimeError('Execution time limit exceeded (possible infinite loop)', stmt);
    if (stmt.file) {
      let set = this.coverage.get(stmt.file);
      if (!set) { set = new Set(); this.coverage.set(stmt.file, set); }
      set.add(stmt.line);
    }
  }

  execList(inst, stmts) {
    for (const s of stmts) this.exec(inst, s);
  }

  runParagraphs(inst, startIdx, endIdx) {
    const paras = inst.prog.paragraphs;
    let pc = startIdx;
    while (pc < paras.length) {
      const pg = paras[pc];
      try {
        for (const sentence of pg.sentences) {
          try { this.execList(inst, sentence); } catch (e) { if (e instanceof NextSentence) continue; throw e; }
        }
      } catch (e) {
        if (e instanceof GoTo) { pc = e.idx; continue; }
        if (e instanceof ExitParagraph) { /* fall through to end of paragraph */ }
        else if (e instanceof ExitSection) {
          const sec = pg.section && inst.sections.get(pg.section);
          if (sec) pc = sec.end;
        } else throw e;
      }
      if (pc === endIdx) return;
      pc++;
    }
    // fell off the end of the PROCEDURE DIVISION
    throw new Goback();
  }

  performTarget(inst, name, thru, stmt) {
    const range = (n) => {
      if (inst.sections.has(n)) return inst.sections.get(n);
      const i = inst.paraIndex.get(n);
      if (i === undefined) throw new CobolRuntimeError(`Paragraph or section ${n} not found`, stmt);
      return { start: i, end: i };
    };
    const a = range(name);
    const b = thru ? range(thru) : a;
    this.runParagraphs(inst, a.start, b.end);
  }

  exec(inst, s) {
    this.tick(s);
    const h = this[`x_${s.type.replace(/-/g, '_')}`];
    if (!h) throw new CobolRuntimeError(`Statement ${s.verb || s.type} is not supported by the built-in runtime`, s);
    h.call(this, inst, s);
  }

  x_CONTINUE() {}
  x_NEXT_SENTENCE() { throw new NextSentence(); }
  x_UNSUPPORTED(inst, s) { throw new CobolRuntimeError(`Statement ${s.verb} is not supported by the built-in runtime`, s); }
  x_EXEC(inst, s) { throw new CobolRuntimeError(`EXEC ${s.kind} requires the target environment (not available in the built-in runtime)`, s); }

  x_MOVE(inst, s) {
    if (s.corresponding) return this.moveCorresponding(inst, s);
    const v = this.evalOperand(inst, s.src, s);
    // snapshot item sources so overlapping moves behave like a temporary
    const src = v.t === 'item' ? { t: 'str', s: latin1(v.loc.buf, v.loc.off, v.loc.len), orig: v } : v;
    for (const t of s.targets) this.moveTo(inst, src.orig ? this.snapshotItem(src) : src, t, s);
  }
  snapshotItem(src) {
    const o = src.orig.loc;
    const buf = new Uint8Array(o.len);
    for (let i = 0; i < o.len; i++) buf[i] = o.buf[o.off + i];
    return { t: 'item', loc: { ...o, buf, off: 0 } };
  }
  moveCorresponding(inst, s) {
    const srcLoc = this.locate(inst, s.src, s);
    for (const t of s.targets) {
      const dstLoc = this.locate(inst, t, s);
      for (const sc of srcLoc.item.children) {
        if (sc.filler || sc.level === 88) continue;
        const dc = dstLoc.item.children.find((x) => x.name === sc.name && x.level !== 88);
        if (!dc || !sc.elementary || !dc.elementary) continue;
        const v = { t: 'item', loc: { item: sc, buf: srcLoc.buf, off: srcLoc.off + (sc.offset - srcLoc.item.offset), len: sc.size } };
        this.storeValue(inst, dc, dstLoc.buf, dstLoc.off + (dc.offset - dstLoc.item.offset), v);
      }
    }
  }

  arithmetic(inst, s, pairs) {
    // pairs: [{ ref, rounded, compute: () => Dec }]
    let anySize = false;
    const results = [];
    for (const p of pairs) {
      let d;
      try { d = p.compute(); } catch (e) {
        if (e instanceof DivideByZero) { anySize = true; results.push(null); continue; }
        throw e;
      }
      results.push(d);
    }
    for (let i = 0; i < pairs.length; i++) {
      if (results[i] === null) continue;
      const r = this.storeArith(inst, pairs[i].ref, results[i], pairs[i].rounded, s, { dryRun: true });
      if (r.sizeError) {
        anySize = true;
        if (!s.onSizeError) this.storeArith(inst, pairs[i].ref, results[i], pairs[i].rounded, s).pending?.();
        continue;
      }
      this.storeArith(inst, pairs[i].ref, results[i], pairs[i].rounded, s);
    }
    if (anySize) {
      if (s.onSizeError) this.execList(inst, s.onSizeError);
      else this.warnings.push({ line: s.line, file: s.file, message: `Size error in ${s.type} (result truncated)` });
    } else if (s.notOnSizeError) this.execList(inst, s.notOnSizeError);
  }

  num(inst, op, s) { return this.numOf(inst, this.evalExpr(inst, op, s), s); }

  x_COMPUTE(inst, s) {
    let value;
    let divZero = false;
    try { value = this.num(inst, s.expr, s); } catch (e) { if (e instanceof DivideByZero) divZero = true; else throw e; }
    if (divZero) {
      if (s.onSizeError) this.execList(inst, s.onSizeError);
      else throw new CobolRuntimeError('Division by zero in COMPUTE', s);
      return;
    }
    this.arithmetic(inst, s, s.targets.map((t) => ({ ref: t.ref, rounded: t.rounded, compute: () => value })));
  }

  x_ADD(inst, s) {
    let sum = Dec.zero();
    for (const o of s.operands) sum = sum.add(this.num(inst, o, s));
    if (s.giving.length) {
      for (const t of s.to) sum = sum.add(this.num(inst, t.ref, s));
      return this.arithmetic(inst, s, s.giving.map((g) => ({ ref: g.ref, rounded: g.rounded, compute: () => sum })));
    }
    this.arithmetic(inst, s, s.to.map((t) => ({ ref: t.ref, rounded: t.rounded, compute: () => this.num(inst, t.ref, s).add(sum) })));
  }

  x_SUBTRACT(inst, s) {
    let sum = Dec.zero();
    for (const o of s.operands) sum = sum.add(this.num(inst, o, s));
    if (s.giving.length) {
      const base = s.fromValue ? this.num(inst, s.fromValue, s) : this.num(inst, s.from[0].ref, s);
      return this.arithmetic(inst, s, s.giving.map((g) => ({ ref: g.ref, rounded: g.rounded, compute: () => base.sub(sum) })));
    }
    this.arithmetic(inst, s, s.from.map((t) => ({ ref: t.ref, rounded: t.rounded, compute: () => this.num(inst, t.ref, s).sub(sum) })));
  }

  x_MULTIPLY(inst, s) {
    const a = this.num(inst, s.a, s);
    if (s.giving.length) {
      const b = this.num(inst, s.b, s);
      return this.arithmetic(inst, s, s.giving.map((g) => ({ ref: g.ref, rounded: g.rounded, compute: () => a.mul(b) })));
    }
    this.arithmetic(inst, s, s.by.map((t) => ({ ref: t.ref, rounded: t.rounded, compute: () => this.num(inst, t.ref, s).mul(a) })));
  }

  x_DIVIDE(inst, s) {
    const a = this.num(inst, s.a, s);
    if (s.giving.length) {
      const b = this.num(inst, s.b, s);
      const [dividend, divisor] = s.form === 'into' ? [b, a] : [a, b];
      const pairs = s.giving.map((g) => ({ ref: g.ref, rounded: g.rounded, compute: () => dividend.div(divisor) }));
      this.arithmetic(inst, s, pairs);
      if (s.remainder && !divisor.isZero()) {
        const gItem = this.locate(inst, s.giving[0].ref, s).item;
        const q = dividend.div(divisor).rescale(Math.max(gItem.scale || 0, 0), false);
        const rem = dividend.sub(q.mul(divisor));
        this.storeArith(inst, s.remainder, rem, false, s);
      }
      return;
    }
    this.arithmetic(inst, s, s.into.map((t) => ({ ref: t.ref, rounded: t.rounded, compute: () => this.num(inst, t.ref, s).div(a) })));
  }

  x_IF(inst, s) {
    if (this.evalCond(inst, s.cond, s)) this.execList(inst, s.then);
    else if (s.else) this.execList(inst, s.else);
  }

  x_EVALUATE(inst, s) {
    const subjVals = s.subjects.map((sub) => {
      if (sub.k === 'bool') return { bool: sub.v };
      if (sub.k === 'condsubj') return { bool: this.evalCond(inst, sub.c, s) };
      return { val: this.evalExpr(inst, sub.e, s) };
    });
    const matchObj = (o, sv) => {
      if (o.k === 'any') return true;
      if (o.k === 'bool') return sv.bool !== undefined ? sv.bool === o.v : false;
      if (o.k === 'cond') {
        const r = this.evalCond(inst, o.c, s);
        return sv.bool !== undefined ? r === sv.bool : r;
      }
      if (sv.bool !== undefined) return false;
      if (o.k === 'value') {
        const r = this.compare(inst, sv.val, this.evalExpr(inst, o.e, s), s) === 0;
        return o.neg ? !r : r;
      }
      if (o.k === 'range') {
        const lo = this.compare(inst, sv.val, this.evalExpr(inst, o.from, s), s) >= 0;
        const hi = this.compare(inst, sv.val, this.evalExpr(inst, o.to, s), s) <= 0;
        return o.neg ? !(lo && hi) : lo && hi;
      }
      return false;
    };
    for (const w of s.whens) {
      for (const set of w.objectSets) {
        if (set.every((o, i) => matchObj(o, subjVals[i] || subjVals[0]))) {
          this.execList(inst, w.stmts);
          return;
        }
      }
    }
    if (s.other) this.execList(inst, s.other);
  }

  x_PERFORM(inst, s) {
    const body = () => {
      if (s.target) this.performTarget(inst, s.target, s.thru, s);
      else {
        try { this.execList(inst, s.inline); } catch (e) {
          if (e instanceof ExitPerform && e.cycle) return;
          throw e;
        }
      }
    };
    try {
      if (s.times) {
        const n = Number(this.num(inst, s.times, s).integerPart().m);
        for (let i = 0; i < n; i++) body();
      } else if (s.until) {
        if (s.testAfter) { do body(); while (!this.evalCond(inst, s.until, s)); }
        else while (!this.evalCond(inst, s.until, s)) body();
      } else if (s.varying) {
        const vary = (level) => {
          const v = s.varying[level];
          this.setNumericRef(inst, v.ref, this.num(inst, v.from, s), s);
          for (;;) {
            if (!s.testAfter && this.evalCond(inst, v.until, s)) break;
            if (level + 1 < s.varying.length) vary(level + 1);
            else body();
            if (s.testAfter && this.evalCond(inst, v.until, s)) break;
            const cur = this.num(inst, v.ref, s);
            this.setNumericRef(inst, v.ref, cur.add(this.num(inst, v.by, s)), s);
          }
        };
        vary(0);
      } else body();
    } catch (e) {
      if (e instanceof ExitPerform && !e.cycle && !s.target) return;
      throw e;
    }
  }

  setNumericRef(inst, ref, d, s) {
    if (inst.indexes.has(ref.name) && !resolveRef(inst.prog, ref).length) { inst.indexes.set(ref.name, Number(d.integerPart().m)); return; }
    this.storeArith(inst, ref, d, false, s).pending?.();
  }

  x_EXIT(inst, s) {
    if (s.kind === 'PROGRAM') { if (this.callDepth > 0) throw new Goback(); return; }
    if (s.kind === 'PARAGRAPH') throw new ExitParagraph();
    if (s.kind === 'SECTION') throw new ExitSection();
    if (s.kind === 'PERFORM') throw new ExitPerform(!!s.cycle);
  }
  x_GOBACK() { throw new Goback(); }
  x_STOP(inst, s) {
    if (s.run) throw new StopRun();
    // STOP literal: display and continue
    this.displays.push(this.displayOf(this.evalOperand(inst, s.literal, s)));
  }
  x_GO(inst, s) {
    let target = s.targets[0];
    if (s.dependingOn) {
      const k = Number(this.num(inst, s.dependingOn, s).integerPart().m);
      if (k < 1 || k > s.targets.length) return; // falls through
      target = s.targets[k - 1];
    }
    let idx = inst.paraIndex.get(target);
    if (idx === undefined && inst.sections.has(target)) idx = inst.sections.get(target).start;
    if (idx === undefined) throw new CobolRuntimeError(`GO TO target ${target} not found`, s);
    throw new GoTo(idx);
  }

  x_DISPLAY(inst, s) {
    const text = s.items.map((o) => this.displayOf(this.evalOperand(inst, o, s))).join('');
    if (s.noAdvancing && this.displays.length && this.pendingNoAdv) this.displays[this.displays.length - 1] += text;
    else if (this.pendingNoAdv && this.displays.length) this.displays[this.displays.length - 1] += text;
    else this.displays.push(text);
    this.pendingNoAdv = !!s.noAdvancing;
    if (this.displays.length > 20000) throw new CobolRuntimeError('Too much DISPLAY output (limit 20000 lines)', s);
  }

  x_ACCEPT(inst, s) {
    const d = this.clock;
    const p2 = (n) => String(n).padStart(2, '0');
    let v;
    const yyyy = String(d.getFullYear());
    const start = new Date(d.getFullYear(), 0, 0);
    const doy = String(Math.floor((d - start) / 86400000)).padStart(3, '0');
    switch (s.from) {
      case 'DATE': v = s.format === 'YYYYMMDD' ? `${yyyy}${p2(d.getMonth() + 1)}${p2(d.getDate())}` : `${yyyy.slice(2)}${p2(d.getMonth() + 1)}${p2(d.getDate())}`; break;
      case 'DAY': v = s.format === 'YYYYDDD' ? `${yyyy}${doy}` : `${yyyy.slice(2)}${doy}`; break;
      case 'TIME': v = `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}${p2(Math.floor(d.getMilliseconds() / 10))}`; break;
      case 'DAY-OF-WEEK': v = String(((d.getDay() + 6) % 7) + 1); break;
      default: v = this.stdin.length ? this.stdin.shift() : '';
    }
    const loc = this.locate(inst, s.target, s);
    const isNum = loc.item.category === 'numeric' && ['DATE', 'DAY', 'TIME', 'DAY-OF-WEEK'].includes(s.from);
    this.storeValue(inst, loc.item, loc.buf, loc.off, isNum ? { t: 'num', d: Dec.parse(v) } : { t: 'str', s: v }, { len: loc.len, refmod: loc.refmod });
  }

  x_INITIALIZE(inst, s) {
    for (const t of s.targets) {
      const loc = this.locate(inst, t, s);
      if (loc.refmod) { writeStr(loc.buf, loc.off, loc.len, ''); continue; }
      const item = loc.item;
      // initialize this occurrence (do not iterate the item's own OCCURS when subscripted)
      if (item.occurs && t.subs) {
        const clone = { ...item, occurs: null };
        this.initializeItem(inst, clone, loc.buf, loc.off, { replacing: s.replacing });
      } else this.initializeItem(inst, item, loc.buf, loc.off, { replacing: s.replacing });
    }
  }

  x_SET(inst, s) {
    for (const t of s.targets) {
      if (s.form === 'true') {
        const loc = this.locate(inst, t, s);
        if (!loc.cond) throw new CobolRuntimeError(`${t.name} is not a condition-name`, s);
        const first = loc.cond.values[0];
        this.storeValue(inst, loc.item, loc.buf, loc.off, this.literalValue(first.v), { isInit: false });
        continue;
      }
      if (s.form === 'false') throw new CobolRuntimeError('SET ... TO FALSE requires a WHEN SET TO FALSE clause (not supported)', s);
      const isIndex = !resolveRef(inst.prog, t).length;
      if (isIndex) {
        const cur = inst.indexes.get(t.name) || 1;
        const n = Number(this.num(inst, s.value, s).integerPart().m);
        inst.indexes.set(t.name, s.form === 'to' ? n : s.form === 'up' ? cur + n : cur - n);
        continue;
      }
      const loc = this.locate(inst, t, s);
      if (s.form === 'to') this.storeValue(inst, loc.item, loc.buf, loc.off, this.evalOperand(inst, s.value, s));
      else {
        const cur = this.num(inst, t, s);
        const n = this.num(inst, s.value, s);
        this.storeArith(inst, t, s.form === 'up' ? cur.add(n) : cur.sub(n), false, s);
      }
    }
  }

  x_STRING(inst, s) {
    const dst = this.locate(inst, s.into, s);
    let ptr = s.pointer ? Number(this.num(inst, s.pointer, s).integerPart().m) : 1;
    let overflow = ptr < 1 || ptr > dst.len;
    for (const src of s.sources) {
      if (overflow) break;
      const delim = src.delimiter.k === 'size' ? null : this.strOf(this.evalOperand(inst, src.delimiter, s));
      for (const o of src.ops) {
        let text = this.strOf(this.evalOperand(inst, o, s));
        if (delim !== null && delim.length) { const k = text.indexOf(delim); if (k >= 0) text = text.slice(0, k); }
        for (const ch of text) {
          if (ptr > dst.len) { overflow = true; break; }
          dst.buf[dst.off + ptr - 1] = ch.charCodeAt(0) & 0xff;
          ptr++;
        }
        if (overflow) break;
      }
    }
    if (s.pointer) this.storeArith(inst, s.pointer, new Dec(BigInt(ptr), 0), false, s);
    if (overflow && s.onOverflow) this.execList(inst, s.onOverflow);
    else if (!overflow && s.notOnOverflow) this.execList(inst, s.notOnOverflow);
  }

  x_UNSTRING(inst, s) {
    const srcText = this.strOf(this.evalOperand(inst, s.src, s));
    let ptr = s.pointer ? Number(this.num(inst, s.pointer, s).integerPart().m) : 1;
    const delims = s.delims.map((d) => ({ all: d.all, v: this.strOf(this.evalOperand(inst, d.v, s)) }));
    let tally = 0;
    let idx = 0;
    while (idx < s.into.length && ptr <= srcText.length) {
      let end = srcText.length;
      let matched = null;
      for (const d of delims) {
        const k = srcText.indexOf(d.v, ptr - 1);
        if (k >= 0 && k < end) { end = k; matched = d; }
      }
      const piece = srcText.slice(ptr - 1, end);
      const target = s.into[idx];
      this.moveTo(inst, { t: 'str', s: piece }, target.ref, s);
      if (target.countIn) this.storeArith(inst, target.countIn, new Dec(BigInt(piece.length), 0), false, s);
      if (target.delimiterIn) this.moveTo(inst, { t: 'str', s: matched ? matched.v : '' }, target.delimiterIn, s);
      ptr = end + 1 + (matched ? matched.v.length - 1 : 0);
      if (matched) {
        ptr = end + matched.v.length + 1;
        if (matched.all) while (srcText.startsWith(matched.v, ptr - 1)) ptr += matched.v.length;
      } else ptr = srcText.length + 1;
      idx++;
      tally++;
    }
    if (s.pointer) this.storeArith(inst, s.pointer, new Dec(BigInt(ptr), 0), false, s);
    if (s.tallying) this.storeArith(inst, s.tallying, this.num(inst, s.tallying, s).add(new Dec(BigInt(tally), 0)), false, s);
    const overflow = ptr <= srcText.length;
    if (overflow && s.onOverflow) this.execList(inst, s.onOverflow);
    else if (!overflow && s.notOnOverflow) this.execList(inst, s.notOnOverflow);
  }

  x_INSPECT(inst, s) {
    const loc = this.locate(inst, s.target, s);
    let text = latin1(loc.buf, loc.off, loc.len);
    const region = (it) => {
      let a = 0;
      let b = text.length;
      if (it.after) { const v = this.strOf(this.evalOperand(inst, it.after, s)); const k = text.indexOf(v); a = k >= 0 ? k + v.length : text.length; }
      if (it.before) { const v = this.strOf(this.evalOperand(inst, it.before, s)); const k = text.indexOf(v, a); b = k >= 0 ? k : text.length; }
      return [a, b];
    };
    if (s.tallying) {
      for (const t of s.tallying) {
        let count = 0;
        for (const it of t.items) {
          const [a, b] = region(it);
          const seg = text.slice(a, b);
          if (it.mode === 'CHARACTERS') count += seg.length;
          else {
            const v = this.strOf(this.evalOperand(inst, it.value, s));
            if (!v) continue;
            if (it.mode === 'ALL') { let k = 0; while ((k = seg.indexOf(v, k)) >= 0) { count++; k += v.length; } }
            else { let k = 0; while (seg.startsWith(v, k)) { count++; k += v.length; } }
          }
        }
        this.storeArith(inst, t.counter, this.num(inst, t.counter, s).add(new Dec(BigInt(count), 0)), false, s);
      }
    }
    if (s.replacing) {
      for (const it of s.replacing) {
        const [a, b] = region(it);
        const by = this.strOf(this.evalOperand(inst, it.by, s));
        let seg = text.slice(a, b);
        if (it.mode === 'CHARACTERS') seg = by[0].repeat(seg.length);
        else {
          const v = this.evalOperand(inst, it.value, s);
          const vs = v.t === 'fig' ? figChar(v.f) : this.strOf(v);
          const bys = by.length < vs.length ? by.padEnd(vs.length, by[0] || ' ') : by.slice(0, vs.length);
          if (it.mode === 'ALL') seg = seg.split(vs).join(bys);
          else if (it.mode === 'FIRST') seg = seg.replace(vs, bys);
          else { let k = 0; let out = ''; while (seg.startsWith(vs, k)) { out += bys; k += vs.length; } seg = out + seg.slice(k); }
        }
        text = text.slice(0, a) + seg + text.slice(b);
      }
      writeStr(loc.buf, loc.off, loc.len, text);
    }
    if (s.converting) {
      const from = this.strOf(this.evalOperand(inst, s.converting.from, s));
      const to = this.strOf(this.evalOperand(inst, s.converting.to, s));
      const [a, b] = region(s.converting);
      let seg = '';
      for (const ch of text.slice(a, b)) { const k = from.indexOf(ch); seg += k >= 0 ? (to[k] ?? ch) : ch; }
      text = text.slice(0, a) + seg + text.slice(b);
      writeStr(loc.buf, loc.off, loc.len, text);
    }
  }

  x_SEARCH(inst, s) {
    const loc = this.findItem(inst, s.table, s);
    const idxName = loc.indexedBy?.[0] || s.varying?.name;
    if (!idxName) throw new CobolRuntimeError(`SEARCH requires ${s.table.name} to have INDEXED BY`, s);
    const count = loc.occurs?.max || 1;
    let i = s.all ? 1 : (inst.indexes.get(idxName) || 1);
    for (; i <= count; i++) {
      inst.indexes.set(idxName, i);
      for (const w of s.whens) {
        if (this.evalCond(inst, w.cond, s)) { this.execList(inst, w.stmts); return; }
      }
    }
    if (s.atEnd) this.execList(inst, s.atEnd);
  }

  x_CALL(inst, s) {
    const nameVal = this.evalOperand(inst, s.program, s);
    const name = this.strOf(nameVal).trim().toUpperCase();
    const callee = this.resolveProgram(name);
    if (!callee) {
      if (s.onException) { this.execList(inst, s.onException); return; }
      throw new CobolRuntimeError(`CALL '${name}': program not found in the workspace`, s);
    }
    const args = s.using.map((u) => {
      if (u.omitted) return null;
      if (u.operand.k === 'ref') {
        const l = this.locate(inst, u.operand, s);
        if (u.mode === 'REFERENCE') return { buf: l.buf, off: l.off, len: l.len };
        const copy = new Uint8Array(l.len);
        for (let k = 0; k < l.len; k++) copy[k] = l.buf[l.off + k];
        return { buf: copy, off: 0, len: l.len };
      }
      const txt = this.strOf(this.evalOperand(inst, u.operand, s));
      const b = new Uint8Array(txt.length || 1);
      writeStr(b, 0, b.length, txt);
      return { buf: b, off: 0, len: b.length };
    });
    this.invokeProgram(callee, args, s);
    if (s.notOnException) this.execList(inst, s.notOnException);
  }

  x_CANCEL(inst, s) {
    for (const p of s.programs) {
      const name = this.strOf(this.evalOperand(inst, p, s)).trim().toUpperCase();
      this.instances.delete(name);
    }
  }

  invokeProgram(callee, args, stmt) {
    if (this.callDepth > 64) throw new CobolRuntimeError('CALL depth limit exceeded (recursive CALL?)', stmt);
    const inst = this.instance(callee);
    callee.using.forEach((u, i) => {
      const rec = callee.records.find((r) => r.name === u.name && r.section === 'LINKAGE');
      if (!rec) return;
      const a = args[i];
      if (a) inst.bufs.set(rec, { buf: a.buf, base: a.off - rec.offset });
      else inst.bufs.delete(rec);
    });
    this.callDepth++;
    try {
      if (callee.paragraphs.length) this.runParagraphs(inst, 0, callee.paragraphs.length - 1);
    } catch (e) {
      if (!(e instanceof Goback)) throw e;
    } finally {
      this.callDepth--;
    }
  }

  // ---------------- files ----------------
  fileOf(inst, name, s) {
    const f = inst.files.get(name);
    if (!f) throw new CobolRuntimeError(`File ${name} has no SELECT entry`, s);
    return f;
  }
  setStatus(inst, f, code, s) {
    f.status = code;
    if (f.select.status) this.moveTo(inst, { t: 'str', s: code }, { k: 'ref', name: f.select.status, quals: [] }, s);
  }
  x_OPEN(inst, s) {
    for (const g of s.groups) {
      for (const fr of g.files) {
        const f = this.fileOf(inst, fr.name, s);
        f.open = g.mode;
        f.pos = 0;
        if (g.mode === 'INPUT' || g.mode === 'I-O') {
          const content = this.readFile(f.select.assign || f.select.name);
          if (content === null || content === undefined) {
            this.setStatus(inst, f, '35', s);
            f.open = null;
            if (!f.select.status) throw new CobolRuntimeError(`OPEN ${g.mode} ${fr.name}: file '${f.select.assign}' not found`, s);
            continue;
          }
          f.lines = content.replace(/\r/g, '').split('\n');
          if (f.lines.length && f.lines[f.lines.length - 1] === '') f.lines.pop();
        } else {
          f.out = g.mode === 'EXTEND' ? (this.outputs[f.select.assign]?.split('\n') || []) : [];
        }
        this.setStatus(inst, f, '00', s);
      }
    }
  }
  x_CLOSE(inst, s) {
    for (const fr of s.files) {
      const f = this.fileOf(inst, fr.name, s);
      if (f.open === 'OUTPUT' || f.open === 'EXTEND') this.outputs[f.select.assign || f.select.name] = f.out.join('\n');
      f.open = null;
      this.setStatus(inst, f, '00', s);
    }
  }
  x_READ(inst, s) {
    const f = this.fileOf(inst, s.fileName, s);
    if (f.open !== 'INPUT' && f.open !== 'I-O') {
      this.setStatus(inst, f, '47', s);
      if (!f.select.status) throw new CobolRuntimeError(`READ ${s.fileName}: file is not open for input`, s);
      return;
    }
    if (f.pos >= f.lines.length) {
      this.setStatus(inst, f, '10', s);
      if (s.atEnd) this.execList(inst, s.atEnd);
      return;
    }
    const line = f.lines[f.pos++];
    const fb = inst.fdBufs.get(s.fileName);
    if (fb) writeStr(fb.buf, 0, fb.buf.length, line);
    this.setStatus(inst, f, '00', s);
    if (s.into) this.moveTo(inst, { t: 'str', s: line }, s.into, s);
    if (s.notAtEnd) this.execList(inst, s.notAtEnd);
  }
  x_WRITE(inst, s) {
    const rec = this.findItem(inst, s.record, s);
    const fdName = rec.record?.fd;
    const f = fdName && inst.files.get(fdName);
    if (!f) throw new CobolRuntimeError(`WRITE ${s.record.name}: record is not associated with a file`, s);
    if (s.from) this.moveTo(inst, this.evalOperand(inst, s.from, s), s.record, s);
    const loc = this.locate(inst, s.record, s);
    const line = latin1(loc.buf, loc.off, loc.len).replace(/\s+$/, '');
    if (s.advancing?.page) f.out.push('\f');
    f.out.push(line);
    this.setStatus(inst, f, '00', s);
    if (s.notInvalidKey) this.execList(inst, s.notInvalidKey);
  }
  x_REWRITE(inst, s) { throw new CobolRuntimeError('REWRITE requires indexed/relative files (not supported by the built-in runtime)', s); }
  x_DELETE(inst, s) { throw new CobolRuntimeError('DELETE requires indexed/relative files (not supported by the built-in runtime)', s); }
  x_START(inst, s) { throw new CobolRuntimeError('START requires indexed files (not supported by the built-in runtime)', s); }

  // ---------------- intrinsic functions ----------------
  callFunction(inst, f, stmt) {
    const args = f.args.map((a) => this.evalExpr(inst, a, stmt));
    const n = (i) => this.numOf(inst, args[i], stmt);
    const str = (i) => this.strOf(args[i]);
    let r;
    switch (f.name) {
      case 'UPPER-CASE': r = { t: 'str', s: str(0).toUpperCase() }; break;
      case 'LOWER-CASE': r = { t: 'str', s: str(0).toLowerCase() }; break;
      case 'TRIM': r = { t: 'str', s: str(0).trim() }; break;
      case 'REVERSE': r = { t: 'str', s: [...str(0)].reverse().join('') }; break;
      case 'LENGTH': r = { t: 'num', d: new Dec(BigInt(args[0]?.t === 'item' ? args[0].loc.len : str(0).length), 0) }; break;
      case 'NUMVAL': case 'NUMVAL-C': r = { t: 'num', d: deEdit(str(0)) }; break;
      case 'ABS': r = { t: 'num', d: n(0).abs() }; break;
      case 'INTEGER': { const d = n(0); const ip = d.integerPart(); r = { t: 'num', d: d.sign() < 0 && !d.isInteger() ? ip.sub(new Dec(1n, 0)) : ip }; break; }
      case 'INTEGER-PART': r = { t: 'num', d: n(0).integerPart() }; break;
      case 'MOD': { const a = n(0); const b = n(1); const q = a.div(b, 0); let m = a.sub(q.mul(b)); if (m.sign() !== 0 && m.sign() !== b.sign()) m = m.add(b); r = { t: 'num', d: m }; break; }
      case 'REM': { const a = n(0); const b = n(1); r = { t: 'num', d: a.sub(a.div(b, 0).mul(b)) }; break; }
      case 'MAX': r = { t: 'num', d: args.map((_, i) => n(i)).reduce((a, b) => (a.cmp(b) >= 0 ? a : b)) }; break;
      case 'MIN': r = { t: 'num', d: args.map((_, i) => n(i)).reduce((a, b) => (a.cmp(b) <= 0 ? a : b)) }; break;
      case 'SUM': r = { t: 'num', d: args.map((_, i) => n(i)).reduce((a, b) => a.add(b), Dec.zero()) }; break;
      case 'MEAN': r = { t: 'num', d: args.map((_, i) => n(i)).reduce((a, b) => a.add(b), Dec.zero()).div(new Dec(BigInt(args.length), 0)) }; break;
      case 'SQRT': r = { t: 'num', d: Dec.fromNumber(Math.sqrt(n(0).toNumber())) }; break;
      case 'ORD': r = { t: 'num', d: new Dec(BigInt((str(0).charCodeAt(0) || 0) + 1), 0) }; break;
      case 'CHAR': r = { t: 'str', s: String.fromCharCode(Number(n(0).integerPart().m) - 1) }; break;
      case 'CURRENT-DATE': {
        const d = this.clock;
        const p2 = (x) => String(x).padStart(2, '0');
        r = { t: 'str', s: `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}00+0000` };
        break;
      }
      case 'INTEGER-OF-DATE': {
        const v = Number(n(0).integerPart().m);
        const y = Math.floor(v / 10000); const m = Math.floor(v / 100) % 100; const d = v % 100;
        const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1600, 11, 31)) / 86400000);
        r = { t: 'num', d: new Dec(BigInt(days), 0) };
        break;
      }
      case 'DATE-OF-INTEGER': {
        const v = Number(n(0).integerPart().m);
        const dt = new Date(Date.UTC(1600, 11, 31) + v * 86400000);
        r = { t: 'num', d: new Dec(BigInt(dt.getUTCFullYear() * 10000 + (dt.getUTCMonth() + 1) * 100 + dt.getUTCDate()), 0) };
        break;
      }
      default: throw new CobolRuntimeError(`FUNCTION ${f.name} is not supported by the built-in runtime`, stmt);
    }
    if (f.refmod && r.t === 'str') {
      const st = this.subscriptValue(inst, f.refmod.start, stmt);
      const ln = f.refmod.len ? this.subscriptValue(inst, f.refmod.len, stmt) : r.s.length - st + 1;
      r = { t: 'str', s: r.s.substr(st - 1, ln) };
    }
    return r;
  }

  // ---------------- entry points ----------------
  /** Run a main program from its first paragraph. */
  runMain(prog) {
    const inst = this.instance(prog);
    const result = { status: 'ok', error: null };
    try {
      if (prog.paragraphs.length) this.runParagraphs(inst, 0, prog.paragraphs.length - 1);
    } catch (e) {
      if (e instanceof StopRun || e instanceof Goback) { /* normal end */ }
      else if (e instanceof CobolRuntimeError) { result.status = 'error'; result.error = { message: e.message, line: e.line, file: e.file }; }
      else if (e instanceof GoTo || e instanceof NextSentence || e instanceof ExitParagraph || e instanceof ExitSection || e instanceof ExitPerform) {
        result.status = 'error'; result.error = { message: 'Control transferred outside of the procedure' };
      } else { result.status = 'error'; result.error = { message: `Internal runtime error: ${e.message}` }; }
    }
    // flush open output files
    for (const f of inst.files.values()) if (f.open === 'OUTPUT' || f.open === 'EXTEND') this.outputs[f.select.assign || f.select.name] = f.out.join('\n');
    return { ...result, displays: this.displays, outputs: this.outputs, returnCode: Number(this.returnCode.integerPart().m), steps: this.steps, warnings: this.warnings, coverage: this.coverageJson() };
  }

  coverageJson() {
    const out = {};
    for (const [f, set] of this.coverage) out[f] = [...set].sort((a, b) => a - b);
    return out;
  }

  /**
   * Call a subprogram with in-memory linkage records.
   * @param {object} prog program model
   * @param {object} inputs { 'FIELD-NAME' | 'FIELD OF RECORD': value }
   * @returns {{ status, error, linkage: {record -> {buf}}, read(fieldRef) }}
   */
  invokeWithFields(prog, inputs = {}) {
    const linkRecs = prog.using.map((u) => prog.records.find((r) => r.name === u.name && r.section === 'LINKAGE')).filter(Boolean);
    const bufs = linkRecs.map((r) => {
      const buf = new Uint8Array(Math.max(r.size, 1)).fill(SPACE);
      return { rec: r, buf };
    });
    const inst = this.instance(prog);
    for (const b of bufs) {
      inst.bufs.set(b.rec, { buf: b.buf, base: 0 });
      this.initializeItem(inst, b.rec, b.buf, 0, { includeFiller: true });
    }
    for (const [key, value] of Object.entries(inputs)) {
      const ref = parseFieldKey(key);
      const loc = this.locate(inst, ref, { line: 0 });
      let v;
      if (loc.cond) {
        if (value === true || value === 'TRUE') { this.storeValue(inst, loc.item, loc.buf, loc.off, this.literalValue(loc.cond.values[0].v)); }
        continue;
      }
      if (typeof value === 'number' || (typeof value === 'string' && loc.item.category === 'numeric' && /^\s*[+-]?(\d+\.?\d*|\.\d+)\s*$/.test(value))) {
        v = { t: 'num', d: Dec.parse(String(value)) };
      } else v = { t: 'str', s: String(value ?? '') };
      if (loc.item.category === 'numeric' && v.t === 'num') this.storeNumber(loc.item, loc.buf, loc.off, v.d);
      else this.storeValue(inst, loc.item, loc.buf, loc.off, v, { len: loc.len, refmod: loc.refmod });
    }
    const result = { status: 'ok', error: null };
    const args = bufs.map((b) => ({ buf: b.buf, off: 0, len: b.buf.length }));
    try {
      this.invokeProgram(prog, args, { line: 0 });
    } catch (e) {
      if (e instanceof StopRun) { /* ok */ }
      else if (e instanceof CobolRuntimeError) { result.status = 'error'; result.error = { message: e.message, line: e.line, file: e.file }; }
      else { result.status = 'error'; result.error = { message: `Internal runtime error: ${e.message}` }; }
    }
    // re-bind for reading outputs
    for (const b of bufs) inst.bufs.set(b.rec, { buf: b.buf, base: 0 });
    result.read = (key) => this.readField(inst, key);
    result.displays = this.displays;
    result.steps = this.steps;
    result.warnings = this.warnings;
    result.coverage = this.coverageJson();
    return result;
  }

  readField(inst, key) {
    const ref = parseFieldKey(key);
    const loc = this.locate(inst, ref, { line: 0 });
    if (loc.cond) return this.condNameTrue(inst, loc);
    const item = loc.item;
    if (!loc.refmod && item.elementary && item.category === 'numeric') {
      const d = decodeNumeric(item, loc.buf, loc.off);
      return d.rescale(Math.max(item.scale || 0, 0)).toString();
    }
    return latin1(loc.buf, loc.off, loc.len).replace(/\s+$/, '');
  }
}

/** "FIELD OF RECORD (3)" -> ref */
export function parseFieldKey(key) {
  const m = String(key).trim().toUpperCase().match(/^([A-Z0-9][A-Z0-9-]*)((?:\s+(?:OF|IN)\s+[A-Z0-9][A-Z0-9-]*)*)\s*(?:\(([^)]*)\))?$/);
  if (!m) return { k: 'ref', name: String(key).toUpperCase(), quals: [] };
  const quals = m[2] ? m[2].trim().split(/\s+/).filter((w) => w !== 'OF' && w !== 'IN') : [];
  const subs = m[3] ? m[3].split(/[\s,]+/).filter(Boolean).map((x) => ({ k: 'num', v: x })) : null;
  return { k: 'ref', name: m[1], quals, subs };
}
