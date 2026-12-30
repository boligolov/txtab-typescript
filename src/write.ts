// Writing a new .txtab in the native form: `;`, quotes only where needed, nulls as empty fields.
//
// The records of a table are read twice, first to see what the data needs (a null marker, escapes), then to write them.

import { makeComment } from "./archive.ts";
import { Attrs, type Keys } from "./attrs.ts";
import { WriteError } from "./errors.ts";
import type { Record } from "./model.ts";
import { encode, hasSpaceAtAnEnd, isBroken, start, trimStart } from "./text.ts";
import { Type } from "./types.ts";
import { CORE, dialectOfType, own } from "./vocab.ts";
import { zip } from "./zip.ts";

/** A table to write. */
export interface NewTable {
  name: string;
  /**
   * Attributes of the `# column` lines, `name` among them: `{ name: "id", type: "long", required: true }`. `null` and
   * `escape` are chosen by the data. A default is given as it is meant: it is escaped here.
   */
  columns: Keys[];
  /**
   * The records, as texts in the notation of the types; null is null. For data that does not fit in memory, a function:
   * it gives the records from the start each time, and has to give the same ones.
   */
  rows: Iterable<Readonly<Record>> | (() => Iterable<Readonly<Record>>);
  /** Keys of the `# table` line; `name` and `rows` are added, and those that say how the data is written are refused. */
  keys?: Keys;
  /** System lines after the columns, without the `# `. */
  lines?: string[];
}

function refuse(why: string): never {
  throw new WriteError(why);
}

const LINE_BREAK = /[\n\r]/;

/** `key=value` of a system line. */
export function token(key: string, value: string): string {
  if (LINE_BREAK.test(value)) refuse(`${key}: a line break in ${start(value)}`);
  if (key === "" || /[ =\n\r]/.test(key)) refuse(`${start(key)} cannot be a key`);
  return value === "" || value.includes(" ") || value.startsWith('"') ? `${key}=${quoted(value, '"')}` : `${key}=${value}`;
}

const quoted = (v: string, quote: string): string => quote + v.replaceAll(quote, quote + quote) + quote;

export const escape = (v: string): string => v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");

/** A field by the core's rules for writers. `alone`: the only one of its record. */
export function field(v: string, alone: boolean, delim: string, quote: string | undefined): string {
  if (LINE_BREAK.test(v)) refuse(`a line break in ${start(v)}: the column needs escape=backslash`);
  const empty = alone && v === "";
  if (!(empty || v.includes(delim) || v.includes("#") || hasSpaceAtAnEnd(v) || (quote !== undefined && v.startsWith(quote)))) return v;
  if (quote !== undefined) return quoted(v, quote);
  if (empty || v.includes(delim) || trimStart(v, " \t").startsWith("#")) refuse(`${start(v)} needs quotes, and the table has quote=none`);
  return v;
}

/** What the data of a column needs. */
interface Plan {
  nulls: boolean;
  empty: boolean;
  escaped: boolean;
  /** Values that a null marker must not be. */
  markers: Set<string>;
  null: string;
}

const recordsOf = (t: NewTable): Iterable<Readonly<Record>> => (typeof t.rows === "function" ? t.rows() : t.rows);

/** The number of records, and how each column is written. Changes the attributes of the columns. */
function look(t: NewTable, columns: Attrs[]): [number, Plan[]] {
  const plans = columns.map((): Plan => ({ nulls: false, empty: false, escaped: false, markers: new Set(), null: "" }));
  const types = columns.map((c) => (c.get("type") === "string" ? undefined : Type.of(c)));
  const label = (i: number) => `${t.name}.${columns[i]!.get("name")}`;
  let count = 0;
  for (const r of recordsOf(t)) {
    count++;
    if (r.length !== columns.length) refuse(`${t.name}: a record with ${r.length} values instead of ${columns.length}`);
    for (let i = 0; i < r.length; i++) {
      const [v, p] = [r[i], plans[i]!];
      if (v === null) {
        p.nulls = true;
        continue;
      }
      if (typeof v !== "string") refuse(`${label(i)}: a value is a ${typeof v}: give a text, or null`);
      if (v === "") p.empty = true;
      else if (LINE_BREAK.test(v)) p.escaped = true;
      if (v.includes("\0")) refuse(`${label(i)}: a value with U+0000, which no text file can hold`);
      if (isBroken(v)) refuse(`${label(i)}: a value with half a character`);
      if (v.startsWith("\\N")) p.markers.add(v);
      if (types[i]?.fits(columns[i]!, v) === false) refuse(`${label(i)}: ${start(v)} is not a ${columns[i]!.get("type")}`);
    }
  }
  columns.forEach((c, i) => {
    const p = plans[i]!;
    c.delete("null"); // a marker without nulls would only be in the way
    if (p.nulls && (Type.of(c)?.hasEmpty ?? true)) {
      if (p.empty) for (p.null = "\\N"; p.markers.has(p.null); ) p.null += "N";
      c.set("null", p.null);
    }
    const d = c.get("default");
    p.escaped ||= c.get("escape") === "backslash" || (d !== undefined && LINE_BREAK.test(d));
    if (p.escaped) {
      c.set("escape", "backslash");
      if (d !== undefined) c.set("default", escape(d));
    }
  });
  return [count, plans];
}

/** Attributes of a column line in the order they are written; the others follow as they are given. */
const ORDER = ["name", "title", "sql-name", "type", "unsigned", "required", "unique", "null", "escape", "enum", "default", "default-by", "identity", "sql-type-", "unit", "description"];

/** Keys that say how the data is written, which is up to the writer. */
const OWN = ["name", "rows", "header", "delim", "quote", "null", "reference", "encoding", "storage"];

function system(s: string): string {
  if (LINE_BREAK.test(s)) refuse(`a line break in a system line: ${start(s)}`);
  return `# ${s}\n`;
}

const line = (keyword: string, keys: Iterable<readonly [string, readonly string[]]>): string =>
  system([keyword, ...[...keys].flatMap(([k, all]) => all.map((v) => token(k, v)))].join(" "));

/** The text of a file, piece by piece. */
export function* pieces(tables: Iterable<NewTable>, lines: Iterable<string>): Generator<string> {
  yield "# texttables=1\n";
  for (const s of lines) yield system(s);
  for (const t of tables) {
    const keys = new Attrs(t.keys);
    const wrong = OWN.find((k) => keys.has(k));
    if (wrong !== undefined) refuse(`${t.name}: ${wrong}= is up to the writer`);
    const columns = t.columns.map((c) => new Attrs(c));
    if (columns.some((c) => !c.has("name"))) refuse(`${t.name}: a column without a name`);
    const [count, plans] = look(t, columns);
    yield line("table", [["name", [t.name]], ["rows", [String(count)]], ...keys]);
    for (const c of columns) {
      const types = [...c.keys()].filter((k) => dialectOfType(k) !== undefined);
      const keys = ORDER.flatMap((k) => (k === "sql-type-" ? types : [k]));
      const written = [...keys, ...[...c.keys()].filter((k) => !keys.includes(k))].map((k): [string, string[]] => {
        const flag = own(CORE.lines.column!.keys, k)?.kind === "flag";
        return [k, c.all(k).filter((v) => !(flag && v === "0"))];
      });
      yield line("column", written);
    }
    for (const s of t.lines ?? []) yield system(s);
    const alone = columns.length === 1;
    const header = columns.map((c) => {
      const cell = c.get("title") ?? c.get("name")!;
      // the only cell with a comma in it would look like a forgotten delimiter
      return alone && CORE.native.delim_suspects.some((x) => cell.includes(x)) ? quoted(cell, '"') : field(cell, alone, ";", '"');
    });
    yield `${header.join(";")}\n`;
    const nulls = plans.map((p) => field(p.null, alone, ";", '"'));
    let written = 0;
    for (const r of recordsOf(t)) {
      if (++written > count || r.length !== columns.length) break;
      yield `${r.map((v, i) => (v === null ? nulls[i] : field(plans[i]!.escaped ? escape(v) : v, alone, ";", '"'))).join(";")}\n`;
    }
    if (written !== count) refuse(`${t.name}: the data changed while it was read`);
  }
}

/** The pieces together, in parts of some size: one text can be too long, and one array of a million too slow. */
export function* chunks(tables: Iterable<NewTable>, lines: Iterable<string>): Generator<Uint8Array> {
  let text = "";
  for (const s of pieces(tables, lines)) {
    text += s;
    if (text.length < 1 << 20) continue;
    yield encode(text);
    text = "";
  }
  yield encode(text);
}

export function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * The bytes of a new `.txtab`; `lines` are system lines of the file block, without the `# `: `["meta-source crm"]`.
 * Throws a {@link WriteError} when something cannot be written.
 */
export function write(tables: Iterable<NewTable>, lines: Iterable<string> = []): Uint8Array {
  return join([...chunks(tables, lines)]);
}

/** The bytes of a `.txtab.zip` with a `.txtab` in it, called `name`. */
export function archive(name: string, main: Uint8Array): Uint8Array {
  if (!/^[^/\\]*\.txtab$/u.test(name)) refuse(`${name}: the name has to end with .txtab`);
  return zip(name, main, encode(makeComment(new TextDecoder().decode(main))));
}
