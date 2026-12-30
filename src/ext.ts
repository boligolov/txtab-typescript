// The extensions on top of the core: constraints, formats, analytics, sizes, links.
//
// The rules come from extensions.json. An extension reports, and adds Column.parsed, Table.links and Table.aggregates;
// it never changes the records.

import type { Attrs } from "./attrs.ts";
import type { Column, Doc, ExtLine, Table } from "./model.ts";
import { compareDecimals, decimal, type Decimal, sum } from "./num.ts";
import { address, index, leading, splitLine } from "./parse.ts";
import { compare, count, cut } from "./text.ts";
import { days, inRange, seconds, Type } from "./types.ts";
import { AGGREGATES, CORE, EXT, type ExtensionName, fitsExt, own, regex, type TypeDef, uint, whole } from "./vocab.ts";
import { ReadError } from "./errors.ts";

/** A type for extensions: without a size. */
interface Simple {
  name: string;
  def: TypeDef;
  unsigned: boolean;
}

/** A value to compare with others of its type: a number, seconds with the digits of their fraction, or a text. */
type Value = Decimal | { time: number; fraction: string } | string;

const NAN = Symbol("NaN");
/** What a text is in a type; undefined: it does not fit. */
type Read = Value | typeof NAN | undefined;

const isNumber = (t: Simple): boolean => t.def.min !== undefined || ["decimal", "float", "double"].includes(t.name);
const isTime = (t: Simple): boolean => ["date", "time", "datetime", "datetimetz"].includes(t.name);

function named(name: string): Simple | undefined {
  const def = own(CORE.types, name);
  return def && { name, def, unsigned: false };
}

/** undefined for an array, or without a type. */
function simple(a: Attrs): Simple | undefined {
  const t = Type.of(a);
  return t && !t.array ? { name: t.name, def: t.def, unsigned: a.flag("unsigned") && t.def.unsigned_max !== undefined } : undefined;
}

function read(t: Simple, s: string): Read {
  if (!(isNumber(t) || isTime(t)) || !regex(t.def.pattern!).test(s)) return undefined;
  if (isNumber(t)) return t.def.min !== undefined && !inRange(t.def, t.unsigned, s) ? undefined : (decimal(s) ?? NAN);
  if (t.name === "date") {
    const n = days(s);
    return n === undefined ? undefined : { time: n, fraction: "" };
  }
  const found = seconds(t.name === "time" ? `1970-01-01T${s}` : s);
  return found && { time: found[0], fraction: found[1].replace(/0+$/, "") };
}

const compareValues = (a: Value, b: Value): number => {
  if (typeof a === "string") return compare(a, b as string);
  if ("time" in a) return a.time - (b as typeof a).time || compare(a.fraction, (b as typeof a).fraction);
  return compareDecimals(a, b as Decimal);
};

/** Is the type one of `types`? Without such a list any is, and none too. */
const allowed = (types: string[] | undefined, t: Simple | undefined): boolean => types === undefined || (t !== undefined && types.includes(t.name));

/** How the texts of a column are written: a text → core notation, or undefined when it cannot be read. */
type Format = (s: string) => string | undefined;

const TOKENS = EXT.formats!.tokens!;
const TOKEN = new RegExp(`'[^']*'|${Object.keys(TOKENS).sort((a, b) => b.length - a.length).join("|")}|.`, "gsu");
const PARTS: Record<string, string[]> = {
  date: ["year", "month", "day"],
  time: ["hour", "minute"],
  datetime: ["year", "month", "day", "hour", "minute"],
  datetimetz: ["year", "month", "day", "hour", "minute", "offset"],
};

/** The reader of a `format=`; undefined when it makes no sense. */
function timeFormat(t: Simple, format: string): Format | undefined {
  const all: string[] = format.match(TOKEN) ?? [];
  const parts: string[] = [];
  let rx = "";
  for (const [i, x] of all.entries()) {
    const token = own(TOKENS, x);
    if (!token) {
      if (/^([A-Za-z]|')$/.test(x)) return undefined;
      rx += (x === "''" ? "'" : x.startsWith("'") ? x.slice(1, -1) : x).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
      continue;
    }
    const next = all[i + 1] ?? "";
    // one or two digits, and then another: nobody can tell where the first ends
    if (["M", "d", "H", "h"].includes(x) && (/^[0-9]|^.[0-9]/su.test(next) || (own(TOKENS, next) && next !== "a" && next !== "XXX"))) return undefined;
    parts.push(token.part);
    rx += `(${token.pattern})`;
  }
  const need = PARTS[t.name]!;
  const may = t.name === "date" ? [] : ["second", "millisecond", "half"];
  const has = (p: string) => parts.includes(p);
  if (new Set(parts).size !== parts.length || !need.every(has) || !parts.every((p) => need.includes(p) || may.includes(p))) return undefined;
  if (has("half") !== all.some((x) => x === "hh" || x === "h") || (has("millisecond") && !has("second"))) return undefined;
  const [pattern, short] = [new RegExp(`^${rx}$`, "su"), all.includes("yy")];
  const two = (n: number | string) => String(n).padStart(2, "0");
  return (s) => {
    const m = pattern.exec(s);
    if (!m) return undefined;
    const g = new Map(parts.map((p, i) => [p, m[i + 1]!]));
    let out = "";
    if (t.name !== "time") {
      const y = Number(g.get("year"));
      out = `${String(y + (short ? (y >= 70 ? 1900 : 2000) : 0)).padStart(4, "0")}-${two(g.get("month")!)}-${two(g.get("day")!)}`;
    }
    if (t.name !== "date") {
      let h = Number(g.get("hour"));
      const half = g.get("half");
      if (half !== undefined) {
        if (h < 1 || h > 12) return undefined;
        h = (h % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
      }
      const ms = g.get("millisecond");
      out += `${out && "T"}${two(h)}:${g.get("minute")}:${g.get("second") ?? "00"}${ms === undefined ? "" : `.${ms}`}${g.get("offset") ?? ""}`;
    }
    return read(t, out) === undefined ? undefined : out;
  };
}

function numberFormat(t: Simple, point: string, group: string | undefined): Format {
  const groups = group === undefined ? undefined : new RegExp(`(?<=[0-9])[${group === " " ? " \\u00a0\\u202f" : group.replace(/[\\\]^-]/g, "\\$&")}](?=[0-9])`, "gu");
  return (s) => {
    const [head, tail] = cut(s, point);
    if (tail !== undefined && t.def.min !== undefined) return undefined;
    const whole = groups ? head.replace(groups, "") : head;
    if (point !== "." && (whole.includes(".") || tail?.includes("."))) return undefined; // a point is no mark here
    const out = tail === undefined ? whole : `${whole}.${tail}`;
    return read(t, out) === undefined ? undefined : out;
  };
}

/** The format of a column. undefined: it has none; null: its keys make no sense. */
function formatOf(a: Attrs): Format | undefined | null {
  const keys = EXT.formats!.column!;
  const mine = [...a.keys()].filter((k) => k !== "example" && own(keys, k));
  if (mine.length === 0) return undefined;
  const parseAs = a.get("parse-as");
  const t = parseAs === undefined ? undefined : named(parseAs);
  for (const k of mine) {
    const d = keys[k]!;
    // the pattern of a format takes exponential time; its tokens are looked at below
    if ((d.kind !== "format" && !fitsExt("formats", d.kind, a.get(k)!)) || (d.only_with !== undefined && !a.has(d.only_with)) || !allowed(d.types, t)) return null;
  }
  if ((a.get("type") ?? "string") !== "string") return null;
  if (!t) return (s) => s;
  if (isTime(t)) {
    const format = a.get("format");
    return format === undefined ? (s) => (read(t, s) === undefined ? undefined : s) : (timeFormat(t, format) ?? null);
  }
  const [point, group] = [a.get("decimal-mark") ?? keys["decimal-mark"]!.default!, a.get("group-mark")];
  return point === group ? null : numberFormat(t, point, group);
}

/** A column with what the extensions need to know of it. */
interface Col {
  c: Column;
  type: Simple | undefined;
  /** The values that are not null; undefined: the column is not in the data, or the data was not read. */
  values: string[] | undefined;
  /** The values, divided at the separator. */
  parts: string[];
  read: (s: string) => Read;
}

/** Checks and results of the extensions for a file that was read. */
export function apply(doc: Doc, names: readonly ExtensionName[]): void {
  if (doc.tables.length > 0) {
    for (const l of doc.extLines) doc.report(l.keyword === "link" ? "link-unresolved" : "agg-misplaced", l.line, l.keyword);
  }
  for (const t of doc.tables) {
    if (names.includes("links")) links(doc, t);
    const cols = t.columns.map((c) => column(doc, t, c, names.includes("formats")));
    if (names.includes("sizes")) sizes(doc, t);
    if (names.includes("constraints")) for (const c of cols) constraints(doc, c);
    if (names.includes("analytics")) {
      for (const c of cols) analytics(doc, c);
      aggregates(doc, t, cols);
    }
  }
}

function column(doc: Doc, t: Table, c: Column, formats: boolean): Col {
  const format = formats ? formatOf(c.attrs) : undefined;
  if (format === null) doc.report("format-invalid", c.line, c.label);
  const parseAs = format ? c.get("parse-as") : undefined;
  const separator = format ? c.get("separator") : undefined;
  const type = (parseAs === undefined ? undefined : named(parseAs)) ?? simple(c.attrs);
  const split = (v: string) => (separator === undefined ? [v] : v.split(separator));
  const p = c.position;
  let values: string[] | undefined;
  if (t.read && t.width !== undefined && p !== undefined) {
    const all = t.records.map((r) => (parseAs !== undefined && r[p] === "" ? null : r[p]!)); // an empty value is not parsed
    values = all.filter((v) => v !== null);
    if (format) {
      let wrong: string | undefined;
      c.parsed = all.map((v) => {
        if (v === null) return null;
        const parts = split(v).map((x) => format(x) ?? null);
        if (parts.includes(null)) wrong ??= v;
        return separator === undefined ? parts[0]! : parts;
      });
      if (wrong !== undefined) doc.report("format-mismatch", c.line, `${c.label} has ${JSON.stringify(wrong)}`);
    }
  }
  return {
    c,
    type,
    values,
    parts: separator === undefined ? (values ?? []) : (values ?? []).flatMap(split),
    read(s) {
      const x = format ? format(s) : s;
      return type && x !== undefined ? read(type, x) : undefined;
    },
  };
}

function sizes(doc: Doc, t: Table): void {
  for (const k of Object.keys(EXT.sizes!.table!)) {
    const v = t.keys.get(k);
    if (v === undefined) continue;
    if (!fitsExt("sizes", "uint", v)) doc.report("size-invalid", t.line, k);
    else if (k === "columns" && t.width !== undefined && uint(v) !== t.width) doc.report("columns-mismatch", t.line, `columns=${v}, found ${t.width}`);
  }
  for (const c of t.columns) {
    const v = c.get("max-value-length");
    if (v === undefined) continue;
    if (!fitsExt("sizes", "uint", v)) {
      doc.report("size-invalid", c.line, c.label);
      continue;
    }
    const p = c.position;
    if (!t.read || t.width === undefined || p === undefined) continue;
    const longest = t.records.reduce((n, r) => Math.max(n, count(r[p] ?? "")), 0);
    if (longest !== uint(v)) doc.report("max-value-length-mismatch", c.line, `${c.label}: the longest value has ${longest}`);
  }
}

function constraints(doc: Doc, { c, type, parts, read: readPart }: Col): void {
  const good = new Map<string, Value | number | RegExp>();
  for (const [k, d] of Object.entries(EXT.constraints!.column!)) {
    const v = c.get(k);
    if (v === undefined) continue;
    let limit: Value | number | RegExp | undefined;
    if (fitsExt("constraints", d.kind, v) && allowed(d.types, type)) {
      if (d.kind === "bound") {
        const x = type && read(type, v);
        if (x !== NAN) limit = x;
      } else {
        limit = d.kind === "uint" ? uint(v) : whole(v);
      }
    }
    const low = good.get(d.not_less_than ?? "");
    if (limit !== undefined && low !== undefined) {
      const below = typeof limit === "number" ? limit < (low as number) : compareValues(limit as Value, low as Value) < 0;
      if (below) limit = undefined;
    }
    if (limit === undefined) doc.report(d.invalid ?? "constraint-invalid", c.line, `${k}, ${c.label}`);
    else {
      good.set(k, limit);
      c.limits.set(k, v);
    }
  }
  for (const [k, limit] of good) {
    const keeps = (x: string): boolean => {
      if (limit instanceof RegExp) return limit.test(x);
      if (typeof limit === "number") return k === "len-min" ? count(x) >= limit : count(x) <= limit;
      const v = readPart(x);
      if (v === undefined || v === NAN) return false;
      const order = compareValues(v, limit);
      return k === "min" ? order >= 0 : order <= 0;
    };
    const wrong = parts.find((x) => !keeps(x));
    if (wrong !== undefined) doc.report("constraint-violation", c.line, `${k}, ${c.label} has ${JSON.stringify(wrong)}`);
  }
}

function analytics(doc: Doc, { c, type, values, read }: Col): void {
  for (const [k, d] of Object.entries(EXT.analytics!.column!)) {
    const v = c.get(k);
    if (v === undefined) continue;
    if (!fitsExt("analytics", d.kind, v)) {
      doc.report(d.invalid ?? "analytics-invalid", c.line, `${k}=${v}`);
      continue;
    }
    if (k !== "order" || !values) continue;
    const typed = type !== undefined && (isNumber(type) || isTime(type));
    let last: Value | undefined;
    const sorted = values.every((x) => {
      const next = typed ? read(x) : x;
      if (next === NAN) return true;
      if (next === undefined) return false;
      const order = last === undefined ? 0 : compareValues(last, next as Value);
      last = next as Value;
      return v === "desc" ? order >= 0 : order <= 0;
    });
    if (!sorted) doc.report("order-mismatch", c.line, c.label);
  }
}

function aggregates(doc: Doc, t: Table, cols: Col[]): void {
  const lines = new Map<string, ExtLine>();
  for (const l of t.extLines) {
    if (!l.keyword.startsWith("agg-")) continue;
    const name = l.keyword.slice(4);
    if (!own(AGGREGATES, name)) {
      doc.report("agg-unknown", l.line, l.keyword);
      continue;
    }
    if (lines.has(name)) doc.report("agg-duplicate", l.line, l.keyword);
    lines.set(name, l);
  }
  const at = new Map(cols.filter((c) => c.values).map((c) => [c.c.position!, c]));
  for (const [name, l] of lines) {
    const cells = cellsOf(t, l);
    if (cells && t.width === undefined) continue;
    const claims = cells && claimsOf(name, cells, t.width!, at);
    if (!cells || !claims) {
      doc.report("analytics-invalid", l.line, l.keyword);
      continue;
    }
    t.aggregates.set(name, cells);
    if (!t.read) continue;
    for (const [p, claim] of claims) {
      const c = at.get(p);
      if (name === "avg" || (name === "sum" && ["float", "double"].includes(c?.type?.name ?? ""))) continue;
      const found = compute(t, name, p, c);
      if (claim === NAN || found === undefined || compareValues(claim as Value, found) !== 0) {
        doc.report("agg-mismatch", l.line, `${l.keyword}: not ${cells[p]}`);
        break;
      }
    }
  }
}

function cellsOf(t: Table, l: ExtLine): string[] | undefined {
  try {
    return splitLine(l.payload, t.delim, t.quote, 0);
  } catch (e) {
    if (e instanceof ReadError) return undefined;
    throw e;
  }
}

/** What an aggregate line claims, in the types of its results; undefined when one of them makes no sense. */
function claimsOf(name: string, cells: string[], width: number, at: Map<number, Col>): [number, Read][] | undefined {
  const d = AGGREGATES[name]!;
  const out: [number, Read][] = [];
  for (const [p, s] of cells.entries()) {
    if (s === "" && p < width) continue;
    const type = at.get(p)?.type;
    if (p >= width || !allowed(d.types, type)) return undefined;
    const result = d.result === "uint" ? named("long") : d.result === "number" ? named("double") : type;
    const v = result && read(result, s);
    if (v === undefined || (d.result === "uint" && (v as Decimal).sign < 0)) return undefined;
    out.push([p, v]);
  }
  return out;
}

/** undefined: there is nothing to compute from, or a value cannot be read. */
function compute(t: Table, name: string, p: number, c: Col | undefined): Value | undefined {
  const some = t.records.map((r) => r[p]!).filter((v) => v !== null);
  const number = (n: number) => decimal(String(n))!;
  if (name === "count-nonnull") return number(some.length);
  if (name === "count-null") return number(t.records.length - some.length);
  if (name === "count-distinct") return number(new Set(some).size);
  const all: Value[] = [];
  for (const s of some) {
    const v = c?.read(s);
    if (v === undefined) return undefined;
    if (v !== NAN) all.push(v as Value);
  }
  if (all.length === 0) return undefined;
  if (name === "sum") return sum(all as Decimal[]);
  const sign = name === "min" ? 1 : -1;
  return all.reduce((a, b) => (compareValues(b, a) * sign < 0 ? b : a));
}

const URL = EXT.links!.kinds["link-url"]!.pattern!;
const isUrl = (s: string): boolean => regex(URL).test(s);

/** Keys and URL of a `# link` line, and the number of repeated keys. */
export function linkLine(payload: string): [Attrs, string, number] {
  const { keys } = EXT.links!.lines!.link!;
  return leading(payload, (k) => own(keys, k) !== undefined, (k) => own(keys, k)?.list === true);
}

const quote = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const PLACE = /\{\{|\{([^{}]+)\}/gu;

function links(doc: Doc, t: Table): void {
  const urls = new Map<number, (string | null)[]>();
  for (const c of t.columns) {
    const template = c.get("link");
    if (template === undefined) continue;
    if (!fitsExt("links", "url-template", template)) {
      doc.report("link-invalid", c.line, template);
      continue;
    }
    if (!t.read || t.width === undefined) continue;
    const found = [...template.matchAll(PLACE)];
    const names = found.flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
    const places = new Map(names.map((n) => [n, n === "$" ? c.position : address(t, n)]));
    if ([...places.values()].includes(null)) {
      doc.report("link-invalid", c.line, template);
      continue;
    }
    if (c.position === undefined) continue;
    const only = found[0]?.[0] === template ? found[0][1] : undefined;
    const made = t.records.map((r) => {
      const value = (n: string) => r[places.get(n) ?? -1] ?? "";
      if (names.some((n) => value(n) === "")) return null;
      return only === undefined ? template.replace(PLACE, (_, n?: string) => (n === undefined ? "{" : quote(value(n)))) : value(only);
    });
    const bad = made.find((u) => u !== null && !isUrl(u));
    if (bad !== undefined) doc.report("link-unsafe", c.line, bad!);
    urls.set(c.position, made);
  }
  const cells = new Map<string, [number, number, string]>();
  for (const l of t.extLines) {
    if (l.keyword !== "link") continue;
    const [keys, url, again] = linkLine(l.payload);
    for (let i = 0; i < again; i++) doc.report("key-duplicate", l.line, l.payload);
    const [col, row] = [keys.get("col"), keys.get("row")];
    if (col === undefined || (row !== undefined) === keys.has("key") || url === "" || url.includes(" ")) {
      doc.report("link-invalid", l.line, l.payload);
      continue;
    }
    if (!isUrl(url)) doc.report("link-unsafe", l.line, l.payload);
    if (!t.read) continue;
    const i = row === undefined ? t.find(keys.all("key")) : index(row, t.records.length);
    const p = address(t, col) ?? undefined;
    if (i === undefined || p === undefined) {
      doc.report("link-unresolved", l.line, l.payload);
      continue;
    }
    if (cells.has(`${p} ${i}`)) doc.report("link-duplicate", l.line, l.payload);
    cells.set(`${p} ${i}`, [p, i, url]);
  }
  for (const [p, i, url] of cells.values()) {
    let all = urls.get(p);
    if (!all) urls.set(p, (all = t.records.map(() => null)));
    all[i] = url;
  }
  for (const [p, all] of urls) {
    t.links.set(t.columnAt(p)?.name ?? t.headerCells?.[p] ?? String(p), all.map((u) => (u !== null && isUrl(u) ? u : null)));
  }
}
