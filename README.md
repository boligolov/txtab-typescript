# txtab for TypeScript and JavaScript

[Text Tables](https://texttables.dev) (`.txtab`) is CSV that describes itself: names, types, units, keys and notes stand
in `# ` lines above the data. This library reads, checks, writes and changes such files, and makes SQL from them. It works
in Node.js 22.18 or later and in the browser.

It never connects to a database and never runs SQL: it gives you the statements.

Not published yet. Until then: `scripts/fetch-spec.sh` ([more](#development)), `npm run build`, then `npm install ../txtab-typescript`.

## Read

```ts
import { load } from "txtab/node";

const doc = load("orders.txtab"); // or orders.txtab.zip
if (!doc.ok) throw new Error(String(doc.error));

const orders = doc.table("orders")!;
orders.records;                      // [["1", "500.00"], ["2", null]]
orders.values("amount");             // ["500.00", null]
orders.column("amount")!.get("unit"); // "USD"

doc.verified;    // does everything in the file agree with its description?
doc.diagnostics; // what is wrong, with codes of the specification and line numbers
```

Values are texts as they are written, so that no digit of a `decimal` is lost; null is `null`. A bad file throws nothing:
look at `doc.recognized`, `doc.ok` and `doc.diagnostics`.

## In the browser

`txtab` works on bytes and has no Node.js in it. Files that the document refers to are given to it:

```ts
import { parse } from "txtab";

async function get(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

const data = await get("orders.txtab");
let doc = parse(data);
const files: Record<string, Uint8Array> = {};
for (const path of doc.references()) files[path] = await get(path);
doc = parse(data, { files });
```

`parseArchive` reads a `.txtab.zip`; everything is inside.

## Write

```ts
import { writeFile } from "txtab/node"; // in the browser: write and archive, which give bytes

writeFile("people.txtab", [{
  name: "people",
  keys: { "primary-key": "id" },
  columns: [{ name: "id", type: "long" }, { name: "name", type: "string", description: "Full name" }],
  rows: [["1", "Ann"], ["2", null]],
}]);
```

`rows` can be a function that gives an iterator, for data that does not fit in memory. A value that does not fit its type
is refused with a `WriteError`; quotes, escapes and null markers are chosen by the data.

## Change

```ts
import { writeFileSync } from "node:fs";
import { edit } from "txtab/node"; // in the browser: new Editor(bytes)

const file = edit("orders.txtab");
const orders = file.table("orders");
orders.rows[0]!.set("amount", "7.50");
orders.add({ id: "3" });
orders.setColumn("amount", { unit: "EUR" });
writeFileSync("orders.txtab", file.bytes());
```

Comments, notes, unknown lines and the way values are written stay. Notes follow their records; `rows=`, aggregates and
other claims about the data are corrected or dropped.

## SQL

```ts
import { script, sqlFor, statements } from "txtab";

const s = script(doc, "postgres"); // CREATE TABLE, keys, indexes, comments
s.notes;                           // what the database cannot do: nothing is dropped silently
for (const sql of statements(doc, s)) console.log(`${sql};`); // with the data

sqlFor(doc, "postgres"); // the SQL that is written in the file itself
```

Dialects: `postgres`, `mysql`, `mariadb`, `mssql`, `oracle`, `clickhouse`, `duckdb`, `sqlite`.

## Also

- `describe(csv, "orders.csv")` makes a description for a CSV file: names, types, null markers.
- `markdown(doc, "Orders")` makes a page of documentation.
- `peek(bytes)` gives the description without the data.
- `openArchive(bytes)` gives the files in a `.txtab.zip`, to look at them or to change its `.txtab` with an `Editor`.

Archives are read with the compression methods Store and Deflate. Everything is read into memory.

## Development

The code is driven by the vocabularies of the specification: [core.json](https://texttables.dev/spec/core.json), [extensions.json](https://texttables.dev/spec/extensions.json) and [ddl.json](https://texttables.dev/spec/ddl.json). There is no copy of them in this repository. Download them after cloning, and again when the specification changes:

```sh
scripts/fetch-spec.sh
powershell -ExecutionPolicy Bypass -File scripts/fetch-spec.ps1   # Windows
```

The scripts put them in `data/` and make the modules of `src/data` from them. A built package has them inside.

The fixtures are those of the specification, in `../texttables` or `$TXTAB_SPEC`.

```sh
npm install
npm test        # runs the sources, nothing has to be built
npm run check   # types
npm run data    # makes src/data from data/ again; fetch-spec does it too
npm run build   # dist
```
