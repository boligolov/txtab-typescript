// fixtures/sql and fixtures/write: SQL from a description, new and changed files, byte for byte.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";

import { warnings } from "../src/ddl.ts";
import { Attrs, DdlError, dialects, directory, edit, load, parse, ReadError, script, sqlFor, statements, write, WriteError } from "../src/node.ts";
import { entries, type Entry, suite } from "./spec.ts";

const same = (got: Uint8Array, path: string) => {
  const want = readFileSync(path);
  assert.equal(new TextDecoder().decode(got), new TextDecoder().decode(want));
  assert.deepEqual(Buffer.from(got), want);
};

test("a version is written with hyphens", () => {
  const doc = parse(Buffer.from("# texttables=1\n# table name=t\na\n1\n"));
  for (const db of ["mysql-8.4", "postgres-", "Postgres"]) {
    assert.throws(() => script(doc, db), DdlError);
    assert.throws(() => sqlFor(doc, db), DdlError);
  }
});

test("there are eight dialects", () => assert.equal(dialects.length, 8));

for (const e of entries("sql")) {
  const path = suite("sql", e.id);
  for (const db of dialects) {
    test(`sql: ${e.id} ${db}`, () => {
      const doc = load(path);
      if (e.refused?.includes(db)) return assert.throws(() => script(doc, db, { schemas: e.schemas }), DdlError);
      const s = script(doc, db, { schemas: e.schemas });
      const lines = (all: string[]) => all.map((q) => `${q};\n`).join("");
      same(Buffer.from(`${lines(s.before)}-- data\n${lines(s.after)}`), path.replace(/\.txtab$/, `.${db}.sql`));
      assert.equal(s.notes.length > warnings(db).length, e.reported?.includes(db) ?? false, s.notes.join("\n"));
    });
  }
  for (const [db, want] of Object.entries<string[]>(e.before ?? {})) test(`${db}: ${e.id}`, () => assert.deepEqual(script(load(path), db).before, want));
  if (!e.extract && !e.extract_error) continue;
  test(`extract: ${e.id}`, () => {
    const doc = load(path);
    for (const [db, want] of Object.entries<Entry>(e.extract ?? {})) {
      for (const k of ["sql-pre-data", "sql-post-data", "sql-dql"] as const) assert.deepEqual(sqlFor(doc, db, k), want[k] ?? []);
    }
    for (const db of e.extract_error ?? []) assert.throws(() => sqlFor(doc, db), DdlError);
  });
}

function changed(e: Entry, path: string): Uint8Array {
  const f = edit(path);
  const at = (c: string) => (/^\d+$/.test(c) ? Number(c) : c);
  for (const x of e.edits) {
    const t = f.tables[x.table]!;
    if (x.order) t.rows = x.order.map((i: number) => t.rows[i]);
    else if ("remove" in x) t.rows.splice(x.remove, 1);
    else if (x.add) t.add(new Map(Object.entries<string | null>(x.add).map(([c, v]) => [at(c), v])), x.at ?? undefined);
    else if (x.set) for (const [c, v] of Object.entries<string | null>(x.set)) t.rows[x.row]!.set(at(c), v);
    else if (x.column) t.setColumn(x.column, x.keys);
    else t.set(x.keys);
  }
  return f.bytes();
}

for (const e of entries("write")) {
  test(`write: ${e.id}`, () => {
    const path = suite("write", e.id);
    const isNew = e.id.startsWith("new/");
    const make = () => (isNew ? write(e.tables, e.lines) : changed(e, path));
    if (e.error) return assert.throws(make, (x) => x instanceof WriteError || x instanceof ReadError);
    const got = make();
    same(got, isNew ? path : path.replace(/\.txtab$/, ".expected.txtab"));
    const again = parse(got, { files: directory(dirname(path)) });
    assert.ok(again.ok);
    if (!isNew) return;
    assert.ok(again.verified && again.warnings.length === 0);
    assert.deepEqual(again.tables.map((t) => t.records), e.tables.map((t: Entry) => t.rows)); // it reads back as it was given
  });
}

test("keys come as an object, as pairs or as attributes", () => {
  const rows = [["1"]];
  const as = (keys: ConstructorParameters<typeof Attrs>[0]) => new TextDecoder().decode(write([{ name: "t", columns: [keys!], rows }]));
  const want = "# texttables=1\n# table name=t rows=1\n# column name=id type=long required=1\nid\n1\n";
  assert.equal(as({ name: "id", type: "long", required: true, unique: false, unit: null }), want);
  assert.equal(as([["name", "id"], ["type", "long"], ["required", 1]]), want);
  assert.equal(as(new Attrs({ name: "id", type: "long", required: "1" })), want);
});

test("data goes to the schemas, under the names of the database", () => {
  const doc = parse('# texttables=1\n# table name=a schema=s sql-name="order items"\n# column name=id sql-name="Item No" type=int identity=1\nid\n5\n');
  const rows = (schemas: boolean) => [...statements(doc, script(doc, "mssql", { schemas }))].filter((q) => /^(insert|set)/.test(q));
  const into = (table: string) => [`set identity_insert ${table} on`, `insert into ${table} ([Item No]) values\n(5)`, `set identity_insert ${table} off`];
  assert.deepEqual(rows(false), into("[order items]"));
  assert.deepEqual(rows(true), into("[s].[order items]"));
});
