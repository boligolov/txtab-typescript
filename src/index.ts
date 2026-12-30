/**
 * Text Tables (`.txtab`): CSV that describes itself.
 *
 * ```ts
 * import { parse } from "txtab";
 *
 * const doc = parse("# texttables=1\n# table name=orders\n# column name=amount type=decimal unit=USD\nid;amount\n1;500.00\n2;\n");
 * doc.verified;                                        // true
 * doc.table("orders")?.column("amount")?.get("unit");  // "USD"
 * doc.table("orders")?.values("amount");               // ["500.00", null]
 * ```
 *
 * @module
 */

export { type Archive, openArchive } from "./archive.ts";
export { Attrs, type Keys, type KeyValue } from "./attrs.ts";
export { dialects, matches, type Script, script, type ScriptOptions, sqlFor, statements } from "./ddl.ts";
export { describe, type DescribeOptions, identifier } from "./describe.ts";
export { markdown } from "./document.ts";
export { Editor, type EditTable, type Row } from "./edit.ts";
export { CODES, DdlError, Diagnostic, ReadError, type Severity, WriteError } from "./errors.ts";
export type { Files, FilesInit } from "./files.ts";
export type { Column, Doc, ForeignKey, Note, Record, Sql, Table } from "./model.ts";
export { type Data, parse, parseArchive, peek, type ReadOptions } from "./reader.ts";
export { Type } from "./types.ts";
export { type ExtensionName, EXTENSIONS } from "./vocab.ts";
export { archive, type NewTable, write } from "./write.ts";
