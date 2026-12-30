// The core of Text Tables 1: bytes of a .txtab → Doc.
//
// The rules come from core.json. Values stay as written: only nulls become null, and escapes are decoded where a column
// asks for it. The first FAIL ends the reading.

import { columns as columnFiles } from "./archive.ts";
import { Attrs } from "./attrs.ts";
import * as check from "./check.ts";
import { Diagnostic, fail, ReadError } from "./errors.ts";
import { type Files, open } from "./files.ts";
import { Column, Doc, type ExtLine, type FieldReader, type ForeignKey, type Note, type Sql, Table } from "./model.ts";
import { cut, decodeAs, encode, equal, linesOf, startsWith, trim, trimEnd, utf8, withoutBom } from "./text.ts";
import { tokensOf, Type } from "./types.ts";
import { CORE, dialectOfType, EXT, type ExtensionName, fits, isCustom, isDialect, isList, keyDef, own, range, regex, uint } from "./vocab.ts";

/** The text up to the closing quote, a doubled one being one, and where it ends. `from` is after the opening quote. */
function unquote(s: string, from: number, quote: string): [string, number] | undefined {
  let doubled = false;
  for (let at = from; ; ) {
    const end = s.indexOf(quote, at);
    if (end < 0) return undefined;
    const next = end + quote.length;
    if (!s.startsWith(quote, next)) {
      const text = s.slice(from, end);
      return [doubled ? text.replaceAll(quote + quote, quote) : text, next];
    }
    doubled = true;
    at = next + quote.length;
  }
}

const skip = (s: string, at: number): number => {
  while (s[at] === " ") at++;
  return at;
};

/** `key=value` tokens of a system line. */
export function tokens(s: string, line: number): [string, string][] {
  const out: [string, string][] = [];
  for (let at = skip(s, 0); at < s.length; at = skip(s, at)) {
    let end = at;
    while (end < s.length && s[end] !== " " && s[end] !== "=") end++;
    const key = s.slice(at, end);
    if (s[end] !== "=") fail("kv-malformed", line, `token without '=': ${key}`);
    if (key === "") fail("kv-malformed", line, "token without a key");
    if (s[end + 1] === '"') {
      const found = unquote(s, end + 2, '"');
      if (!found) fail("kv-malformed", line, "unterminated quote");
      at = found[1];
      if (at < s.length && s[at] !== " ") fail("kv-malformed", line, "text after a closing quote");
      out.push([key, found[0]]);
      continue;
    }
    at = s.indexOf(" ", end);
    if (at < 0) at = s.length;
    out.push([key, s.slice(end + 1, at)]);
  }
  return out;
}

const LEADING = /([a-z][a-z0-9-]*)=("[^"]*(?:""[^"]*)*"|[^" ][^ ]*|)(?: +|$)/uy;
const plain = (v: string): string => (v.startsWith('"') ? v.slice(1, -1).replaceAll('""', '"') : v);

/** The `key=value` tokens at the start of a note or a link, while `known` says so; the text after them; and how many keys are repeated. */
export function leading(payload: string, known: (k: string) => boolean, list: (k: string) => boolean): [Attrs, string, number] {
  const s = trim(payload);
  const keys = new Attrs();
  let [at, again] = [0, 0];
  for (;;) {
    LEADING.lastIndex = at;
    const m = LEADING.exec(s);
    if (!m || (!known(m[1]!) && !isCustom(m[1]!))) return [keys, s.slice(at), again];
    const [k, v] = [m[1]!, plain(m[2]!)];
    if (list(k)) {
      keys.push(k, v);
    } else {
      if (keys.has(k) && !isCustom(k)) again++;
      keys.set(k, v);
    }
    at += m[0].length;
  }
}

/** Keys, text and the number of repeated keys of a note. Never fails. */
export function noteOf(payload: string): [Attrs, string, number] {
  const [keys, s, again] = leading(payload, (k) => own(CORE.lines.note!.keys, k) !== undefined, (k) => isList("note", k));
  return [keys, trim(s === "--" ? "" : s.startsWith("-- ") ? s.slice(3) : s), again];
}

/** Fields of one line (RFC 4180 within the line). */
export function splitLine(s: string, delim: string, quote: string | undefined, line: number): string[] {
  if (quote === undefined || !s.includes(quote)) return s.split(delim);
  const out: string[] = [];
  for (let at = 0; ; ) {
    if (s.startsWith(quote, at)) {
      const found = unquote(s, at + quote.length, quote);
      if (!found) fail("quote-malformed", line, "no closing quote on the line");
      out.push(found[0]);
      if (found[1] === s.length) return out;
      if (!s.startsWith(delim, found[1])) fail("quote-malformed", line, "text after a closing quote");
      at = found[1] + delim.length;
      continue;
    }
    const end = s.indexOf(delim, at);
    if (end < 0) {
      out.push(s.slice(at));
      return out;
    }
    out.push(s.slice(at, end));
    at = end + delim.length;
  }
}

/** RFC 4180 records of another file, with their lines; quoted fields may span lines. */
export function* csvRecords(s: string, delim: string, quote: string | undefined): Generator<[number, string[]]> {
  let line = 1;
  for (let at = 0; at < s.length; ) {
    const [start, fields] = [line, [] as string[]];
    for (;;) {
      if (quote !== undefined && s.startsWith(quote, at)) {
        const found = unquote(s, at + quote.length, quote);
        if (!found) fail("quote-malformed", start, "no closing quote");
        for (let i = found[0].indexOf("\n"); i >= 0; i = found[0].indexOf("\n", i + 1)) line++;
        fields.push(found[0]);
        at = found[1];
        if (s.startsWith(delim, at)) {
          at += delim.length;
          continue;
        }
        if (at < s.length) {
          if (s[at] === "\n") at++;
          else if (s.startsWith("\r\n", at)) at += 2;
          else fail("quote-malformed", start, "text after a closing quote");
        }
        line++;
        break;
      }
      let end = s.indexOf("\n", at);
      if (end < 0) end = s.length;
      const next = s.slice(at, end).indexOf(delim);
      if (next >= 0) {
        fields.push(s.slice(at, at + next));
        at += next + delim.length;
        continue;
      }
      fields.push(s.slice(at, s[end - 1] === "\r" && end > at ? end - 1 : end));
      at = end + 1;
      line++;
      break;
    }
    yield [start, fields];
  }
}

const ESCAPES = CORE.names.escape.backslash!;

export const unescape = (v: string): string => (v.includes("\\") ? v.replace(/\\[^]/g, (two) => own(ESCAPES, two) ?? two) : v);

/** Does a path lead out of the directory of the file? */
export function unsafePath(path: string): boolean {
  if (CORE.kinds.path!.unsafe_patterns!.some((p) => regex(p).test(path))) return true;
  let depth = 0;
  for (const s of path.split("/")) {
    if (s === "..") {
      if (--depth < 0) return true;
    } else if (s !== "" && s !== ".") {
      depth++;
    }
  }
  return false;
}

/** The text of a file of a table; undefined when its encoding is not known. */
export function decode(t: Table, raw: Uint8Array): string | undefined {
  const d = decodeAs(raw, t.keys.get("encoding") ?? "utf-8");
  if (d && d.text === undefined) fail("encoding-invalid-bytes", t.line, t.reference);
  return d?.text;
}

const isKnownDialect = (name: string): boolean => own(CORE.sql.dialects, cut(name, "-")[0]) !== undefined;
const list = (v: string): string[] => v.split(",");

/** A zero-based index below `length`. */
export function index(v: string, length: number): number | undefined {
  return fits("uint", v) && uint(v) < length ? uint(v) : undefined;
}

/**
 * The column that `col=` of a note or a link, or a placeholder names: its position, which is undefined when the column is
 * described but not in the data. null: there is no such column.
 */
export function address(t: Table, col: string): number | undefined | null {
  const c = t.column(col);
  if (c) return c.position;
  const i = t.header ? (t.headerCells?.indexOf(col) ?? -1) : (index(col, t.width ?? 0) ?? -1);
  return i < 0 ? null : i;
}

export const isSystem = (s: string): boolean => s === "#" || s.startsWith("# ");

/** Lines of a block that wait until the whole file is read. */
class Block {
  columns: Column[] = [];
  foreignKeys: { line: number; columns?: string[]; references?: string; onDelete?: string; onUpdate?: string }[] = [];
  sets: { index: boolean; line: number; columns?: string[] }[] = [];
  labels: { line: number; column: string; value: string; label: string }[] = [];
  meta = new Map<string, string>();
  extLines: ExtLine[] = [];
}

/** The table that is being read. */
interface Open {
  table: Table;
  block: Block;
  delimWritten: boolean;
  bound: boolean;
  /** First and last record of the open page, and its line. */
  page?: [number, number, number];
  afterPage: boolean;
}

/** Reads the core, with the keys and lines of `extensions` not reported as unknown. */
export function parseCore(data: Uint8Array, files: Files, extensions: readonly ExtensionName[]): Doc {
  const doc = new Doc();
  doc.files = files;
  data = withoutBom(data);
  const recognizedBy = [...encode(CORE.file.recognized_by)];
  if (!startsWith(data, recognizedBy)) return doc;
  doc.recognized = true;
  try {
    new Reading(doc, extensions).read(data);
  } catch (e) {
    if (!(e instanceof ReadError) || !e.diagnostic) throw e;
    doc.error = e.diagnostic;
    doc.diagnostics.push(e.diagnostic);
  }
  return doc;
}

/** The line of the first bytes that are no UTF-8: no character has a line break inside. */
function wrongLine(data: Uint8Array): number {
  for (let [line, at] = [1, 0]; at <= data.length; line++) {
    let end = data.indexOf(10, at);
    if (end < 0) end = data.length;
    if (utf8(data.subarray(at, end)) === undefined) return line;
    at = end + 1;
  }
  throw new RangeError("the file is too large");
}

const LABEL = /^ *col=([^ ]+) +("[^"]*(?:""[^"]*)*"|[^" ][^ ]*) +([^ ].*)$/su;

class Reading {
  readonly #doc: Doc;
  readonly #extensions: readonly ExtensionName[];
  #first = new Attrs();
  #file = new Block();
  /** Those of the tables that are finished. */
  readonly #blocks: Block[] = [];
  readonly #names = new Set<string>();
  #cur: Open | undefined;
  #inData = false;
  /** Record above each note, while its address is not resolved. */
  readonly #above = new Map<Note, number | undefined>();

  constructor(doc: Doc, extensions: readonly ExtensionName[]) {
    this.#doc = doc;
    this.#extensions = extensions;
  }

  #warn(code: string, line: number, detail = ""): void {
    this.#doc.report(code, line, detail);
  }

  read(data: Uint8Array): void {
    const doc = this.#doc;
    let end = data.indexOf(10);
    if (end < 0) end = data.length;
    if (data.subarray(0, end).some((b) => b >= 0x80)) fail("first-line-not-ascii", 1);
    const text = utf8(data) ?? fail("encoding-invalid-bytes", wrongLine(data));
    const nul = text.indexOf("\0");
    if (nul >= 0) fail("encoding-invalid-bytes", text.slice(0, nul).split("\n").length, "U+0000");
    const lines = linesOf(text);
    this.#firstLine(lines[0]!.slice(2));
    for (let i = 1; i < lines.length; i++) this.#line(lines[i]!, i + 1);
    if (this.#cur) this.#finish(this.#cur);
    doc.meta = this.#file.meta;
    doc.extLines = this.#file.extLines;
    const claim = this.#first.get("tables");
    if (claim !== undefined && uint(claim) !== doc.tables.length) this.#warn("tables-mismatch", 1, `tables=${claim}, found ${doc.tables.length}`);
    resolveKeys(doc, this.#blocks);
    check.primaryKeys(doc);
    check.values(doc);
    this.#resolveNotes();
  }

  #line(s: string, line: number): void {
    if (isSystem(s)) return this.#systemLine(s, line);
    if (s === "" && !this.#inData) return;
    const t = (this.#cur ??= this.#implicit(line));
    const { delim, quote, width, reference } = t.table;
    if (reference !== undefined) fail("data-in-reference-table", line);
    if (width === undefined && !t.delimWritten && !(quote !== undefined && s.startsWith(quote)) && !s.includes(delim)) {
      if (CORE.native.delim_suspects.some((c) => s.includes(c))) this.#warn("delim-missing", line);
    }
    this.#inData = true;
    t.afterPage = false;
    this.#record(t, splitLine(s, delim, quote, line), line);
  }

  #firstLine(payload: string): void {
    const first = this.#kv("first line", payload, 1);
    this.#doc.version = first.get("texttables") ?? "";
    if (this.#doc.version !== "1") this.#warn("version-unknown", 1, this.#doc.version);
    this.#first = this.#checkKeys("first line", first, 1);
    for (const [k, all] of this.#first) {
      if (k !== "texttables" && own(CORE.lines["first line"]!.keys, k)) this.#doc.firstLine.set(k, ...all);
    }
  }

  /** Tokens of a line as keys and values; a repeated key is reported. */
  #kv(kind: string, payload: string, line: number): Attrs {
    const out = new Attrs();
    for (const [k, v] of tokens(payload, line)) {
      if (isList(kind, k)) {
        out.push(k, v);
        continue;
      }
      if (out.has(k) && !isCustom(k)) this.#warn("key-duplicate", line, k);
      out.set(k, v);
    }
    return out;
  }

  /** The keys that count. */
  #checkKeys(kind: string, attrs: Attrs, line: number): Attrs {
    const spec = CORE.lines[kind]!;
    const out = new Attrs();
    for (const [k, all] of attrs) {
      if (isCustom(k)) {
        out.set(k, ...all);
        continue;
      }
      if (spec.misplaced_keys?.includes(k)) {
        this.#warn("key-misplaced", line, k);
        continue;
      }
      const d = keyDef(kind, k);
      if (!d) {
        if (!this.#isKnownKey(kind, k)) this.#warn(spec.unknown_key ?? "key-unknown", line, k);
        out.set(k, ...all);
        continue;
      }
      let good = all.filter((v) => fits(d.kind, v));
      if (good.length < all.length) {
        const wrong = new Diagnostic(d.invalid ?? "value-invalid", line, `${k}=${all.join(", ")}`);
        if (wrong.severity === "FAIL") fail(wrong.code, line, wrong.detail);
        this.#doc.diagnostics.push(wrong);
        if (!d.list) good = [...all]; // kept as written
      }
      if (d.unsafe !== undefined && unsafePath(all[0]!)) fail(d.unsafe, line, all[0]);
      if (d.only_with !== undefined && !attrs.has(d.only_with)) {
        this.#warn("key-misplaced", line, k);
        continue;
      }
      out.set(k, ...good);
    }
    return out;
  }

  #isKnownKey(kind: string, key: string): boolean {
    return (kind === "table" || kind === "column") && this.#extensions.some((x) => own(EXT[x]![kind], key) !== undefined);
  }

  #isKnownLine(kw: string): boolean {
    const is = (k: string) => (k.endsWith("*") ? kw.startsWith(k.slice(0, -1)) : kw === k);
    return this.#extensions.some((x) => Object.keys(EXT[x]!.lines ?? {}).some(is));
  }

  #systemLine(s: string, line: number): void {
    const [kw, payload = ""] = trim(s) === "#" ? ["--"] : cut(s.slice(2), " ");
    if (kw === "--" || isCustom(kw)) return;
    const t = this.#cur;
    if (kw === "table") {
      if (this.#inData && t?.table.implicit) fail("data-in-file-block", line);
      const f = this.#file;
      if (!t && f.columns.length + f.foreignKeys.length + f.sets.length + f.labels.length > 0) fail("column-in-file-block", line);
      if (t) this.#finish(t);
      this.#cur = this.#newTable(payload, line);
      this.#inData = false;
      return;
    }
    if (!t) return this.#directive(kw, payload, line, this.#file, undefined);
    // without a header row a page may start before the first record
    if (kw === "page" && (this.#inData || (!t.table.header && t.table.reference === undefined))) {
      this.#inData = true;
      return this.#page(t, payload, line);
    }
    const { records, headerCells, header, delim, quote, position } = t.table;
    if (this.#inData && kw === "note") return this.#note(payload, line, position, records.length > 0 ? records.length - 1 : undefined);
    const afterPage = t.afterPage;
    t.afterPage = false;
    if (this.#inData && kw === "header") {
      if (!afterPage || !header || !headerCells || !equal(splitLine(payload, delim, quote, line), headerCells)) this.#warn("page-mismatch", line);
      return;
    }
    if (this.#inData) fail("directive-after-data", line, kw);
    this.#directive(kw, payload, line, t.block, t.table);
  }

  /** A line of the file block, or of the block of a table. */
  #directive(kw: string, payload: string, line: number, block: Block, t: Table | undefined): void {
    if (!regex(CORE.file.keyword_pattern).test(kw)) fail("keyword-malformed", line, kw);
    if (kw === "column") {
      this.#column(this.#kv(kw, payload, line), line, t?.header ?? true, block.columns);
    } else if (kw === "foreign-key") {
      const a = this.#checkKeys(kw, this.#kv(kw, payload, line), line);
      const [columns, references, onDelete, onUpdate] = ["columns", "references", "on-delete", "on-update"].map((k) => a.get(k));
      block.foreignKeys.push({ line, ...(columns !== undefined && { columns: list(columns) }), ...(references !== undefined && { references }), ...(onDelete !== undefined && { onDelete }), ...(onUpdate !== undefined && { onUpdate }) });
    } else if (kw === "unique" || kw === "index") {
      const columns = this.#checkKeys(kw, this.#kv(kw, payload, line), line).get("columns");
      block.sets.push({ index: kw === "index", line, ...(columns !== undefined && { columns: list(columns) }) });
    } else if (kw === "value") {
      const m = LABEL.exec(trimEnd(payload));
      if (!m || !fits("identifier", m[1]!)) return this.#warn("label-malformed", line);
      block.labels.push({ line, column: m[1]!, value: plain(m[2]!), label: m[3]! });
    } else if (kw === "note") {
      this.#note(payload, line, t?.position, undefined);
    } else if (kw === "page" || kw === "header") {
      this.#warn("page-mismatch", line);
    } else if (kw.startsWith("sql-") && own(CORE.lines, kw)) {
      this.#sql(kw, payload, line, t?.position);
    } else if (kw.startsWith("meta-")) {
      const key = kw.slice(5);
      if (block.meta.has(key)) this.#warn("meta-duplicate", line, key);
      block.meta.set(key, trim(payload, " \t"));
    } else if (this.#isKnownLine(kw)) {
      block.extLines.push({ keyword: kw, payload, line });
    } else {
      this.#warn("keyword-unknown", line, kw);
    }
  }

  #column(written: Attrs, line: number, header: boolean, columns: Column[]): void {
    const attrs = this.#checkKeys("column", written, line);
    if (header && !attrs.has("name")) fail("column-missing-name", line);
    if (!header && !attrs.has("index")) fail("column-missing-index", line);
    if (attrs.get("type") === "boolean" && tokensOf(attrs, "true").some((x) => tokensOf(attrs, "false").includes(x))) {
      fail("value-invalid", line, "true and false have a token in common");
    }
    const keys = CORE.lines.column!.keys!;
    const isWritten = (k: string) => attrs.has(k) && !(attrs.get(k) === "0" && own(keys, k)?.kind === "flag");
    for (const k of attrs.keys()) {
      if (isWritten(k) && own(keys, k)?.excludes?.some(isWritten)) fail("value-invalid", line, `${k} with another default`);
    }
    for (const k of attrs.keys()) {
      const dialect = dialectOfType(k);
      if (dialect !== undefined && !isKnownDialect(dialect)) this.#warn("sql-dialect-unknown", line, k);
    }
    const c = new Column(attrs, line, header ? undefined : uint(attrs.get("index")!));
    const isOther = (o: Column) => !((c.name !== undefined && o.name === c.name) || (c.index !== undefined && o.index === c.index));
    const others = columns.filter(isOther);
    if (others.length < columns.length) this.#warn("column-duplicate", line, c.label);
    columns.splice(0, columns.length, ...others, c);
  }

  #note(payload: string, line: number, table: number | undefined, above: number | undefined): void {
    const [keys, text, again] = noteOf(payload);
    for (let i = 0; i < again; i++) this.#warn("key-duplicate", line);
    const note: Note = { table, row: undefined, col: keys.get("col"), keys, text, line };
    this.#doc.notes.push(note);
    this.#above.set(note, above);
  }

  #sql(keyword: string, payload: string, line: number, table: number | undefined): void {
    const [dialect, rest = ""] = cut(trim(payload), " ");
    const statement = trim(rest);
    const sql: Sql = { table, keyword, dialect, line };
    if (statement === "" || !isDialect(dialect)) return this.#warn("sql-malformed", line);
    if (statement.startsWith(`${CORE.sql.script_key}=`)) {
      let all: [string, string][] = [];
      try {
        all = tokens(statement, line);
      } catch (e) {
        if (!(e instanceof ReadError)) throw e;
      }
      const path = all.length === 1 ? all[0]![1] : "";
      if (path === "") return this.#warn("sql-malformed", line);
      if (unsafePath(path)) fail("reference-escapes-dir", line, path);
      sql.reference = path;
    } else {
      sql.statement = statement;
    }
    if (!isKnownDialect(dialect)) this.#warn("sql-dialect-unknown", line, dialect);
    this.#doc.sql.push(sql);
  }

  #newTable(payload: string, line: number): Open {
    const t = new Table();
    const keys = (t.keys = this.#checkKeys("table", this.#kv("table", payload, line), line));
    t.name = keys.get("name");
    if (t.name !== undefined) {
      if (this.#names.has(t.name)) fail("table-name-duplicate", line, t.name);
      this.#names.add(t.name);
    }
    t.line = line;
    t.position = this.#doc.tables.length;
    const [rows, key] = [keys.get("rows"), keys.get("primary-key")];
    t.rows = rows === undefined ? undefined : uint(rows);
    t.primaryKey = key === undefined ? [] : list(key);
    t.header = keys.get("header") !== "0";
    t.reference = keys.get("reference");
    return this.#prepare(t, new Block(), line);
  }

  /** The table of a file without `# table` lines: what was the file block is its block. */
  #implicit(line: number): Open {
    const t = new Table();
    t.implicit = true;
    const block = this.#file;
    this.#file = new Block();
    this.#file.meta = new Map(block.meta);
    return this.#prepare(t, block, line);
  }

  #prepare(t: Table, block: Block, line: number): Open {
    const kind = t.reference === undefined ? CORE.native : CORE.described;
    const written = t.keys.get("delim") ?? this.#first.get("delim");
    const delim = written ?? kind.delim;
    const quote = t.keys.get("quote") ?? this.#first.get("quote") ?? kind.quote;
    t.delim = own(CORE.names.delim, delim) ?? delim;
    const q = own(CORE.names.quote, quote);
    t.quote = q === undefined ? quote : (q ?? undefined);
    if (t.delim === t.quote) fail("value-invalid", line, "delim equals quote");
    if (t.reference !== undefined && written === undefined && !t.reference.endsWith("/")) this.#warn("delim-missing", line, t.reference);
    t.markers = (t.keys.has("null") ? t.keys : this.#first).all("null");
    return { table: t, block, delimWritten: written !== undefined, bound: false, afterPage: false };
  }

  /** Finds the described columns in the data, once the header row or the first record is known. */
  #bind(o: Open): void {
    const t = o.table;
    o.bound = true;
    t.columns = o.block.columns;
    const taken = new Map<number, Column>();
    const cells = new Map<string, number>();
    t.headerCells?.forEach((h, i) => cells.has(h) || cells.set(h, i));
    for (const c of t.columns) {
      let at = c.index;
      if (t.header) at = cells.get(cellOf(t, c));
      else if (at !== undefined && t.width !== undefined && at >= t.width) at = undefined;
      if (at === undefined) continue;
      if (taken.has(at)) {
        this.#warn("column-duplicate", c.line, c.label);
        continue;
      }
      taken.set(at, c);
      c.position = at;
    }
    t.readers = Array.from({ length: t.width ?? 0 }, (_, p) => fieldReader(t.markers, taken.get(p)));
  }

  #record(o: Open, fields: string[], line: number): void {
    const t = o.table;
    if (t.header && !t.headerCells) {
      t.width = fields.length;
      t.headerCells = fields;
      this.#bind(o);
      return;
    }
    if (t.width === undefined) {
      t.width = fields.length;
      this.#bind(o);
    }
    if (fields.length !== t.width) {
      fail("record-arity-mismatch", line, `${fields.length} instead of ${t.width}${t.reference === undefined ? "" : `, in ${t.reference}`}`);
    }
    const { readers } = t;
    t.records.push(fields.map((f, i) => readers[i]!(f)));
  }

  #page(o: Open, payload: string, line: number): void {
    this.#closePage(o);
    const a = this.#checkKeys("page", this.#kv("page", payload, line), line);
    o.afterPage = true;
    const { name, position, records } = o.table;
    const rows = a.get("rows");
    const [first, last] = rows === undefined ? [-1, -1] : range(rows);
    if (first !== records.length || (a.get("table") ?? name ?? String(position)) !== (name ?? String(position))) return this.#warn("page-mismatch", line);
    o.page = [first, last, line];
  }

  #closePage(o: Open): void {
    if (o.page && o.page[1] + 1 !== o.table.records.length) this.#warn("page-mismatch", o.page[2]);
    delete o.page;
  }

  #readReference(o: Open, reference: string): void {
    const t = o.table;
    const rows = this.#extensions.includes("archive") ? columnFiles(this.#doc, t) : undefined;
    if (rows) {
      for (const r of rows) this.#record(o, r, 0);
      return;
    }
    t.read = false;
    const raw = open(this.#doc.files, reference);
    if (!raw) return this.#warn("reference-not-found", t.line, reference);
    const body = decode(t, raw);
    if (body === undefined) return this.#warn("encoding-unsupported", t.line, t.keys.get("encoding"));
    t.read = true;
    for (const [line, fields] of csvRecords(body, t.delim, t.quote)) this.#record(o, fields, line);
  }

  #finish(o: Open): void {
    const t = o.table;
    if (t.reference !== undefined) this.#readReference(o, t.reference);
    this.#closePage(o);
    if (!o.bound) this.#bind(o);
    if (t.read) {
      for (const c of t.columns) {
        if (t.headerCells) {
          const cell = cellOf(t, c);
          const titled = c.attrs.has("title") && !t.byName;
          if (!t.headerCells.includes(cell)) this.#warn(titled ? "column-title-header-mismatch" : "column-name-header-mismatch", c.line, cell);
        } else if (c.index !== undefined && t.width !== undefined && c.index >= t.width) {
          this.#warn("column-count-mismatch", c.line, String(c.index));
        }
      }
      if (t.rows !== undefined && t.rows !== t.records.length) this.#warn("rows-mismatch", t.line, `rows=${t.rows}, records ${t.records.length}`);
    }
    for (const c of t.columns) {
      const unit = c.get("unit");
      if (unit?.startsWith("@") && !t.column(unit.slice(1))) fail("unit-unknown-column", c.line, unit);
    }
    t.meta = o.block.meta;
    t.extLines = o.block.extLines;
    this.#doc.tables.push(t);
    this.#blocks.push(o.block);
  }

  #resolveNotes(): void {
    const { tables, notes } = this.#doc;
    const implicit = tables.length === 1 && tables[0]!.implicit;
    for (const n of notes) {
      const [row, key, above] = [n.keys.get("row"), n.keys.all("key"), this.#above.get(n)];
      const hasKey = n.keys.has("key");
      if (n.col === undefined && row === undefined && !hasKey) {
        n.row = above;
        continue;
      }
      if (implicit) n.table = 0;
      const t = n.table === undefined ? undefined : tables[n.table];
      if (t && !t.read) continue;
      let good = t !== undefined && !(row !== undefined && hasKey) && (n.col === undefined || address(t, n.col) !== null);
      if (row === undefined && !hasKey) {
        n.row = above;
      } else if (good) {
        n.row = row === undefined ? t!.find(key) : index(row, t!.records.length);
        good = n.row !== undefined;
      }
      if (!good) this.#warn("note-unresolved", n.line, [...n.text].slice(0, 40).join(""));
    }
  }
}

/** The text of the header cell of a column. */
const cellOf = (t: Table, c: Column): string => (t.byName ? undefined : c.get("title")) ?? c.name ?? "";

function fieldReader(markers: readonly string[], c: Column | undefined): FieldReader {
  const a = c?.attrs ?? new Attrs();
  const type = Type.of(a);
  const nulls = new Set([...markers, ...a.all("null")]);
  if (type && !type.hasEmpty) nulls.add(""); // there is no empty number or date
  if (type?.name === "boolean" && !type.array) for (const x of [...tokensOf(a, "true"), ...tokensOf(a, "false")]) nulls.delete(x);
  if (a.get("escape") === "backslash") return (f) => (nulls.has(f) ? null : unescape(f));
  return (f) => (nulls.has(f) ? null : f);
}

function resolveKeys(doc: Doc, blocks: Block[]): void {
  for (const t of doc.tables) {
    if (t.describes(t.primaryKey)) continue;
    doc.report("primary-key-unresolved", t.line, t.primaryKey.join(","));
    t.primaryKey = [];
  }
  doc.tables.forEach((t, i) => {
    const block = blocks[i]!;
    for (const l of block.labels) {
      if (!t.column(l.column)) {
        doc.report("columns-unresolved", l.line, l.column);
        continue;
      }
      const labels = t.labels.get(l.column) ?? new Map<string, string>();
      if (labels.has(l.value)) doc.report("key-duplicate", l.line, l.value);
      t.labels.set(l.column, labels.set(l.value, l.label));
    }
    for (const s of block.sets) {
      if (!s.columns || !t.describes(s.columns)) {
        doc.report("columns-unresolved", s.line, s.columns?.join(","));
        continue;
      }
      t.setLines.set(s.columns.join(","), s.line);
      (s.index ? t.index : t.unique).push(s.columns);
    }
    const keys: { columns: string[]; references: string; line: number; actions?: Pick<ForeignKey, "onDelete" | "onUpdate"> }[] = [];
    for (const c of t.columns) {
      const references = c.get("references");
      if (references === undefined) continue;
      if (c.name === undefined) doc.report("references-unresolved", c.line, references);
      else keys.push({ columns: [c.name], references, line: c.line });
    }
    for (const { line, columns, references, ...actions } of block.foreignKeys) {
      if (columns && references !== undefined) keys.push({ columns, references, line, actions });
      else doc.report("references-unresolved", line);
    }
    for (const { columns, references, line, actions } of keys) {
      const [name, names] = cut(references, ".");
      const to = doc.table(name);
      const target = names === undefined ? (to?.primaryKey ?? []) : list(names);
      if (!to?.describes(target) || target.length === 0 || target.length !== columns.length || !t.describes(columns)) {
        doc.report("references-unresolved", line, name);
        continue;
      }
      const f: ForeignKey = { columns, table: name, target: [...target], ...actions };
      t.foreignKeys.push(f);
    }
  });
}
