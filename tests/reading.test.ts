// fixtures/core and fixtures/extensions: what is read, and what is reported.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";

import core from "../src/data/core.ts";
import ddl from "../src/data/ddl.ts";
import extensions from "../src/data/extensions.ts";
import { CODES, directory, type Doc, type ExtensionName, EXTENSIONS, parse, parseArchive, type Table } from "../src/node.ts";
import { entries, type Entry, json, suite } from "./spec.ts";

function read(name: string, e: Entry, extensions: readonly ExtensionName[]): Doc {
  const path = suite(name, e.id);
  const data = readFileSync(path);
  return path.endsWith(".zip") ? parseArchive(data, { extensions }) : parse(data, { files: directory(dirname(path)), extensions });
}

/** Maps as objects; what is not there is null. */
const plain = (x: unknown): unknown =>
  x instanceof Map ? Object.fromEntries([...x].map(([k, v]) => [k, plain(v)])) : Array.isArray(x) ? x.map(plain) : (x ?? null);
const pick = (x: Map<string, unknown>, want: Entry): unknown =>
  Object.keys(want).length === 0 ? plain(x) : Object.fromEntries(Object.keys(want).map((k) => [k, x.get(k) ?? null]));
const codes = (doc: Doc, only: (d: Doc["diagnostics"][number]) => boolean): string[] => doc.diagnostics.filter(only).map((d) => d.code).sort();
/** One value as a text, several as a list. */
const attr = (all: readonly string[], want: unknown): unknown => (Array.isArray(want) ? [...all] : (all.at(-1) ?? null));

function check(e: Entry, doc: Doc): void {
  const x = e.expect;
  if (x.recognized === false) return assert.equal(doc.recognized, false);
  if (x.parse === "fail") return assert.equal(doc.error?.code, x.error_kind);
  assert.ok(doc.ok, String(doc.error));
  if (x.warnings) assert.deepEqual(codes(doc, (d) => d.severity === "WARN"), [...x.warnings].sort());
  assert.deepEqual(codes(doc, (d) => d.validatorOnly), [...(x.verify_errors ?? [])].sort());
  assert.equal(doc.verified ? "ok" : "fail", x.verify ?? "ok");
  if (x.version !== undefined) assert.equal(doc.version, x.version);
  for (const [k, v] of Object.entries(x.first_line ?? {})) {
    assert.deepEqual(k === "tables" ? Number(doc.firstLine.get(k)) : attr(doc.firstLine.all(k), v), k === "tables" ? Number(v) : v, k);
  }
  if (x.meta) assert.deepEqual(pick(doc.meta, x.meta), x.meta);
  if (x.notes) {
    assert.equal(doc.notes.length, x.notes.length);
    for (const [i, want] of x.notes.entries()) {
      const n = doc.notes[i]!;
      const got = Object.fromEntries(Object.keys(want).map((k) => [k, k in n ? (n[k as "row"] ?? null) : attr(n.keys.all(k), want[k])]));
      assert.deepEqual(got, want);
    }
  }
  if (x.sql) assert.deepEqual(doc.sql.map(({ line: _, ...s }) => ({ ...s, table: s.table ?? null })), x.sql);
  if (x.table_count !== undefined) assert.equal(doc.tables.length, x.table_count);
  for (const [i, want] of (x.tables ?? []).entries()) checkTable(doc.tables[i]!, want);
}

function checkTable(t: Table, want: Entry): void {
  const sorted = (all: unknown[]) => all.map((x) => JSON.stringify(x)).sort();
  const checks: Record<string, (w: Entry) => void> = {
    name: (w) => assert.equal(t.name ?? null, w),
    rows: (w) => assert.equal(t.rows ?? null, w),
    header: (w) => assert.equal(t.header, w === true || w === 1),
    header_cells: (w) => assert.deepEqual(plain(t.headerCells), w),
    primary_key: (w) => assert.deepEqual(t.primaryKey, w ?? []),
    unique: (w) => assert.deepEqual(t.unique, w),
    index: (w) => assert.deepEqual(t.index, w),
    labels: (w) => assert.deepEqual(plain(t.labels), w),
    links: (w) => assert.deepEqual(plain(t.links), w),
    rows_read: (w) => assert.equal(t.read ? t.records.length : null, w),
    records: (w) => Object.entries(w).forEach(([i, r]) => assert.deepEqual(t.records[Number(i)], r)),
    bindings: (w) => Object.entries(w).forEach(([c, p]) => assert.equal((t.column(c) ?? t.columns.find((x) => x.get("index") === c))?.position ?? null, p, c)),
    attrs: (w) =>
      Object.entries(w).forEach(([c, attrs]) =>
        Object.entries(attrs as Entry).forEach(([k, v]) => assert.deepEqual(attr(t.column(c)?.attrs.all(k) ?? [], v), v, `${c} ${k}`)),
      ),
    meta: (w) => assert.deepEqual(pick(t.meta, w), w),
    foreign_keys: (w) =>
      assert.deepEqual(
        sorted(t.foreignKeys.map((f) => ({ columns: f.columns, table: f.table, target: f.target, on_delete: f.onDelete, on_update: f.onUpdate }))),
        sorted(w.map((f: Entry) => ({ columns: f.columns, table: f.table, target: f.target, on_delete: f.on_delete, on_update: f.on_update }))),
      ),
    parsed: (w) => Object.entries(w).forEach(([c, v]) => assert.deepEqual(t.column(c)?.parsed, v, c)),
  };
  for (const [k, w] of Object.entries(want)) (checks[k] ?? assert.fail(`the runner does not check ${k}`))(w);
}

for (const e of entries("core")) {
  test(`core: ${e.id}`, () => check(e, read("core", e, [])));
  test(`core with all extensions: ${e.id}`, () => check(e, read("core", e, EXTENSIONS)));
}

const UNKNOWN = ["column-unknown-attribute", "key-unknown", "keyword-unknown", "reference-not-found"];

for (const e of entries("extensions")) {
  test(`extensions: ${e.id}`, () => {
    const doc = read("extensions", e, e.extensions);
    check(e, doc);
    if (e.id.endsWith(".zip")) return;
    // an extension rejects nothing, and changes no record
    const plainDoc = read("extensions", e, []);
    assert.ok(plainDoc.ok);
    for (const d of plainDoc.warnings) assert.ok(UNKNOWN.includes(d.code) || doc.warnings.some((w) => w.code === d.code), d.code);
    plainDoc.tables.forEach((t, i) => doc.tables[i]!.byName || assert.deepEqual(t.records, doc.tables[i]!.records));
  });
}

test("the codes are those of the specification", () => {
  const kinds = ["core", "extensions"].flatMap((s) => json(`fixtures/${s}/fixtures.json`).error_kinds);
  assert.deepEqual([...CODES].sort(), kinds.sort());
});

test("the vocabularies are those of the specification: scripts/fetch-spec", () => {
  assert.deepEqual(core, json("spec/core.json"));
  assert.deepEqual(extensions, json("spec/extensions.json"));
  assert.deepEqual(ddl, json("spec/ddl.json"));
});
