// ZIP archives: Store and Deflate, ZIP64 when reading.

import { deflateSync, Inflate } from "fflate";
import { byteLength, encode, utf8 } from "./text.ts";

/** Bytes an archive may unpack to; more is taken for a trap. */
const LIMIT = 2 ** 31;

interface Entry {
  name: string;
  method: number;
  encrypted: boolean;
  crc: number;
  packed: number;
  size: number;
  /** Where its local header is. */
  at: number;
}

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** An opened archive. What cannot be read throws an Error. */
export class Zip {
  readonly entries: Entry[] = [];
  readonly comment: Uint8Array;
  readonly #data: Uint8Array;
  readonly #view: DataView;
  #left = LIMIT;

  constructor(data: Uint8Array) {
    this.#data = data;
    const v = (this.#view = new DataView(data.buffer, data.byteOffset, data.byteLength));
    const u16 = (at: number) => v.getUint16(at, true);
    const u32 = (at: number) => v.getUint32(at, true);
    const u64 = (at: number) => Number(v.getBigUint64(at, true));
    const end = findEnd(v);
    this.comment = data.subarray(end + 22, end + 22 + u16(end + 20));
    let [count, size, start, stop] = [u16(end + 10), u32(end + 12), u32(end + 16), end];
    if (end >= 20 && u32(end - 20) === 0x07064b50) {
      // the record that a locator points to; it stands right before the locator when something precedes the archive
      const at = [u64(end - 12), end - 76].find((at) => at >= 0 && at + 56 <= end && u32(at) === 0x06064b50);
      if (at === undefined) throw new Error("a broken ZIP64 record");
      [count, size, start, stop] = [u64(at + 32), u64(at + 40), u64(at + 48), at];
    }
    const before = stop - size - start; // bytes before the archive
    if (before < 0) throw new Error("a broken directory");
    for (let [i, at] = [0, stop - size]; i < count; i++) {
      if (u32(at) !== 0x02014b50) throw new Error("a broken directory");
      const [nameEnd, method] = [at + 46 + u16(at + 28), u16(at + 10)];
      const next = nameEnd + u16(at + 30) + u16(at + 32);
      const e: Entry = { name: nameOf(data.subarray(at + 46, nameEnd)), method, encrypted: (u16(at + 8) & 1) !== 0, crc: u32(at + 16), packed: u32(at + 20), size: u32(at + 24), at: u32(at + 42) };
      for (let x = nameEnd; x + 4 <= nameEnd + u16(at + 30); x += 4 + u16(x + 2)) {
        if (u16(x) !== 1) continue;
        let q = x + 4; // only the values that did not fit, in this order
        for (const k of ["size", "packed", "at"] as const) {
          if (e[k] !== 0xffffffff) continue;
          e[k] = u64(q);
          q += 8;
        }
      }
      e.at += before;
      this.entries.push(e);
      at = next;
    }
  }

  read(e: Entry): Uint8Array {
    const v = this.#view;
    if (e.encrypted) throw new Error(`${e.name} is encrypted`);
    if (v.getUint32(e.at, true) !== 0x04034b50) throw new Error(`${e.name}: a broken header`);
    const start = e.at + 30 + v.getUint16(e.at + 26, true) + v.getUint16(e.at + 28, true);
    const raw = this.#data.subarray(start, start + e.packed);
    if (raw.length < e.packed) throw new Error(`${e.name} is cut`);
    if (e.method !== 0 && e.method !== 8) throw new Error(`${e.name}: compression method ${e.method} is not supported`);
    const data = e.method === 0 ? raw : inflate(raw, this.#left);
    if (data.length > this.#left) throw new Error("more data than the limit");
    if (data.length !== e.size || crc32(data) !== e.crc) throw new Error(`${e.name} is damaged`);
    this.#left -= data.length;
    return data;
  }
}

/** The end record. A comment may have the same bytes in it: the record whose comment ends the file is the right one. */
function findEnd(v: DataView): number {
  for (let at = v.byteLength - 22; at >= Math.max(0, v.byteLength - 22 - 0xffff); at--) {
    if (v.getUint32(at, true) === 0x06054b50 && at + 22 + v.getUint16(at + 20, true) <= v.byteLength) return at;
  }
  throw new Error("no ZIP archive");
}

const nameOf = (raw: Uint8Array): string => utf8(raw) ?? String.fromCharCode(...raw);

/** Unpacks piece by piece, to stop at the limit and not after it. */
function inflate(raw: Uint8Array, limit: number): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 0;
  const stream = new Inflate((part) => {
    parts.push(part);
    size += part.length;
  });
  const step = 1 << 16;
  for (let at = 0; at === 0 || at < raw.length; at += step) {
    stream.push(raw.subarray(at, at + step), at + step >= raw.length);
    if (size > limit) throw new Error("more data than the limit");
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** An archive with one file in it. The same data gives the same bytes: the time is always 1980-01-01. */
export function zip(name: string, data: Uint8Array, comment: Uint8Array): Uint8Array {
  if (data.length >= 0xffffffff) throw new RangeError("the file is too large for an archive");
  const [packed, bytes, n] = [deflateSync(data), encode(name), byteLength(name)];
  const out = new Uint8Array(30 + n + packed.length + 46 + n + 22 + comment.length);
  const v = new DataView(out.buffer);
  const directory = 30 + n + packed.length;
  // version, flags (names in UTF-8), method, time, date, checksum, sizes, length of the name
  const about = (at: number) => {
    v.setUint16(at, 20, true);
    v.setUint16(at + 2, 0x0800, true);
    v.setUint16(at + 4, 8, true);
    v.setUint16(at + 8, 0x21, true);
    v.setUint32(at + 10, crc32(data), true);
    v.setUint32(at + 14, packed.length, true);
    v.setUint32(at + 18, data.length, true);
    v.setUint16(at + 22, n, true);
  };
  v.setUint32(0, 0x04034b50, true);
  about(4);
  out.set(bytes, 30);
  out.set(packed, 30 + n);
  v.setUint32(directory, 0x02014b50, true);
  v.setUint16(directory + 4, 20, true);
  about(directory + 6);
  out.set(bytes, directory + 46);
  const end = directory + 46 + n;
  v.setUint32(end, 0x06054b50, true);
  v.setUint16(end + 8, 1, true);
  v.setUint16(end + 10, 1, true);
  v.setUint32(end + 12, 46 + n, true);
  v.setUint32(end + 16, directory, true);
  v.setUint16(end + 20, comment.length, true);
  out.set(comment, end + 22);
  return out;
}
