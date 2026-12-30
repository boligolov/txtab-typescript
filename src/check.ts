// What only a validator reports about the core: keys, required values, types.

import type { Column, Doc, Record, Table } from "./model.ts";
import { elements } from "./types.ts";
import { unescape } from "./parse.ts";

/** The values of a record at some positions as one text; undefined when there is a null. No value has U+0000 in it. */
export function keyOf(r: Record, at: readonly number[]): string | undefined {
  let out = "";
  for (const p of at) {
    const v = r[p];
    if (v === null || v === undefined) return undefined;
    out += `${v}\0`;
  }
  return out;
}

export function primaryKeys(doc: Doc): void {
  for (const t of doc.tables) {
    const at = t.positions(t.primaryKey);
    if (!t.read || !at || at.length === 0) continue;
    const seen = new Set<string>();
    for (const r of t.records) {
      const key = keyOf(r, at);
      if (key !== undefined && !seen.has(key)) {
        seen.add(key);
        continue;
      }
      doc.report("primary-key-violation", t.line, `${t.label}, ${key === undefined ? "a null" : `${at.map((p) => r[p]).join(",")} is there twice`}`);
      break;
    }
  }
}

export function values(doc: Doc): void {
  for (const t of doc.tables) {
    for (const c of t.columns) column(doc, t, c);
    if (!t.read) continue;
    for (const names of t.unique) {
      const at = t.positions(names);
      if (!at) continue;
      const seen = new Set<string>();
      const again = t.records.some((r) => {
        const key = keyOf(r, at);
        return key !== undefined && (seen.has(key) || !seen.add(key));
      });
      if (again) doc.report("constraint-violation", t.setLines.get(names.join(",")) ?? t.line, `unique ${names.join(",")}`);
    }
  }
}

function column(doc: Doc, t: Table, c: Column): void {
  const a = c.attrs;
  const p = t.read ? c.position : undefined;
  const all = p === undefined ? [] : t.records.map((r) => r[p]!);
  const some = all.filter((v) => v !== null);
  if (a.flag("required") && some.length < all.length) doc.report("constraint-violation", c.line, `required, ${c.label}`);
  if (a.flag("unique") && new Set(some).size < some.length) doc.report("constraint-violation", c.line, `unique, ${c.label}`);
  const type = c.type;
  const list = a.get("enum");
  if (list !== undefined) {
    const known = new Set(list.split("|"));
    const parts = type?.array ? some.flatMap((v) => (elements(v) ?? []).filter((x) => x !== "null").map(text)) : some;
    const other = parts.find((v) => !known.has(v));
    if (other !== undefined) doc.report("constraint-violation", c.line, `enum, ${c.label} has ${JSON.stringify(other)}`);
  }
  if (type) {
    const d = a.get("default");
    const wrong = some.find((v) => !type.fits(a, v)) ?? (d === undefined ? [] : [a.get("escape") === "backslash" ? unescape(d) : d]).find((v) => !type.fits(a, v));
    if (wrong !== undefined) doc.report("type-mismatch", c.line, `${c.label} ${type} has ${JSON.stringify(wrong)}`);
  }
}

/** An element of an array as text: a string without its quotes, anything else as it is written. */
const text = (raw: string): string => (raw.startsWith('"') ? (JSON.parse(raw) as string) : raw);
