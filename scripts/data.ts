// Makes modules in src/data from the vocabularies in data/: every runtime and bundler can read these.
// scripts/fetch-spec downloads the vocabularies and runs this.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync(new URL("../src/data", import.meta.url), { recursive: true });
for (const name of ["core", "extensions", "ddl"]) {
  const json = JSON.stringify(JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8")), null, 2);
  const text = `// Made by scripts/data.ts from ${name}.json of the specification. Do not edit.\nconst data: unknown = ${json};\nexport default data;\n`;
  writeFileSync(new URL(`../src/data/${name}.ts`, import.meta.url), text);
}
