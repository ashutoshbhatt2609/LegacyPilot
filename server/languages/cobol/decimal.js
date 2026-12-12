// Exact fixed-point decimal arithmetic on BigInt (value = m / 10^s).
// COBOL arithmetic must never go through binary floating point: 1.15 * 100
// has to be exactly 115.00, and truncation/rounding must follow the PICTURE.

const TEN = 10n;
const pow10cache = [1n];
export function pow10(n) {
  if (n < 0) throw new Error('negative power');
  while (pow10cache.length <= n) pow10cache.push(pow10cache[pow10cache.length - 1] * TEN);
  return pow10cache[n];
}

const MAX_SCALE = 36;

export class Dec {
  constructor(m, s = 0) {
    this.m = m;
    this.s = s;
  }

  static zero() { return new Dec(0n, 0); }
  static of(x) {
    if (x instanceof Dec) return x;
    if (typeof x === 'bigint') return new Dec(x, 0);
    if (typeof x === 'number') return Dec.fromNumber(x);
    return Dec.parse(String(x));
  }

  static parse(str) {
    let t = String(str).trim();
    if (t === '') return Dec.zero();
    let neg = false;
    if (t.startsWith('+')) t = t.slice(1);
    else if (t.startsWith('-')) { neg = true; t = t.slice(1); }
    if (/e/i.test(t)) return Dec.fromNumber((neg ? -1 : 1) * Number(t));
    if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return null;
    const dot = t.indexOf('.');
    let digits;
    let s = 0;
    if (dot >= 0) {
      digits = t.slice(0, dot) + t.slice(dot + 1);
      s = t.length - dot - 1;
    } else digits = t;
    let m = BigInt(digits || '0');
    if (neg) m = -m;
    return new Dec(m, s);
  }

  static fromNumber(n) {
    if (!Number.isFinite(n)) throw new Error('numeric overflow');
    const str = n.toFixed(18).replace(/0+$/, '').replace(/\.$/, '');
    return Dec.parse(str);
  }

  rescaleUp(s) { return s <= this.s ? this : new Dec(this.m * pow10(s - this.s), s); }

  static align(a, b) {
    const s = Math.max(a.s, b.s);
    return [a.rescaleUp(s), b.rescaleUp(s), s];
  }

  add(b) { const [x, y, s] = Dec.align(this, Dec.of(b)); return new Dec(x.m + y.m, s).trim(); }
  sub(b) { const [x, y, s] = Dec.align(this, Dec.of(b)); return new Dec(x.m - y.m, s).trim(); }
  mul(b) { b = Dec.of(b); return new Dec(this.m * b.m, this.s + b.s).trim(); }
  div(b, scale = Math.max(this.s, Dec.of(b).s) + 20) {
    b = Dec.of(b);
    if (b.m === 0n) throw new DivideByZero();
    // (am / 10^sa) / (bm / 10^sb) at result scale S:  am * 10^(S + sb - sa) / bm
    const shift = scale + b.s - this.s;
    let num = this.m;
    let den = b.m;
    if (shift >= 0) num *= pow10(shift);
    else den *= pow10(-shift);
    return new Dec(num / den, scale).trim();
  }
  neg() { return new Dec(-this.m, this.s); }
  abs() { return this.m < 0n ? this.neg() : this; }
  sign() { return this.m > 0n ? 1 : this.m < 0n ? -1 : 0; }
  isZero() { return this.m === 0n; }
  cmp(b) {
    const [x, y] = Dec.align(this, Dec.of(b));
    return x.m < y.m ? -1 : x.m > y.m ? 1 : 0;
  }

  /** Keep the internal scale bounded so long chains of operations stay fast. */
  trim() {
    if (this.s <= MAX_SCALE) return this;
    return this.rescale(MAX_SCALE, false);
  }

  /** Change scale; truncates toward zero unless rounded (half away from zero). */
  rescale(scale, rounded = false) {
    if (scale >= this.s) return this.rescaleUp(scale);
    const f = pow10(this.s - scale);
    let q = this.m / f;
    if (rounded) {
      const r = this.m % f;
      const twice = (r < 0n ? -r : r) * 2n;
      if (twice >= f) q += this.m < 0n ? -1n : 1n;
    }
    return new Dec(q, scale);
  }

  integerPart() { return this.rescale(0, false); }
  isInteger() { return this.m % pow10(this.s) === 0n; }

  /** Number of digits left of the decimal point (0 for |x| < 1). */
  intDigits() {
    const ip = this.integerPart().m;
    const a = ip < 0n ? -ip : ip;
    return a === 0n ? 0 : a.toString().length;
  }

  pow(b) {
    b = Dec.of(b);
    if (b.isInteger()) {
      let n = b.integerPart().m;
      const negExp = n < 0n;
      if (negExp) n = -n;
      if (n <= 4096n) {
        let result = new Dec(1n, 0);
        let base = this;
        let e = n;
        while (e > 0n) {
          if (e & 1n) result = result.mul(base);
          e >>= 1n;
          if (e > 0n) base = base.mul(base);
        }
        return negExp ? new Dec(1n, 0).div(result, 30) : result;
      }
    }
    return Dec.fromNumber(Math.pow(this.toNumber(), b.toNumber()));
  }

  toNumber() { return Number(this.toString()); }

  toString() {
    const neg = this.m < 0n;
    let digits = (neg ? -this.m : this.m).toString();
    if (this.s > 0) {
      digits = digits.padStart(this.s + 1, '0');
      digits = `${digits.slice(0, -this.s)}.${digits.slice(-this.s)}`;
    }
    return (neg ? '-' : '') + digits;
  }

  /** Plain string without trailing fractional zeros ("12.50" -> "12.5", "3.00" -> "3"). */
  toPlain() {
    let s = this.toString();
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }
}

export class DivideByZero extends Error {
  constructor() { super('Division by zero'); }
}
