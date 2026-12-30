// Texts and bytes.

const encoder = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const encode = (s: string): Uint8Array => encoder.encode(s);

/** The text of UTF-8 bytes; undefined when they are not valid. */
export function utf8(data: Uint8Array): string | undefined {
  try {
    return strict.decode(data);
  } catch (e) {
    if (e instanceof TypeError) return undefined;
    throw e; // too long for a string
  }
}

export function startsWith(data: Uint8Array, mark: readonly number[]): boolean {
  return mark.every((b, i) => data[i] === b);
}

const BOM = [0xef, 0xbb, 0xbf];
export const hasBom = (data: Uint8Array): boolean => startsWith(data, BOM);
export const withoutBom = (data: Uint8Array): Uint8Array => (hasBom(data) ? data.subarray(3) : data);

/** Bytes of a file that were read in an encoding. */
export interface Decoded {
  /** undefined: the bytes are not valid in it, or there is a U+0000. */
  text: string | undefined;
  /** A byte order mark said what the encoding is. */
  marked: boolean;
}

/** Reads bytes in the encoding their byte order mark tells, else in that of a label; undefined when the label is not known. */
export function decodeAs(raw: Uint8Array, label: string): Decoded | undefined {
  const marks: [number[], string][] = [[BOM, "utf-8"], [[0xff, 0xfe], "utf-16le"], [[0xfe, 0xff], "utf-16be"]];
  const mark = marks.find(([bytes]) => startsWith(raw, bytes));
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(mark ? mark[1] : label, { fatal: true, ignoreBOM: true });
  } catch {
    return undefined;
  }
  let text: string | undefined;
  try {
    text = decoder.decode(mark ? raw.subarray(mark[0].length) : raw);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
  }
  return { text: text?.includes("\0") ? undefined : text, marked: mark !== undefined };
}

export const withoutCr = (s: string): string => (s.endsWith("\r") ? s.slice(0, -1) : s);

/** The lines of a text; a line break at the end does not begin another one. */
export function linesOf(text: string): string[] {
  const all = text.split("\n");
  if (all.length > 1 && all.at(-1) === "") all.pop();
  return all.map(withoutCr);
}

export function trimStart(s: string, chars = " "): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i]!)) i++;
  return s.slice(i);
}

export function trimEnd(s: string, chars = " "): string {
  let n = s.length;
  while (n > 0 && chars.includes(s[n - 1]!)) n--;
  return s.slice(0, n);
}

export const trim = (s: string, chars = " "): string => trimEnd(trimStart(s, chars), chars);

/** White space of Unicode, and the separators of ASCII, which are spaces in some languages. */
const SPACE = "\\t-\\r\\x1c- \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const AT_AN_END = new RegExp(`^[${SPACE}]|[${SPACE}]$`);
const SPACES = new RegExp(`[${SPACE}]+`);
export const hasSpaceAtAnEnd = (s: string): boolean => AT_AN_END.test(s);
export const words = (s: string): string[] => s.split(SPACES).filter((w) => w !== "");

/** Text before and after the first `mark`; after it is undefined when there is none. */
export function cut(s: string, mark: string): [string, string | undefined] {
  const i = s.indexOf(mark);
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + mark.length)];
}

/** Characters of a text, as Unicode counts them. */
export function count(s: string): number {
  let n = s.length;
  for (let i = 1; i < s.length; i++) {
    if ((s.charCodeAt(i) & 0xfc00) === 0xdc00 && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800) n--;
  }
  return n;
}

/** Its bytes in UTF-8. */
export function byteLength(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x7ff && (c & 0xf800) !== 0xd800) n += 2;
    else if (c > 0x7f) n++; // a pair of surrogates is 4 bytes
  }
  return n;
}

/** The order of code points, which is not that of UTF-16. */
export function compare(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      if (x < 0xe000) x += 0x10000;
      if (y < 0xe000) y += 0x10000;
    }
    return x - y;
  }
  return a.length - b.length;
}

const SURROGATE = /\p{Surrogate}/u;
/** Half a character: no encoding can hold it. */
export const isBroken = (s: string): boolean => SURROGATE.test(s);

/** The beginning of a value, for a message. */
export const start = (s: string): string => JSON.stringify([...s.slice(0, 80)].slice(0, 40).join(""));

export const equal = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
