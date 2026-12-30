// What the shared fixtures do not say: the interface of the library.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHash } from "node:crypto";

import { sha256 } from "../src/sha256.ts";
import {
  archive, DdlError, describe, edit, Editor, identifier, load, markdown, matches, type NewTable, openArchive, parse, parseArchive, peek, ReadError, script, statements, Type, write, WriteError, writeFile,
} from "../src/node.ts";

const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const directory = mkdtempSync(join(tmpdir(), "txtab-test-"));
after(() => rmSync(directory, { recursive: true }));

const ORDERS = `# texttables=1
# -- orders of the shop
# table name=orders primary-key=id rows=2
# column name=id type=long
# column name=amount type=decimal(12,2) null=-
# agg-sum 3;12.50
# note key=2 Paid twice
id;amount
1;12.50
# -- about the first
2;-
`;

test("a file is read", () => {
  const doc = parse(ORDERS);
  assert.ok(doc.verified, doc.diagnostics.join("\n"));
  const t = doc.table("orders")!;
  assert.deepEqual(t.records, [["1", "12.50"], ["2", null]]);
  assert.deepEqual(t.values("amount"), ["12.50", null]);
  assert.equal(t.values("nothing"), undefined);
  assert.equal(t.column("amount")!.type!.params.get("scale"), 2);
  assert.deepEqual(doc.notes.map((n) => [n.row, n.text]), [[1, "Paid twice"]]);
  assert.deepEqual(JSON.parse(JSON.stringify(t.column("amount")!.attrs)), { name: "amount", type: "decimal(12,2)", null: "-" });
});

test("a bad file is told about, and nothing is thrown", () => {
  assert.equal(parse("id;amount\n").recognized, false);
  const doc = parse("# texttables=1\na;b\n1\n");
  assert.equal(doc.ok, false);
  assert.equal(String(doc.error), "line 3: record-arity-mismatch: another number of fields than in the first record: 1 instead of 2");
  assert.equal(parseArchive(new Uint8Array(10)).error!.code, "archive-unreadable");
});

test("in a browser: parse, fetch the references, parse again", () => {
  const main = "# texttables=1\n# sql-post-data postgres reference=after.sql\n# table name=t reference=data/t.csv delim=comma rows=1\n# table name=u reference=data/t.csv delim=comma\n";
  const first = parse(main);
  assert.deepEqual(first.references().sort(), ["after.sql", "data/t.csv"]);
  assert.deepEqual(first.warnings.map((d) => d.code), ["reference-not-found", "reference-not-found"]);
  const files = { "data/t.csv": "a,b\n1,2\n", "after.sql": "analyze;" };
  for (const f of [files, new Map(Object.entries(files))]) {
    const doc = parse(main, { files: f });
    assert.deepEqual(doc.table("t")!.records, [["1", "2"]]);
    assert.deepEqual(script(doc, "postgres").after, ["analyze"]);
  }
});

test("a file is changed and the rest stays", () => {
  const f = new Editor(ORDERS);
  assert.equal(text(f.bytes()), ORDERS);
  const t = f.table("orders");
  t.rows.reverse();
  t.rows[1]!.set("amount", "7.50");
  t.add({ id: "3" });
  t.setColumn("amount", { unit: "USD", null: ["-", "NA"] }).set({ description: "Orders" });
  const want = ORDERS.replace("rows=2", "rows=3 description=Orders").replace("null=-", "null=- null=NA unit=USD").replace("# agg-sum 3;12.50\n", "").replace(/1;12.50\n(.*\n)2;-\n/, "2;-\n1;7.50\n$13;\n");
  assert.equal(text(f.bytes()), want);
  assert.throws(() => t.rows[0]!.set("other", "1"), WriteError);
  assert.throws(() => t.rows[0]!.set("id", 5 as unknown as string), WriteError);
  assert.throws(() => f.table("other"), WriteError);
  assert.throws(() => new Editor("a;b\n"), ReadError);
});

test("a row of another table is a new record", () => {
  const f = new Editor("# texttables=1\n# table name=a\nx\n1\n2\n# table name=b null=NA\nx\n1\n3\n");
  f.table("b").rows.push(f.table("a").rows.pop()!);
  assert.equal(text(f.bytes()), "# texttables=1\n# table name=a\nx\n1\n# table name=b null=NA\nx\n1\n3\n2\n");
});

const people: NewTable = {
  name: "people",
  keys: { "primary-key": "id" },
  columns: [{ name: "id", type: "long" }, { name: "name", type: "string" }],
  rows: [["1", "Ж;😀"], ["2", null], ["3", ""]],
};

test("what cannot be written is refused", () => {
  const bad = (t: Partial<NewTable>, lines?: string[]) => assert.throws(() => write([{ ...people, ...t }], lines), WriteError);
  bad({ rows: [["x", "a"]] });
  bad({ rows: [["1"]] });
  bad({ rows: [[1 as unknown as string, "a"]] });
  bad({ rows: [["1", undefined as unknown as string]] });
  bad({ rows: [["1", "\ud800"]] });
  bad({ rows: [["1", "\0"]] });
  bad({ keys: { rows: "3" } });
  bad({ columns: [{ type: "long" }] });
  bad({}, ["meta-a b\nc"]);
  // a generator that gives its records once
  bad({ rows: (function* () { yield ["1", "a"]; })() });
});

test("files on a disk", () => {
  for (const name of ["people.txtab", "people.txtab.zip"]) {
    const path = join(directory, name);
    writeFile(path, [people], ["meta-source crm"]);
    const doc = load(path);
    assert.ok(doc.verified && doc.warnings.length === 0, doc.diagnostics.join("\n"));
    assert.deepEqual(doc.table("people")!.records, people.rows);
    assert.equal(doc.meta.get("source"), "crm");
    assert.match(peek(readFileSync(path))!, /^# texttables=1\n# meta-source crm\n# table name=people rows=3 primary-key=id\n/);
    // a failure leaves the file as it was, and nothing next to it
    const before = readFileSync(path);
    assert.throws(() => writeFile(path, [{ ...people, rows: [["x", null]] }]), WriteError);
    assert.deepEqual(readFileSync(path), before);
  }
  assert.throws(() => writeFile(join(directory, "a.csv"), [people]), WriteError);
  assert.deepEqual(readdirSync(directory).sort(), ["people.txtab", "people.txtab.zip"]);
  assert.throws(() => load(join(directory, "absent.txtab")), { code: "ENOENT" });

  mkdirSync(join(directory, "data"));
  writeFileSync(join(directory, "data", "a.csv"), "x\n1\n");
  writeFileSync(join(directory, "a.txtab"), "# texttables=1\n# table name=a reference=data/a.csv delim=comma\n");
  assert.deepEqual(load(join(directory, "a.txtab")).table("a")!.records, [["1"]]);
  assert.throws(() => edit(join(directory, "a.txtab")).table().add(), WriteError);
});

test("an archive is the same each time", () => {
  const main = write([people]);
  assert.deepEqual(archive("people.txtab", main), archive("people.txtab", main));
  assert.ok(parseArchive(archive("people.txtab", main)).verified);
  assert.throws(() => archive("a/people.txtab", main), WriteError);
});

test("an archive is opened, and the file in it changed", () => {
  const { name, main, files, comment } = openArchive(archive("people.txtab", write([people])));
  assert.equal(name, "people.txtab");
  assert.deepEqual(files.list(""), ["people.txtab"]);
  assert.match(text(comment), /^# texttables=1\n# table name=people /);
  const file = new Editor(main, { files });
  file.table().rows.pop();
  assert.equal(parseArchive(archive(name, file.bytes())).table("people")!.records.length, 2);
  assert.throws(() => openArchive(new Uint8Array(30)), ReadError);
});

test("a CSV is described", () => {
  const csv = "id,Order date,ok\n1,2026-01-02,true\n2,NA,false\n";
  const main = describe(csv, "my orders.csv");
  assert.equal(main, `# texttables=1\n# table name=my_orders reference="my orders.csv" delim=comma rows=2\n# column name=id type=int\n# column name=Order_date title="Order date" type=date null=NA\n# column name=ok type=boolean\n`);
  assert.ok(parse(main, { files: { "my orders.csv": csv } }).verified);
  const latin = Uint8Array.from([0xe9, 0x0a, 0x31, 0x0a]);
  assert.throws(() => describe(latin, "a.csv"), WriteError);
  assert.match(describe(latin, "a.csv", { encoding: "windows-1252" }), /encoding=windows-1252 rows=1\n# column name=e title=é type=int/);
  const used = new Set<string>();
  assert.deepEqual(["Größe", "Größe", "1st", "№"].map((n) => identifier(n, used)), ["Groe", "Groe_2", "column_1st", "No"]);
});

test("SQL and documentation", () => {
  const doc = parse(ORDERS);
  assert.deepEqual([...statements(doc, script(doc, "sqlite"))].at(-1), `insert into "orders" ("id", "amount") values\n(1, 12.50),\n(2, NULL)`);
  assert.throws(() => script(doc, "access"), DdlError);
  assert.ok(matches("postgres", "postgres-17") && !matches("postgres-16", "postgres-17") && !matches("mysql", "postgres"));
  assert.ok(matches("postgres-17", "postgres-17-1") && matches("postgres-17-1", "postgres-17") && !matches("postgres-1", "postgres-17"));
  assert.match(markdown(doc, "Orders"), /^# Orders\n\n## orders\n\n2 records\.\n/);
});

test("types", () => {
  assert.equal(String(Type.parse("decimal(12,2)[]")), "decimal(12,2)[]");
  assert.equal(Type.parse("constructor"), undefined);
  assert.equal(Type.parse("decimal(2,3)"), undefined);
});

test("names of an object are no keys", () => {
  const doc = parse("# texttables=1\n# constructor x\n# table name=toString __proto__=1\n# column name=constructor type=toString\nconstructor;__proto__\n1;2\n");
  assert.deepEqual(doc.diagnostics.map((d) => d.code), ["keyword-unknown", "key-unknown", "type-unknown"]);
  assert.equal(doc.table("constructor"), undefined);
});

test("SHA-256", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
    const data = new Uint8Array(n).fill(n);
    assert.equal(sha256(data), createHash("sha256").update(data).digest("hex"));
  }
});

test("the data of a table without a name is not lost silently", () => {
  const doc = parse("# texttables=1\n# table rows=1\n# sql-pre-data sqlite CREATE TABLE x (id int)\nid\n1\n");
  assert.throws(() => statements(doc, script(doc, "sqlite")).next(), DdlError);
});
