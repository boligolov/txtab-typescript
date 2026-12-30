/**
 * All of `txtab`, and files on a disk.
 *
 * @module
 */

import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { Editor } from "./edit.ts";
import { WriteError } from "./errors.ts";
import type { Files } from "./files.ts";
import type { Doc } from "./model.ts";
import { parse, parseArchive, type ReadOptions } from "./reader.ts";
import { archive, chunks, type NewTable } from "./write.ts";

export * from "./index.ts";

/** The files of a directory. */
export function directory(path: string): Files {
  const at = (p: string) => join(path, ...p.split("/"));
  // column files are at most one directory deep
  const walk = (p: string, deep: boolean): string[] =>
    readdirSync(p, { withFileTypes: true }).flatMap((e) => {
      if (statSync(join(p, e.name), { throwIfNoEntry: false })?.isDirectory() !== true) return [e.name];
      return deep ? walk(join(p, e.name), false).map((n) => `${e.name}/${n}`) : [];
    });
  const orNone = <T>(f: () => T): T | undefined => {
    try {
      return f();
    } catch {
      return undefined;
    }
  };
  return {
    read: (p) => orNone(() => readFileSync(at(p))),
    list: (p) => orNone(() => walk(at(p), true)) ?? [],
  };
}

const isZip = (path: string): boolean => path.toLowerCase().endsWith(".zip");

/** Reads a `.txtab` or a `.txtab.zip`, with the files it refers to. It throws only what `node:fs` throws. */
export function load(path: string, options: Pick<ReadOptions, "extensions"> = {}): Doc {
  const data = readFileSync(path);
  return isZip(path) ? parseArchive(data, options) : parse(data, { ...options, files: directory(dirname(path)) });
}

/** Opens a `.txtab` to change it. Write the result yourself: `writeFileSync(path, file.bytes())`. */
export const edit = (path: string): Editor => new Editor(readFileSync(path), { files: directory(dirname(path)) });

/**
 * Writes a new `.txtab` or `.txtab.zip`: see `write`. The file appears when it is complete: a failure leaves what was
 * there. A `.txtab` of any size needs little memory when the rows are functions.
 */
export function writeFile(path: string, tables: Iterable<NewTable>, lines: Iterable<string> = []): void {
  const name = basename(path);
  const main = isZip(path) ? name.slice(0, -4) : name;
  if (!main.toLowerCase().endsWith(".txtab")) throw new WriteError(`${name}: the name has to end with .txtab or .txtab.zip`);
  const temporary = mkdtempSync(join(dirname(resolve(path)), ".txtab-"));
  try {
    const body = join(temporary, "main");
    const f = openSync(body, "w");
    try {
      for (const part of chunks(tables, lines)) for (let at = 0; at < part.length; ) at += writeSync(f, part, at);
    } finally {
      closeSync(f);
    }
    if (isZip(path)) writeFileSync(body, archive(main, readFileSync(body)));
    renameSync(body, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
