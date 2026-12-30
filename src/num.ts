// Exact decimal numbers of any length, to compare and to add.

/** sign × 0.d₁d₂d₃… × 10^exponent; zero has no digits, and infinity an infinite exponent. */
export interface Decimal {
  sign: -1 | 0 | 1;
  /** Without zeros at either end. */
  digits: string;
  exponent: number;
}

function make(negative: boolean, digits: string, exponent: number): Decimal {
  let from = 0;
  while (digits[from] === "0") from++;
  let to = digits.length;
  while (to > from && digits[to - 1] === "0") to--;
  return from === to ? { sign: 0, digits: "", exponent: 0 } : { sign: negative ? -1 : 1, digits: digits.slice(from, to), exponent: exponent - from };
}

/** A text that fits the pattern of a numeric type; undefined for NaN. */
export function decimal(s: string): Decimal | undefined {
  if (s === "NaN") return undefined;
  const negative = s.startsWith("-");
  if (negative) s = s.slice(1);
  if (s === "Infinity") return { sign: negative ? -1 : 1, digits: "1", exponent: Infinity };
  const [number, e = "0"] = s.split(/[eE]/);
  const [whole = "", part = ""] = number!.split(".");
  const exponent = Math.min(Math.max(Number(e), -1e300), 1e300); // finite: it is no infinity
  return make(negative, whole + part, exponent + whole.length);
}

export function compareDecimals(a: Decimal, b: Decimal): number {
  if (a.sign !== b.sign) return a.sign - b.sign;
  const size = a.exponent !== b.exponent ? (a.exponent < b.exponent ? -1 : 1) : a.digits < b.digits ? -1 : a.digits > b.digits ? 1 : 0;
  return a.sign < 0 ? -size : size;
}

/** Only for numbers written without an exponent: with one the sum may have more digits than there is memory. */
export function sum(all: Decimal[]): Decimal {
  const places = (d: Decimal) => (d.sign === 0 ? 0 : d.digits.length - d.exponent);
  const scale = all.reduce((n, d) => Math.max(n, places(d)), 0);
  let total = 0n;
  for (const d of all) {
    if (d.sign === 0) continue;
    const n = BigInt(d.digits + "0".repeat(scale - places(d)));
    total += d.sign < 0 ? -n : n;
  }
  const digits = (total < 0n ? -total : total).toString();
  return make(total < 0n, digits, digits.length - scale);
}
