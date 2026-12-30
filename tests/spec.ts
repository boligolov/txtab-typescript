// The shared fixtures of the specification: ../texttables, or $TXTAB_SPEC.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SPEC = process.env.TXTAB_SPEC ?? fileURLToPath(new URL("../../texttables", import.meta.url));

export type Entry = any;

export const suite = (name: string, id: string): string => join(SPEC, "fixtures", name, id);
export const json = (path: string): Entry => JSON.parse(readFileSync(join(SPEC, path), "utf8"));
export const entries = (name: string): Entry[] => json(`fixtures/${name}/fixtures.json`).entries.filter((e: Entry) => !e.superseded_by);
