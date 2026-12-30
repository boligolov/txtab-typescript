import { codeOf } from "./vocab.ts";

export type Severity = "FAIL" | "WARN";

const MESSAGES: Record<string, string> = {
  "encoding-invalid-bytes": "bytes that are not valid in the encoding of the file",
  "first-line-not-ascii": "the first line has characters outside ASCII",
  "kv-malformed": "not a list of key=value",
  "value-invalid": "a value that is not allowed here",
  "keyword-malformed": "not a keyword after #",
  "column-in-file-block": "a line about a table before the first # table line",
  "data-in-file-block": "records before the first # table line",
  "directive-after-data": "this line belongs above the records",
  "quote-malformed": "a quoted field that does not end properly",
  "record-arity-mismatch": "another number of fields than in the first record",
  "table-name-invalid": "not an identifier",
  "table-name-duplicate": "two tables have this name",
  "column-name-invalid": "a column name that is not an identifier",
  "column-missing-name": "a column without name=",
  "column-missing-index": "header=0 needs index= on every column",
  "unit-unknown-column": "unit=@ names no column",
  "reference-escapes-dir": "a path that leaves the directory of the file",
  "data-in-reference-table": "records in a table whose data is in another file",
  "rows-mismatch": "rows= is not the number of records",
  "tables-mismatch": "tables= is not the number of tables",
  "primary-key-unresolved": "primary-key= names a column that is not described",
  "references-unresolved": "a foreign key that leads nowhere",
  "delim-missing": "the delimiter is not written down",
  "sql-malformed": "not a dialect followed by SQL",
  "label-malformed": "not col=, a value and its label",
  "columns-unresolved": "names a column that is not described",
  "page-mismatch": "the page is not what the line says",
  "primary-key-violation": "the primary key has a null or a repeated value",
  "constraint-violation": "a value that breaks a constraint",
  "type-mismatch": "a value that does not fit the type",
  "reference-not-found": "the file with the data cannot be read",
  "encoding-unsupported": "an encoding this reader does not know",
  "version-unknown": "not version 1: read as well as possible",
  "key-unknown": "a key that is not known",
  "key-duplicate": "written twice: the last one counts",
  "key-misplaced": "a key that does not belong on this line",
  "keyword-unknown": "a keyword that is not known",
  "meta-duplicate": "the same meta- key twice: the last one counts",
  "note-unresolved": "the address of the note leads nowhere",
  "sql-dialect-unknown": "a SQL dialect that is not known",
  "column-unknown-attribute": "an attribute that is not known",
  "column-duplicate": "described twice",
  "type-unknown": "not a type",
  "default-by-unknown": "not one of now, today, uuid",
  "column-name-header-mismatch": "no header cell with this name",
  "column-title-header-mismatch": "no header cell with this title",
  "column-count-mismatch": "index= beyond the last field",
  "constraint-invalid": "a constraint that makes no sense",
  "format-invalid": "a description of the format that makes no sense",
  "format-mismatch": "a value that is not written as described",
  "analytics-invalid": "a role, agg, order or agg- line that makes no sense",
  "agg-unknown": "an aggregate that is not known",
  "agg-duplicate": "the same aggregate twice: the last one counts",
  "agg-misplaced": "an aggregate before the first # table line",
  "agg-mismatch": "the aggregate differs from the data",
  "order-mismatch": "the records are not in this order",
  "size-invalid": "not a non-negative integer",
  "columns-mismatch": "columns= is not the number of fields",
  "max-value-length-mismatch": "max-value-length= is not the longest value",
  "link-invalid": "a link that makes no sense",
  "link-unresolved": "the address of the link leads nowhere",
  "link-duplicate": "a second link for the same cell: the last one counts",
  "link-unsafe": "not an http, https or mailto URL",
  "archive-unreadable": "not an archive with a Text Tables file in it",
  "archive-comment-mismatch": "the ZIP comment is not the description of the main file",
  "storage-invalid": "storage= or section-size= that makes no sense",
  "storage-mismatch": "the column files do not make a table",
};

/** The codes of the specification that can be reported. */
export const CODES: readonly string[] = Object.keys(MESSAGES);

/** What is wrong with a file, and where. */
export class Diagnostic {
  /** A code of the specification. */
  readonly code: string;
  /** Line of the file, counted from 1; 0 when there is none. */
  readonly line: number;
  /** What it is about: a key, a column, a file. */
  readonly detail: string;

  constructor(code: string, line = 0, detail = "") {
    this.code = code;
    this.line = line;
    this.detail = detail;
  }

  /** FAIL ends the reading, or fails a validator; WARN is only reported. */
  get severity(): Severity {
    return codeOf(this.code).severity ?? "FAIL";
  }

  /** Only a validator reports it: a reader has nothing against the file. */
  get validatorOnly(): boolean {
    return codeOf(this.code).severity === null;
  }

  /** Does a file with it fail `txtab verify`? */
  get failsVerify(): boolean {
    return this.severity === "FAIL" || codeOf(this.code).verify === "FAIL";
  }

  get message(): string {
    return `${MESSAGES[this.code]}${this.detail && `: ${this.detail}`}`;
  }

  toString(): string {
    return `${this.line ? `line ${this.line}: ` : ""}${this.code}: ${this.message}`;
  }

  toJSON(): object {
    const { code, line, severity, message } = this;
    return { code, line, severity, message };
  }
}

/** A file that cannot be read, where only a readable one will do: for an `Editor`, or `peek`. */
export class ReadError extends Error {
  override name = "ReadError";
  readonly diagnostic: Diagnostic | undefined;

  constructor(what: Diagnostic | string) {
    super(String(what));
    this.diagnostic = typeof what === "string" ? undefined : what;
  }
}

/** Something that cannot be written. */
export class WriteError extends Error {
  override name = "WriteError";
}

/** The tables cannot be made in this database. */
export class DdlError extends Error {
  override name = "DdlError";
}

/** Ends the reading of a file. */
export function fail(code: string, line = 0, detail = ""): never {
  throw new ReadError(new Diagnostic(code, line, detail));
}
