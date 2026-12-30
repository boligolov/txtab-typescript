// Copies the vocabularies of the specification to src/data, as modules: every runtime and bundler can read these.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const spec = process.env.TXTAB_SPEC ?? fileURLToPath(new URL("../../texttables", import.meta.url));
for (const name of ["core", "extensions", "ddl"]) {
  const json = JSON.stringify(JSON.parse(readFileSync(join(spec, "spec", `${name}.json`), "utf8")), null, 2);
  const text = `// Made by scripts/data.ts from spec/${name}.json of the specification. Do not edit.\nconst data: unknown = ${json};\nexport default data;\n`;
  writeFileSync(new URL(`../src/data/${name}.ts`, import.meta.url), text);
}
