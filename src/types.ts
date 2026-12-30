import type { Attrs } from "./attrs.ts";
import { count, isBroken } from "./text.ts";
import { CORE, own, regex, type TypeDef } from "./vocab.ts";

const NUMBERS = ["byte", "short", "int", "long", "decimal", "float", "double"];

/** `type=` of a column: `decimal(12,2)`, `string(40)[]`. */
export class Type {
  /** Without size and `[]`. */
  readonly name: string;
  /** `[]`: a JSON array of such values. */
  readonly array: boolean;
  /** `length`, `precision`, `scale`, `fraction`, as far as they are given; a scale that is left out is 0. */
  readonly params: ReadonlyMap<string, number>;
  /** @internal */
  readonly def: TypeDef;
  readonly #text: string;

  private constructor(text: string, name: string, array: boolean, params: Map<string, number>, def: TypeDef) {
    this.#text = text;
    this.name = name;
    this.array = array;
    this.params = params;
    this.def = def;
  }

  static readonly #known = new Map<string, Type | undefined>();

  /** undefined when it is not a type of the specification. */
  static parse(text: string): Type | undefined {
    if (Type.#known.has(text)) return Type.#known.get(text);
    const t = Type.#read(text);
    if (Type.#known.size < 1000) Type.#known.set(text, t);
    return t;
  }

  static #read(text: string): Type | undefined {
    if (!regex(CORE.kinds.type!.pattern!).test(text)) return undefined;
    const [, name = "", sizes, brackets] = /^([a-z0-9]+)(?:\(([0-9,]+)\))?(\[\])?$/.exec(text)!;
    const def = own(CORE.types, name);
    const names = def?.params ?? [];
    const given = sizes?.split(",").map(Number) ?? [];
    if (!def || given.length > names.length) return undefined;
    const params = new Map(given.map((n, i) => [names[i]!, n]));
    for (const [p, n] of params) {
      const d = CORE.type_params[p]!;
      if (n < d.min || n > (d.max ?? n) || n > (params.get(d.not_above ?? "") ?? n)) return undefined;
    }
    if (given.length > 0) {
      for (const p of names.slice(given.length)) {
        const n = CORE.type_params[p]!.default;
        if (n !== undefined) params.set(p, n);
      }
    }
    return new Type(text, name, brackets !== undefined, params, def);
  }

  /** The type of a column; undefined when there is none or it is unknown. */
  static of(attrs: Attrs): Type | undefined {
    const text = attrs.get("type");
    return text === undefined ? undefined : Type.parse(text);
  }

  toString(): string {
    return this.#text;
  }

  toJSON(): string {
    return this.#text;
  }

  /** @internal The type of one element of an array. */
  get element(): Type {
    return this.array ? Type.parse(this.#text.slice(0, -2))! : this;
  }

  /** @internal */
  get isInteger(): boolean {
    return this.def.min !== undefined;
  }

  /** @internal */
  get isNumber(): boolean {
    return NUMBERS.includes(this.name);
  }

  /** @internal Is the empty text a value? */
  get hasEmpty(): boolean {
    return this.def.empty === true && !this.array;
  }

  /** Does a value that is not null fit the type? `attrs` are those of the column: `unsigned`, `true` and `false` count. */
  fits(attrs: Attrs, v: string): boolean {
    if (!this.array) return this.#one(attrs, v);
    const one = this.element;
    const all = elements(v);
    return all !== undefined && all.every((raw) => {
      if (raw === "null" || this.name === "json") return true;
      const text = raw.startsWith('"') ? (JSON.parse(raw) as string) : undefined;
      if (text === undefined) return this.name === "boolean" ? raw === "true" || raw === "false" : this.isNumber && /^[-0-9]/.test(raw) && one.#one(attrs, raw);
      if (this.name === "boolean" || isBroken(text)) return false;
      return (!this.isNumber || ["NaN", "Infinity", "-Infinity"].includes(text)) && one.#one(attrs, text);
    });
  }

  #one(attrs: Attrs, v: string): boolean {
    if (this.name === "boolean") return this.isTrue(attrs, v) || this.isFalse(attrs, v);
    if (this.name === "json") return isJson(v);
    if (this.name === "binary") {
      if (!isBase64(v)) return false;
      return base64Length(v) <= (this.params.get("length") ?? Infinity);
    }
    if (this.def.pattern !== undefined && !regex(this.def.pattern).test(v)) return false;
    if (this.isInteger) return inRange(this.def, attrs.flag("unsigned"), v);
    if (this.name.startsWith("date") && days(v) === undefined) return false;
    const length = this.params.get("length");
    if (length !== undefined) return v.length <= length || count(v) <= length;
    const precision = this.params.get("precision");
    if (precision !== undefined) {
      const scale = this.params.get("scale") ?? 0;
      const [, whole = "", part = ""] = /^-?0*([0-9]*)(?:\.([0-9]*))?$/.exec(v)!;
      return whole.length <= precision - scale && digits(part) <= scale;
    }
    const fraction = this.params.get("fraction");
    return fraction === undefined || digits(/\.([0-9]+)/.exec(v)?.[1] ?? "") <= fraction;
  }

  /** @internal */
  isTrue(attrs: Attrs, v: string): boolean {
    return tokensOf(attrs, "true").includes(v);
  }

  /** @internal */
  isFalse(attrs: Attrs, v: string): boolean {
    return tokensOf(attrs, "false").includes(v);
  }
}

/** Its length without the zeros at the end. */
function digits(part: string): number {
  let n = part.length;
  while (part[n - 1] === "0") n--;
  return n;
}

/** The tokens of a boolean column: its own, or those of the type. */
export const tokensOf = (attrs: Attrs, key: "true" | "false"): readonly string[] => (attrs.has(key) ? attrs.all(key) : CORE.types.boolean![key]!);

/** Is a text of an integer in the range of the type? */
export function inRange(def: TypeDef, unsigned: boolean, v: string): boolean {
  if (v.length < 16) {
    const n = Number(v);
    return unsigned ? n >= 0 && n <= Number(def.unsigned_max) : n >= Number(def.min) && n <= Number(def.max);
  }
  if (v.replace(/^-?0*/, "").length >= 25) return false;
  const n = BigInt(v);
  return unsigned ? n >= 0n && n <= BigInt(def.unsigned_max!) : n >= BigInt(def.min!) && n <= BigInt(def.max!);
}

function isJson(v: string): boolean {
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}

/** Elements of a JSON array, each as it is written: 1.50 stays 1.50. undefined when it is not one. */
export function elements(v: string): string[] | undefined {
  if (!/^[ \t\r\n]*\[/.test(v) || !isJson(v)) return undefined;
  const out: string[] = [];
  let depth = 0;
  let from = v.indexOf("[") + 1;
  const add = (to: number) => {
    const x = v.slice(from, to).replace(/^[ \t\r\n]+/, "").replace(/[ \t\r\n]+$/, "");
    if (x !== "") out.push(x);
    from = to + 1;
  };
  for (let i = from; ; i++) {
    const c = v[i];
    if (c === '"') {
      for (i++; v[i] !== '"'; i++) if (v[i] === "\\") i++;
    } else if (c === "[" || c === "{") {
      depth++;
    } else if (depth > 0) {
      if (c === "]" || c === "}") depth--;
    } else if (c === ",") {
      add(i);
    } else if (c === "]") {
      add(i);
      return out;
    }
  }
}

const SIX = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BITS = new Map([...SIX].map((c, i) => [c.charCodeAt(0), i]));

/** A loop: a pattern with groups needs a stack as deep as the value is long. */
function isBase64(v: string): boolean {
  if (v.length % 4 !== 0) return false;
  let n = v.length;
  if (v.endsWith("=")) n -= v.endsWith("==") ? 2 : 1;
  for (let i = 0; i < n; i++) if (!BITS.has(v.charCodeAt(i))) return false;
  return true;
}

const base64Length = (v: string): number => (v.length / 4) * 3 - (v.endsWith("==") ? 2 : v.endsWith("=") ? 1 : 0);

/** Bytes of a base64 text in hexadecimal; undefined when it is none. */
export function base64Hex(v: string): string | undefined {
  if (!isBase64(v)) return undefined;
  let bits = 0;
  let n = 0;
  let out = "";
  for (let i = 0; i < v.length && v[i] !== "="; i++) {
    bits = ((bits << 6) | BITS.get(v.charCodeAt(i))!) & 0xffff;
    n += 6;
    if (n >= 8) {
      n -= 8;
      out += ((bits >> n) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return out;
}

const mod = (a: number, b: number): number => ((a % b) + b) % b;

/** Days since 1970-01-01 of a text that starts with a date; undefined when there is no such day. */
export function days(v: string): number | undefined {
  const [y, m, d] = [Number(v.slice(0, 4)), Number(v.slice(5, 7)), Number(v.slice(8, 10))];
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const last = m === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
  if (!(y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= last)) return undefined;
  // counted in years that start in March, in eras of 400 years
  const from = m <= 2 ? y - 1 : y;
  const year = mod(from, 400);
  const day = Math.floor((153 * ((m + 9) % 12) + 2) / 5) + d - 1;
  return Math.floor(from / 400) * 146_097 + year * 365 + Math.floor(year / 4) - Math.floor(year / 100) + day - 719_468;
}

/** Year, month and day of a number of days since 1970-01-01. */
export function dateOf(n: number): [number, number, number] {
  const z = n + 719_468;
  const [era, day] = [Math.floor(z / 146_097), mod(z, 146_097)];
  const year = Math.floor((day - Math.floor(day / 1460) + Math.floor(day / 36_524) - Math.floor(day / 146_096)) / 365);
  const inYear = day - (365 * year + Math.floor(year / 4) - Math.floor(year / 100));
  const m = Math.floor((5 * inYear + 2) / 153);
  const month = m < 10 ? m + 3 : m - 9;
  return [era * 400 + year + (month <= 2 ? 1 : 0), month, inYear - Math.floor((153 * m + 2) / 5) + 1];
}

/** Seconds since 1970-01-01T00:00 and the digits of the fraction of a `datetime` or `datetimetz` that fits its type. */
export function seconds(v: string): [number, string] | undefined {
  const day = days(v);
  const m = /^(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):(\d\d))?$/.exec(v.slice(11));
  if (day === undefined || !m) return undefined;
  const offset = m[5] === undefined ? 0 : (m[5] === "-" ? -1 : 1) * (Number(m[6]) * 3600 + Number(m[7]) * 60);
  return [day * 86_400 + Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) - offset, m[4] ?? ""];
}
