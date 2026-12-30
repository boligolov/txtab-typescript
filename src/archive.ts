// The archive extension: .txtab.zip, its comment, and tables stored by column.

import type { Attrs } from "./attrs.ts";
import { fail } from "./errors.ts";
import { below, type Files, resolve } from "./files.ts";
import type { Doc, Table } from "./model.ts";
import { decode } from "./parse.ts";
import { byteLength, cut, encode, equal, linesOf, trim, utf8, withoutBom, withoutCr } from "./text.ts";
import { fitsExt, uint } from "./vocab.ts";
import { Zip } from "./zip.ts";

const FLAG = "# meta-comment-truncated";

/** What is in a `.txtab.zip`. */
export interface Archive {
  /** The name of the `.txtab` in it. */
  name: string;
  /** The bytes of the `.txtab`. */
  main: Uint8Array;
  /** The other files, and this one; with `list`. */
  files: Required<Files>;
  /** The ZIP comment: a description of the file, when the writer put it there. */
  comment: Uint8Array;
}

/**
 * Opens a `.txtab.zip` without reading the document: to see what is in it, or to change its `.txtab` with an `Editor`.
 * Throws a `ReadError` when it is no such archive.
 */
export function openArchive(data: Uint8Array | ArrayBuffer): Archive {
  try {
    const zip = new Zip(data instanceof Uint8Array ? data : new Uint8Array(data));
    const first = zip.entries[0];
    if (!first) return fail("archive-unreadable", 0, "no files in it");
    if (!fitsExt("archive", "main-file", first.name)) return fail("archive-unreadable", 0, `the first entry is ${first.name}`);
    const entries = new Map<string, (typeof zip.entries)[number]>();
    for (const e of zip.entries) if (!e.name.endsWith("/") && !entries.has(e.name)) entries.set(e.name, e);
    const files: Required<Files> = {
      read(path) {
        const e = entries.get(path);
        try {
          return e && zip.read(e);
        } catch {
          return undefined;
        }
      },
      list: (directory) => below(entries.keys(), directory),
    };
    return { name: first.name, files, main: zip.read(first), comment: zip.comment };
  } catch (e) {
    return fail("archive-unreadable", 0, e instanceof RangeError ? "the archive is cut" : (e as Error).message);
  }
}

const isTable = (s: string): boolean => s === "# table" || s.startsWith("# table ");

/** Lines of the main file that belong in the ZIP comment. */
export function description(main: string): string[] {
  const [first = "", ...rest] = linesOf(main);
  const out = [first];
  let data = false;
  for (const s of rest) {
    if (isTable(s)) data = false;
    else if (s === "" || trim(s) === "#" || s === "# --" || s.startsWith("# -- ")) continue;
    else if (!s.startsWith("# ") || s.startsWith("# page ")) data = true;
    if (!data) out.push(s);
  }
  return out;
}

/** Which lines go first when the comment is too long for all. */
function level(s: string): number {
  const [kw] = cut(s.slice(2), " ");
  if (kw.startsWith("meta-")) return 0;
  if (kw === "column") return 1;
  if (["value", "foreign-key", "unique", "index"].includes(kw)) return 2;
  if (kw.startsWith("agg-")) return 3;
  if (kw === "sql-pre-data" || kw === "sql-post-data") return 4;
  return kw === "sql-dql" ? 5 : 6;
}

/** The ZIP comment that a writer puts into the archive; empty when it does not fit at all. */
export function makeComment(main: string, limit = 0xffff): string {
  const lines = description(main);
  const join = (some: string[]) => some.map((s) => `${s}\n`).join("");
  const all = join(lines);
  if (byteLength(all) <= limit) return all;
  let best = "";
  for (let n = 0; n <= 6; n++) {
    const next = join([lines[0]!, FLAG, ...lines.slice(1).filter((s) => isTable(s) || level(s) < n)]);
    if (byteLength(next) > limit) break;
    best = next;
  }
  return best;
}

/** Is the ZIP comment the description of the main file? */
export function commentFits(comment: Uint8Array, main: Uint8Array): boolean {
  const [text, body] = [utf8(comment), utf8(withoutBom(main))];
  if (text === undefined || body === undefined) return false;
  const got = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").map(withoutCr);
  const want = description(body);
  if (got[1] !== FLAG) return equal(got, want);
  got.splice(1, 1);
  let at = 0;
  const inOrder = got.every((s) => (at = want.indexOf(s, at) + 1) > 0);
  return got[0] === want[0] && inOrder && equal(got.filter(isTable), want.filter(isTable));
}


const MARK = encode("# texttables=");
/** Does a ZIP comment, or a file, begin like a Text Tables file? */
export const isOurs = (data: Uint8Array): boolean => MARK.every((b, i) => data[i] === b);

/** `storage` and `section-size` of a table line. */
interface Storage {
  columns: boolean;
  section?: number;
  /** How many of the two keys make no sense. */
  wrong: number;
}

export function storage(keys: Attrs): Storage {
  const out: Storage = { columns: false, wrong: 0 };
  const [s, n] = [keys.get("storage"), keys.get("section-size")];
  if (s !== undefined) {
    out.columns = s === "columns" && keys.get("reference")?.endsWith("/") === true;
    if (!out.columns && s !== "rows") out.wrong++;
  }
  if (n !== undefined) {
    if (out.columns && fitsExt("archive", "section-size", n)) out.section = uint(n);
    else out.wrong++;
  }
  return out;
}

/** The records of a table that is stored by column, the header row first. undefined: it is stored by row. */
export function columns(doc: Doc, t: Table): string[][] | undefined {
  const { columns: byColumn, section } = storage(t.keys);
  if (!byColumn) return undefined;
  const directory = resolve(t.reference!);
  t.byName = true;
  t.read = false;
  const none = (code: string, detail: string | undefined): string[][] => {
    doc.report(code, t.line, detail);
    return [];
  };
  // name of a column file, without .col → its sections by their first record
  const found = new Map<string, [number, string][]>();
  for (const path of (doc.files.list?.(directory) ?? []).sort()) {
    const [name = "", file, ...more] = path.split("/");
    if (section === undefined ? file !== undefined || !fitsExt("archive", "column-file", name) : more.length > 0 || file === undefined || !fitsExt("archive", "column-file", `${name}.col`) || !fitsExt("archive", "section-file", file)) continue;
    const column = section === undefined ? name.slice(0, -4) : name;
    const all = found.get(column) ?? [];
    all.push([section === undefined ? 0 : uint(file!.slice(0, -4)), path]);
    found.set(column, all);
  }
  const all: { index: number; name: string; values: string[] }[] = [];
  let fits = true;
  for (const [column, sections] of found) {
    const values: string[] = [];
    for (const [k, [start, path]] of sections.sort((a, b) => a[0] - b[0]).entries()) {
      const at = directory === "" ? path : `${directory}/${path}`;
      const raw = doc.files.read(at);
      if (!raw) return none("reference-not-found", at);
      const body = decode(t, raw);
      if (body === undefined) return none("encoding-unsupported", t.keys.get("encoding"));
      const before = values.length;
      if (body !== "") for (const s of linesOf(body)) values.push(s);
      if (section !== undefined && (k * section !== start || before !== start || values.length - before > section)) fits = false;
    }
    const [index, name = ""] = cut(column, "-");
    all.push({ index: uint(index), name, values });
  }
  if (all.length === 0) return none("reference-not-found", t.reference);
  all.sort((a, b) => a.index - b.index);
  const rows = all[0]!.values.length;
  if (!fits || all.some((c, i) => c.index !== i || c.values.length !== rows)) return none("storage-mismatch", t.reference);
  t.read = true;
  const records = Array.from({ length: rows }, (_, i) => all.map((c) => c.values[i]!));
  return t.header ? [all.map((c) => c.name), ...records] : records;
}
