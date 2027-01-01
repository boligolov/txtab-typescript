# Text Tables for TypeScript and JavaScript

**[txtab.dev](https://txtab.dev)** · [Guide](https://txtab.dev/guide/) · [Playground](https://txtab.dev/playground/) · [Specification](https://txtab.dev/spec/)

A CSV tells you the rows. It doesn't tell you whether `amount` is in dollars, why one value is empty, or which query made the file.

[Text Tables](https://txtab.dev) (`.txtab`) is a CSV with a few `#` lines that do. This library reads, checks, writes and changes such files, and makes database tables from them. It works in the browser and in Node.js 22.18 or later.

Here is a whole file, `orders.txtab`. The examples below use it:

```
# texttables=1
# meta-source shop database
# table name=orders primary-key=id
# column name=id type=long
# column name=placed type=date
# column name=amount type=decimal(12,2) unit=USD
# column name=customer type=string
# note col=amount Empty until the invoice is issued
id;placed;amount;customer
1;2026-10-30;500.00;Smith, Ann
2;2026-10-31;550.50;Lee, Bo
# note Paid twice, refund pending
3;2026-11-01;;Doe, Jo
```

## Install

```sh
npm install txtab@beta
```

## Read a file

```ts
import { load } from "txtab/node";

const doc = load("orders.txtab"); // .txtab.zip works too
const orders = doc.table("orders")!;

console.log(orders.records[0]);                    // [ '1', '2026-10-30', '500.00', 'Smith, Ann' ]
console.log(orders.values("amount"));              // [ '500.00', '550.50', null ]
console.log(orders.column("amount")!.get("unit")); // USD
```

Values are strings, exactly as written, so a decimal doesn't lose digits. An empty amount is `null`. The `type` of a column tells you what to convert it to.

## Read a file in the browser

Import from `txtab`, which has no Node.js in it and works on bytes:

```ts
import { parse } from "txtab";

const response = await fetch("/orders.txtab");
const doc = parse(new Uint8Array(await response.arrayBuffer()));
```

For a `.txtab.zip`, use `parseArchive`.

<details>
<summary>When the file refers to other files</summary>

A `.txtab` can describe a CSV that lies next to it. Fetch what it refers to and parse again:

```ts
import { parse } from "txtab";

async function get(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

const data = await get("orders.txtab");
const files: Record<string, Uint8Array> = {};
for (const path of parse(data).references()) files[path] = await get(path);
const doc = parse(data, { files });
```

In Node.js, `load` does this for you.

</details>

## Check a file

Does the data agree with what the file says about itself?

```ts
console.log(doc.verified); // true
```

If somebody types the letter O instead of a zero, you learn which column it breaks and how:

```ts
import { readFileSync } from "node:fs";
import { parse } from "txtab";

const text = readFileSync("orders.txtab", "utf8").replace("550.50", "55O.50");
const broken = parse(new TextEncoder().encode(text));

console.log(broken.verified);                                            // false
for (const d of broken.diagnostics) console.log(d.line, d.code, d.detail); // 6 type-mismatch amount decimal(12,2) has "55O.50"
```

The line is that of the description which the data breaks, here the one of `amount`.

A bad file doesn't throw. `doc.ok` says whether it could be read at all, and `doc.error` says why not.

## Describe a CSV you already have

```ts
import { describe } from "txtab";

const csv = new TextEncoder().encode("id,price\n1,9.99\n2,12.50\n");
console.log(describe(csv, "export.csv"));
```

This guesses the types and gives you the text of a small `.txtab` to save next to the CSV. The CSV itself doesn't change. Look through the guesses, then add the units and notes that only you know.

## Write a file

```ts
import { writeFile } from "txtab/node";

writeFile("people.txtab", [{
  name: "people",
  keys: { "primary-key": "id" },
  columns: [
    { name: "id", type: "long" },
    { name: "height", type: "decimal(5,1)", unit: "cm" },
  ],
  rows: [["1", "172.5"], ["2", null]],
}]);
```

Quotes, escapes and the mark for an empty value are chosen for you. A value that doesn't fit its type is refused with a `WriteError`. If the rows don't fit in memory, pass a function that returns an iterator.

In the browser, `write` and `archive` give you bytes.

## Change a file

```ts
import { writeFileSync } from "node:fs";
import { edit } from "txtab/node";

const file = edit("orders.txtab");
const table = file.table("orders");

table.rows[2]!.set("amount", "75.00");
table.add({ id: "4", placed: "2026-11-02", customer: "Roe, Sam" });
table.setColumn("amount", { description: "With VAT" });

writeFileSync("orders.txtab", file.bytes());
```

Comments, notes and the way other values are written stay as they were. A note moves together with its record. In the browser, use `new Editor(bytes)`.

## Make a database table

```ts
import { script, statements } from "txtab";

const s = script(doc, "postgres");
console.log(s.before[0]); // the CREATE TABLE statement
console.log(s.notes);     // what this database can't do

for (const sql of statements(doc, s)) {
  // the same with INSERTs for the data, in the order to run
}
```

You can use `postgres`, `mysql`, `mariadb`, `mssql`, `oracle`, `clickhouse`, `duckdb` and `sqlite`. The library only gives you the statements and never runs them. To put each table in the schema that the file names, pass `{ schemas: true }`.

A file can also carry its own SQL. `sqlFor(doc, "postgres")` gives it to you. Read it before you run it: a file may come from anyone.

## Also useful

| | |
| --- | --- |
| `markdown(doc, "Orders")` | a page of documentation in Markdown |
| `peek(bytes)` | the description without the data |
| `openArchive(bytes)` | the files inside a `.txtab.zip` |

Everything is read into memory. Archives can use the compression methods Store and Deflate.

## Learn more

- [The guide](https://txtab.dev/guide/) explains the format. The [playground](https://txtab.dev/playground/) runs on this library.
- [The `txtab` command](https://github.com/boligolov/txtab-rust/blob/master/cli/README.md) works with files and databases from the terminal.
- Something is unclear or broken? [Open an issue](https://github.com/boligolov/txtab-typescript/issues).
- Want to change the library? See [CONTRIBUTING.md](https://github.com/boligolov/txtab-typescript/blob/master/CONTRIBUTING.md).

The format and the library are in beta: details may still change before 1.0. License: MIT.
