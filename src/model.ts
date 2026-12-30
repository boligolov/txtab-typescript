// What a reader gives: a document, its tables, notes and SQL.

import { Attrs } from "./attrs.ts";
import { storage } from "./archive.ts";
import { Diagnostic } from "./errors.ts";
import { type Files, filesOf, open, resolve } from "./files.ts";
import { Type } from "./types.ts";

/** The values of one record in the order of the data; null is null. */
export type Record = (string | null)[];

/** @internal A line of an extension. */
export interface ExtLine {
  keyword: string;
  payload: string;
  line: number;
}

/** @internal How a field of one column becomes its value. */
export type FieldReader = (field: string) => string | null;

/** A file that was read. Start with {@link Doc.ok}. */
export class Doc {
  /** Is it a Text Tables file at all: does it start with `# texttables=`? */
  recognized = false;
  /** What ended the reading. */
  error: Diagnostic | undefined;
  /** Everything reported, the error included, and what only a validator reports. */
  diagnostics: Diagnostic[] = [];
  version = "";
  /** `delim`, `quote`, `null` and `tables` of the first line. */
  firstLine = new Attrs();
  /** `# meta-…` of the file, without `meta-`. */
  meta = new Map<string, string>();
  tables: Table[] = [];
  notes: Note[] = [];
  /** The `# sql-…` lines. Nothing here runs them. */
  sql: Sql[] = [];
  /** @internal */
  files: Files = filesOf(undefined);
  /** @internal */
  extLines: ExtLine[] = [];

  /** Was the file read to its end? */
  get ok(): boolean {
    return this.recognized && this.error === undefined;
  }

  /** What `txtab verify` says: readable, and nothing that fails a validator. */
  get verified(): boolean {
    return this.ok && !this.diagnostics.some((d) => d.failsVerify);
  }

  /** What is wrong, though the file is readable; without the findings of a validator. */
  get warnings(): Diagnostic[] {
    return this.diagnostics.filter((d) => d.severity === "WARN");
  }

  table(name: string): Table | undefined {
    return this.tables.find((t) => t.name === name);
  }

  /** @internal */
  report(code: string, line = 0, detail = ""): void {
    this.diagnostics.push(new Diagnostic(code, line, detail));
  }

  /**
   * The files the document refers to, each once: data, column files, SQL scripts.
   *
   * In a browser: parse the file, fetch these, and parse it again with them. Of a table stored by column only a listing
   * of {@link Files} knows the names.
   */
  references(): string[] {
    const out = new Set<string>();
    for (const t of this.tables) {
      if (t.reference === undefined) continue;
      const path = resolve(t.reference);
      if (!storage(t.keys).columns) {
        out.add(path);
        continue;
      }
      for (const n of this.files.list?.(path) ?? []) if (n.endsWith(".col")) out.add(path === "" ? n : `${path}/${n}`);
    }
    for (const s of this.sql) if (s.reference !== undefined) out.add(resolve(s.reference));
    return [...out];
  }

  /** Reads a file the document refers to: a script of a `# sql-…` line. undefined when it cannot be read. */
  open(reference: string): Uint8Array | undefined {
    return open(this.files, reference);
  }
}

export class Table {
  name: string | undefined;
  /** The keys of the `# table` line. */
  keys = new Attrs();
  /** Line of the file. */
  line = 0;
  /** Its place among the tables, from 0. */
  position = 0;
  /** A file without `# table` lines has one implicit table. */
  implicit = false;
  /** `rows=`: the number of records the file claims. */
  rows: number | undefined;
  /** Is the first record the header row? */
  header = true;
  /** The file that holds the data. */
  reference: string | undefined;
  delim = ";";
  quote: string | undefined;
  meta = new Map<string, string>();
  /** The described columns, in the order of their lines. */
  columns: Column[] = [];
  headerCells: string[] | undefined;
  records: Record[] = [];
  /** false: the data is in another file, and it could not be read. */
  read = true;
  /** Fields in a record. */
  width: number | undefined;
  primaryKey: string[] = [];
  unique: string[][] = [];
  index: string[][] = [];
  foreignKeys: ForeignKey[] = [];
  /** What values mean: column → value → label. */
  labels = new Map<string, Map<string, string>>();
  /** The `# agg-…` lines that make sense: name → a value per column of the data. */
  aggregates = new Map<string, string[]>();
  /** The URL of each cell of the columns that have links, by name, or by position when there is no name. */
  links = new Map<string, (string | null)[]>();

  /** @internal The data is in column files: their names are the header row, and columns bind by name. */
  byName = false;
  /** @internal */
  markers: readonly string[] = [];
  /** @internal */
  readers: FieldReader[] = [];
  /** @internal */
  extLines: ExtLine[] = [];
  /** @internal Lines of the `# unique` lines in `unique`. */
  setLines = new Map<string, number>();

  /** Its name, or "table 0". */
  get label(): string {
    return this.name ?? `table ${this.position}`;
  }

  /** The description of a column. */
  column(name: string): Column | undefined {
    return this.columns.find((c) => c.name === name);
  }

  /** The description of the column at a position of the data. */
  columnAt(position: number): Column | undefined {
    return this.columns.find((c) => c.position === position);
  }

  /** Where a column is in the records: by its name, else by the text of the header cell. */
  positionOf(name: string): number | undefined {
    const p = this.column(name)?.position ?? this.headerCells?.indexOf(name) ?? -1;
    return p < 0 ? undefined : p;
  }

  /** The values of a column; undefined when it is not in the data. */
  values(name: string): (string | null)[] | undefined {
    const p = this.positionOf(name);
    return p === undefined ? undefined : this.records.map((r) => r[p]!);
  }

  /** @internal Positions of described columns; undefined when one of them is not in the data. */
  positions(names: readonly string[]): number[] | undefined {
    const all = names.map((n) => this.column(n)?.position);
    return all.includes(undefined) ? undefined : (all as number[]);
  }

  /** @internal */
  describes(names: readonly string[]): boolean {
    return names.every((n) => this.column(n) !== undefined);
  }

  /** @internal Index of the first record with this primary key. */
  find(key: readonly string[]): number | undefined {
    const at = this.positions(this.primaryKey);
    if (!at || at.length === 0 || at.length !== key.length) return undefined;
    const i = this.records.findIndex((r) => at.every((p, n) => r[p] === key[n]));
    return i < 0 ? undefined : i;
  }
}

/** A `# column` line. */
export class Column {
  readonly attrs: Attrs;
  /** Line of the file. */
  readonly line: number;
  /** Position in the data; undefined: described, but not in the data. */
  position: number | undefined;
  /**
   * With `parse-as` or `separator`: the values in core notation, one for each record. With `separator` a list of parts,
   * where null is a part that is empty or cannot be read.
   */
  parsed: (string | null | (string | null)[])[] | undefined;
  /** Its constraints that make sense: `min`, `max`, `len-min`, `len-max`, `pattern`, as written. */
  limits = new Map<string, string>();
  /** @internal `index=` of a table without a header row. */
  readonly index: number | undefined;

  constructor(attrs: Attrs, line: number, index?: number) {
    this.attrs = attrs;
    this.line = line;
    this.index = index;
  }

  get name(): string | undefined {
    return this.attrs.get("name");
  }

  /** undefined when it has no type, or an unknown one. */
  get type(): Type | undefined {
    return Type.of(this.attrs);
  }

  /** The value of an attribute: `column.get("unit")`. */
  get(key: string): string | undefined {
    return this.attrs.get(key);
  }

  /** @internal For messages. */
  get label(): string {
    return this.name ?? `column ${this.attrs.get("index") ?? ""}`;
  }
}

export interface ForeignKey {
  columns: string[];
  table: string;
  /** Columns of that table, as many as `columns`. */
  target: string[];
  /** `cascade`, `set-null`…, when it is written. */
  onDelete?: string;
  /** The same for a change of the key it refers to. */
  onUpdate?: string;
}

/** A `# note` line. */
export interface Note {
  /** Position of the table; undefined: about the file. */
  table: number | undefined;
  /** Index of the record it is about. */
  row: number | undefined;
  /** The column it is about. */
  col: string | undefined;
  /** `col`, `row`, `key`, `author`, `created` as written. */
  keys: Attrs;
  text: string;
  /** Line of the file. */
  line: number;
}

/** A `# sql-…` line: a statement, or a reference to a script. */
export interface Sql {
  /** Position of the table whose block it stands in. */
  table: number | undefined;
  /** `sql-pre-data`, `sql-post-data` or `sql-dql`. */
  keyword: string;
  /** `postgres`, `mysql-8-4`… */
  dialect: string;
  statement?: string;
  /** The path of a script: see {@link Doc.open}. */
  reference?: string;
  /** Line of the file. */
  line: number;
}
