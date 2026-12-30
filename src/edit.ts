// Changing a file and keeping everything else in it: comments, notes, unknown lines, the way values are written.

import { Attrs, type Keys, pairsOf } from "./attrs.ts";
import { keyOf } from "./check.ts";
import { ReadError, WriteError } from "./errors.ts";
import { linkLine } from "./ext.ts";
import { type Files, filesOf, type FilesInit } from "./files.ts";
import type { Doc, Record, Table } from "./model.ts";
import { index, isSystem, noteOf } from "./parse.ts";
import { bytesOf, type Data, parse } from "./reader.ts";
import { compare, encode, equal, hasBom, linesOf, start, trim, utf8, withoutBom } from "./text.ts";
import { escape, field, token } from "./write.ts";

/** What a file claims about its data, and what goes when it is not true any more. */
const CLAIMS = ["agg-mismatch", "order-mismatch", "max-value-length-mismatch"];

const TOKEN = / *([^ =]+)=("[^"]*(?:""[^"]*)*"|[^ ]*)/gu;

/** A system line with `key=value` tokens changed in place, added at the end, or taken out. */
function withKeys(line: string, changes: [string, string[]][]): string {
  let end = line.indexOf(" ", 2);
  if (end < 0) end = line.length;
  const out = [line.slice(0, end)];
  const left = new Map(changes);
  const known = new Set(left.keys());
  const add = (k: string) => {
    out.push(...(left.get(k) ?? []).map((v) => token(k, v)));
    left.delete(k);
  };
  for (const m of line.slice(end).matchAll(TOKEN)) {
    if (known.has(m[1]!)) add(m[1]!);
    else out.push(trim(m[0]));
  }
  for (const k of [...left.keys()]) add(k);
  return out.join(" ");
}

/** The fields of a record that was read, with their quotes. */
function rawFields(line: string, delim: string, quote: string | undefined): string[] {
  const out: string[] = [];
  for (let from = 0; ; ) {
    let end = from;
    if (quote !== undefined && line.startsWith(quote, from)) {
      // to the closing quote: a doubled one is followed by another
      end = line.indexOf(quote, from + quote.length) + quote.length;
      while (line.startsWith(quote, end)) end = line.indexOf(quote, end + quote.length) + quote.length;
    }
    end = line.indexOf(delim, end);
    if (end < 0) return [...out, line.slice(from)];
    out.push(line.slice(from, end));
    from = end + delim.length;
  }
}

const isComment = (s: string): boolean => s === "#" || s.startsWith("# --");
const isTable = (s: string): boolean => s === "# table" || s.startsWith("# table ");
const isPage = (s: string): boolean => s === "# page" || s.startsWith("# page ") || s.startsWith("# header ");

/** A record. */
export class Row {
  /** In the order of the data; null is null. */
  readonly values: Record;
  readonly #table: EditTable;
  /** @internal Which record of the file it was, and its line. */
  readonly was: { index: number; line: string } | undefined;
  /** @internal The lines below it. */
  readonly lines: string[] = [];

  /** @internal */
  constructor(table: EditTable, values: Record, was?: { index: number; line: string }) {
    this.#table = table;
    this.values = values;
    this.was = was;
  }

  /** @internal */
  isOf(table: EditTable): boolean {
    return this.#table === table;
  }

  /** The value of a column, by its name, or by its position from 0; null is null. */
  get(column: string | number): string | null {
    return this.values[this.#table.at(column)]!;
  }

  set(column: string | number, value: string | null): this {
    if (value !== null && typeof value !== "string") throw new WriteError(`${column}: a value is a ${typeof value}: give a text, or null`);
    this.values[this.#table.at(column)] = value;
    return this;
  }
}

/** A table to change. */
export class EditTable {
  /** The table as it was read. */
  readonly table: Table;
  /** The records, an ordinary array: sort them, remove them, change their values; new ones come from {@link EditTable.add}. */
  rows: Row[] = [];
  /** @internal The system lines and comments above the data. */
  head: string[] = [];
  /** @internal The header row, and what stands between it and the first record. */
  top: string[] = [];
  /** @internal Notes below each record that was read. */
  readonly notes = new Map<number, string[]>();

  /** @internal */
  constructor(table: Table) {
    this.table = table;
  }

  #refuse(why: string): never {
    throw new WriteError(`${this.table.label}: ${why}`);
  }

  /** @internal The position of a column. */
  at(column: string | number): number {
    const p = typeof column === "number" ? column : this.table.positionOf(column);
    if (p === undefined || !Number.isInteger(p) || p < 0 || p >= (this.table.width ?? 0)) return this.#refuse(`no column ${column} in the data`);
    return p;
  }

  /** A new record, at an index or at the end; columns that are not given are null. */
  add(values: { readonly [column: string]: string | null } | ReadonlyMap<string | number, string | null> = {}, at = this.rows.length): Row {
    const { reference, width } = this.table;
    if (reference !== undefined) this.#refuse(`the data is in ${reference}`);
    if (width === undefined) this.#refuse("no header row");
    const r = new Row(this, Array<null>(width).fill(null));
    for (const [c, v] of values instanceof Map ? (values as ReadonlyMap<string | number, string | null>) : Object.entries(values)) r.set(c, v);
    this.rows.splice(at, 0, r);
    return r;
  }

  /** Changes keys of the `# table` line: `{ description: "Orders", "primary-key": "id" }`; null takes a key out. */
  set(changes: Keys): this {
    const i = this.head.findIndex(isTable);
    if (i < 0) throw new WriteError("the file has no # table line");
    this.head[i] = withKeys(this.head[i]!, pairsOf(changes));
    return this;
  }

  /** Changes the `# column` line of a column, or adds one: `setColumn("amount", { unit: "USD", description: null })`. */
  setColumn(name: string, changes: Keys): this {
    const isColumn = (s: string) => s.startsWith("# column ");
    const named = (s: string) => trim([...s.slice(8).matchAll(TOKEN)].findLast((m) => m[1] === "name")?.[2] ?? "", '"') === name;
    const i = this.head.findIndex((s) => isColumn(s) && named(s));
    if (i >= 0) {
      this.head[i] = withKeys(this.head[i]!, pairsOf(changes));
      return this;
    }
    let after = this.head.findLastIndex(isColumn);
    if (after < 0) after = this.head.findIndex((s) => isTable(s) || s.startsWith("# texttables="));
    this.head.splice(after < 0 ? this.head.length : after + 1, 0, withKeys("# column", [["name", [name]], ...pairsOf(changes)]));
    return this;
  }

  /** @internal The record of the file that a row was, when it is one of this table. */
  was(r: Row): { index: number; line: string } | undefined {
    return r.isOf(this) ? r.was : undefined;
  }

  /** @internal */
  get isChanged(): boolean {
    const { records } = this.table;
    return this.rows.length !== records.length || this.rows.some((r, i) => this.was(r)?.index !== i || !equal(r.values, records[i]!));
  }

  /** @internal The line of a record: as it was when no value changed. */
  record(r: Row): string {
    const t = this.table;
    if (r.values.length !== t.width) this.#refuse(`a record with ${r.values.length} values`);
    const was = this.was(r);
    const values = was && t.records[was.index]!;
    if (was && equal(values!, r.values)) return was.line;
    const raw = was && rawFields(was.line, t.delim, t.quote);
    const alone = r.values.length === 1;
    return r.values.map((v, i) => (raw && values![i] === v ? raw[i]! : field(this.#text(i, v), alone, t.delim, t.quote))).join(t.delim);
  }

  /** The text of a field, before quotes. */
  #text(i: number, v: string | null): string {
    const t = this.table;
    const c = t.columnAt(i);
    const read = t.readers[i]!;
    const name = c?.name ?? String(i);
    if (v === null) {
      const marker = ["", ...(c?.attrs.all("null") ?? []), ...[...t.markers].sort(compare)].find((m) => read(m) === null);
      return marker ?? this.#refuse(`column ${name}: no marker for a null; set null= first`);
    }
    if (v.includes("\0")) this.#refuse(`column ${name}: a value with U+0000, which no text file can hold`);
    const s = c?.get("escape") === "backslash" ? escape(v) : v;
    if (read(s) !== v) this.#refuse(`column ${name}: ${start(v)} would be read as a null`);
    return s;
  }

  /** @internal The lines of the table. */
  lines(): string[] {
    if (this.table.reference !== undefined) return [...this.head, ...this.top];
    if (this.isChanged) return new Changed(this).lines();
    const out = [...this.head, ...this.top];
    for (const r of this.rows) out.push(this.record(r), ...r.lines);
    return out;
  }
}

/** A table whose records are others now, or in another order. */
class Changed {
  readonly #t: EditTable;
  /** Index of a record in the file → its index now. */
  readonly #at = new Map<number, number>();
  /** Positions of the primary key; empty when there is none. */
  readonly #key: number[];
  readonly #keys = new Map<string, number>();
  readonly #newKeys = new Set<string>();

  constructor(t: EditTable) {
    this.#t = t;
    this.#key = t.table.positions(t.table.primaryKey) ?? [];
    t.rows.forEach((r, i) => {
      const was = t.was(r);
      if (was) this.#at.set(was.index, i);
    });
    if (this.#key.length === 0) return;
    t.table.records.forEach((r, i) => {
      const k = keyOf(r, this.#key);
      if (k !== undefined && !this.#keys.has(k)) this.#keys.set(k, i);
    });
    for (const r of t.rows) {
      const k = keyOf(r.values, this.#key);
      if (k !== undefined) this.#newKeys.add(k);
    }
  }

  /** The record that a line is about, by its index in the file; undefined: it names no record, or one that is not there. */
  #target(address: Attrs): number | undefined {
    const row = address.get("row");
    return row === undefined ? this.#keys.get(address.all("key").map((v) => `${v}\0`).join("")) : index(row, this.#t.table.records.length);
  }

  /** A `# note` or `# link` line with its address corrected; undefined when its record is gone. */
  #moved(s: string): string | undefined {
    const address = (s.startsWith("# note ") ? noteOf : linkLine)(s.slice(7))[0];
    const old = this.#target(address);
    if (old === undefined) return s;
    const now = this.#at.get(old);
    if (address.has("row")) return now === undefined ? undefined : s.replace(/ row=[0-9]+/, ` row=${now}`);
    if (this.#newKeys.has(address.all("key").map((v) => `${v}\0`).join(""))) return s;
    if (now === undefined) return undefined;
    // its key was changed
    const { values } = this.#t.rows[now]!;
    if (keyOf(values, this.#key) === undefined) throw new WriteError(`${this.#t.table.label}: a null in the primary key`);
    const tokens = this.#key.map((p) => ` ${token("key", values[p]!)}`);
    return s.replace(/ key=("[^"]*(?:""[^"]*)*"|[^ ]*)/gu, (old) => tokens.shift() ?? old);
  }

  /** Lines between the records, without pages: these count the records. */
  #attached(lines: string[]): string[] {
    return lines.filter((s) => !isPage(s)).flatMap((s) => (s.startsWith("# note ") ? (this.#moved(s) ?? []) : s));
  }

  lines(): string[] {
    const t = this.#t;
    const same = sameRecords(t.table.records, t.rows.map((r) => r.values));
    const out: string[] = [];
    for (const s of t.head) {
      let line: string | undefined = s;
      if (s.startsWith("# table ") && t.table.rows !== undefined) line = withKeys(s, [["rows", [String(t.rows.length)]]]);
      else if (s.startsWith("# agg-") && !same) line = undefined;
      else if (s.startsWith("# note ") || s.startsWith("# link ")) line = this.#moved(s);
      if (line !== undefined) out.push(line);
      else while (out.length > 0 && isComment(out.at(-1)!)) out.pop(); // a comment goes with its line
    }
    out.push(...this.#attached(t.top));
    // notes below a record that is gone, but about another one
    const orphans = new Map<number, string[]>();
    for (const [i, notes] of [...t.notes].sort(([a], [b]) => a - b)) {
      if (this.#at.has(i)) continue;
      for (const s of notes) {
        const old = this.#target(noteOf(s.slice(7))[0]);
        const now = old === undefined ? undefined : this.#at.get(old);
        if (now !== undefined) orphans.set(now, [...(orphans.get(now) ?? []), s]);
      }
    }
    t.rows.forEach((r, i) => out.push(t.record(r), ...this.#attached(r.lines), ...this.#attached(orphans.get(i) ?? [])));
    return out;
  }
}

/** The same records, in any order? */
function sameRecords(a: Record[], b: Record[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  const text = (r: Record) => r.map((v) => (v === null ? "\0" : `${v}\0 `)).join("");
  for (const r of a) counts.set(text(r), (counts.get(text(r)) ?? 0) + 1);
  return b.every((r) => {
    const n = counts.get(text(r)) ?? 0;
    counts.set(text(r), n - 1);
    return n > 0;
  });
}

/**
 * A file to change.
 *
 * ```ts
 * const file = new Editor(bytes);
 * const orders = file.table("orders");
 * orders.rows.sort((a, b) => Number(a.get("id")) - Number(b.get("id")));
 * orders.rows[0].set("amount", "7.50");
 * orders.add({ id: "3" });
 * orders.setColumn("amount", { unit: "USD" });
 * const changed = file.bytes();
 * ```
 *
 * A comment between the records moves with the record above it, and goes only with it; a note or a link goes with the
 * record it is about. What the file claims about its data (`rows=`, aggregates, `order=`, sizes) is corrected or
 * dropped. A file that is not changed comes out byte for byte the same.
 */
export class Editor {
  /** The file as it was read. */
  readonly doc: Doc;
  readonly tables: EditTable[];
  readonly #data: Uint8Array;
  readonly #files: Files;
  readonly #newline: string;
  /** The lines of the file block. */
  #head: string[] = [];

  /** The bytes of a `.txtab`. Throws a {@link ReadError} when it cannot be read. */
  constructor(data: Data, options: { files?: FilesInit } = {}) {
    this.#data = bytesOf(data).slice();
    this.#files = filesOf(options.files);
    this.doc = parse(this.#data, { files: this.#files });
    if (!this.doc.ok) throw new ReadError(this.doc.error ?? "not a Text Tables file");
    this.tables = this.doc.tables.map((t) => new EditTable(t));
    const text = utf8(withoutBom(this.#data))!;
    this.#newline = text[text.indexOf("\n") - 1] === "\r" ? "\r\n" : "\n";
    this.#split(linesOf(text));
  }

  /** The table of this name; without a name, the only one. Throws when there is none. */
  table(name?: string): EditTable {
    const found = this.tables.filter((t) => name === undefined || t.table.name === name);
    if (found.length !== 1) throw new WriteError(name === undefined ? `the file has ${found.length} tables: name one` : `no table ${name}`);
    return found[0]!;
  }

  #split(lines: string[]): void {
    let block = this.#head; // where the next line belongs
    let t: EditTable | undefined;
    let data = false; // has the table a header row or a record already?
    let next = 0;
    for (const s of lines) {
      if (isTable(s)) {
        // comments right above the line belong to it
        const own: string[] = [];
        while (!data && block.length > 0 && isComment(block.at(-1)!)) own.unshift(block.pop()!);
        t = this.tables[next++]!;
        data = false;
        block = t.head;
        block.push(...own, s);
        continue;
      }
      if (isSystem(s) || (s === "" && !data)) {
        if (t && data && block !== t.top && s.startsWith("# note ")) {
          const i = t.rows.length - 1;
          t.notes.set(i, [...(t.notes.get(i) ?? []), s]);
        }
        block.push(s);
        continue;
      }
      if (!t) {
        // the first record of a file without # table lines
        t = this.tables[0]!;
        t.head = this.#head;
        this.#head = [];
      }
      if (t.table.header && !data) {
        t.top.push(s);
        block = t.top;
      } else {
        const index = t.rows.length;
        const r = new Row(t, [...t.table.records[index]!], { index, line: s });
        t.rows.push(r);
        block = r.lines;
      }
      data = true;
    }
  }

  /** The file with the changes. Throws a {@link WriteError} when they do not make a readable file. */
  bytes(): Uint8Array {
    const out = [...this.#head];
    let changed = false;
    for (const t of this.tables) {
      const { reference, label } = t.table;
      if (reference !== undefined && t.rows.length > 0) throw new WriteError(`${label}: the data is in ${reference}`);
      changed ||= reference === undefined && t.isChanged;
      for (const s of t.lines()) out.push(s);
    }
    if (equal(out, linesOf(utf8(withoutBom(this.#data))!))) return this.#data.slice(); // also when its lines end in different ways
    let data = this.#join(out);
    let doc = parse(data, { files: this.#files });
    const wrong = new Map(doc.diagnostics.filter((d) => changed && CLAIMS.includes(d.code)).map((d) => [`${d.line} ${d.code}`, d]));
    if (doc.ok && wrong.size > 0) {
      for (const { line, code } of [...wrong.values()].sort((a, b) => b.line - a.line)) {
        if (code === "agg-mismatch") out.splice(line - 1, 1);
        else out[line - 1] = withKeys(out[line - 1]!, [[code === "order-mismatch" ? "order" : "max-value-length", []]]);
      }
      data = this.#join(out);
      doc = parse(data, { files: this.#files });
    }
    if (!doc.ok) throw new WriteError(String(doc.error));
    return data;
  }

  #join(lines: string[]): Uint8Array {
    const end = this.#data.at(-1) === 10 ? this.#newline : "";
    return encode(`${hasBom(this.#data) ? "\ufeff" : ""}${lines.join(this.#newline)}${end}`);
  }
}
