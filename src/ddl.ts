// A description → CREATE TABLE for a database, by the rules of the specification: ddl.json.
//
// Nothing is dropped silently: whatever a database cannot do is in the notes. Nothing here runs SQL.

import { Attrs } from "./attrs.ts";
import ddlData from "./data/ddl.ts";
import { DdlError } from "./errors.ts";
import type { Doc, Record as Row, Sql, Table } from "./model.ts";
import { unescape } from "./parse.ts";
import { sha256 } from "./sha256.ts";
import { byteLength, compare, count, cut, encode, equal, trim, trimEnd, utf8, withoutBom } from "./text.ts";
import { base64Hex, dateOf, elements, seconds, Type } from "./types.ts";
import { dialectOfType, isDialect, own } from "./vocab.ts";

interface TypeRule {
  sql: string;
  with?: string[];
  max?: Record<string, number>;
  key?: boolean;
  text?: boolean;
  note?: string;
}

interface Rules {
  name: string;
  quote: [string, string];
  name_max?: { length: number; in: string };
  not_in_names?: string;
  types: Record<string, string | TypeRule | TypeRule[]>;
  literals: {
    boolean: [string, string];
    string: string;
    backslash_doubled?: boolean;
    special_numbers?: string;
    date: string;
    datetime: string;
    separator: string;
    datetimetz: string;
    offset: string;
    binary: string;
    array: string;
  };
  default_by: Record<string, string>;
  default_in_parentheses?: string;
  identity: {
    column?: string;
    only_primary_key?: boolean;
    types?: Record<string, string>;
    before?: string[];
    before_data?: string[];
    after_data?: string[];
    key?: string;
    note?: string;
  };
  comments: { in_table?: string; in_column?: string; table?: string; column?: string; note?: string };
  length: { sql: string; not_on?: string };
  own_types: Record<string, string>;
  schemas?: { create?: string; default?: string; foreign_key?: string; note?: string };
  after_table?: string;
  not_null?: { nullable: string; except: string };
  keys: {
    primary_key: string;
    unique: string;
    foreign_key: string;
    index: string;
    check: string;
    check_null?: boolean;
    check_not_on?: string[];
    on_delete: string[];
    on_update: string[];
    on_delete_not_on?: string[];
    one_cascade_path?: boolean;
    check_named?: boolean;
    foreign_key_named?: boolean;
    one_index_per_columns?: boolean;
    not_in_keys?: string;
    max_bytes?: { total: number; character: number };
  };
  warnings?: string[];
}

const RULES = (ddlData as { dialects: Record<string, Rules> }).dialects;

/** The databases there are rules for. */
export const dialects: readonly string[] = Object.keys(RULES);

/** What is reported for every script of a dialect. */
export const warnings = (dialect: string): readonly string[] => own(RULES, baseOf(dialect))?.warnings ?? [];

/** Everything that makes the tables of a file in a database. */
export interface Script {
  dialect: string;
  /** Statements before the data: what the file has for it, then the tables. */
  before: string[];
  /** After the data: counters, comments, indexes, foreign keys, and what the file has for it. */
  after: string[];
  /** What the database cannot do, and what was assumed. */
  notes: string[];
  /** The tables in the order to fill them. */
  order: string[];
  /** The tables are in the schemas of the file. */
  schemas: boolean;
}

export interface ScriptOptions {
  /** Put each table in its `schema=`, and make the schemas that are not there. Otherwise it goes where the connection points. */
  schemas?: boolean | undefined;
}

/** A column with what a database has to know. */
interface Col {
  name: string;
  /** The name in the database. */
  sqlName: string;
  position: number;
  type: Type;
  attrs: Attrs;
  default?: string;
  choices: string[];
  /** The constraints that make sense. */
  limits: ReadonlyMap<string, string>;
  required: boolean;
  unsigned: boolean;
  identity: boolean;
  /** Dialect → type. */
  /** The type it has of its own in this database. */
  ownType?: string;
  /** The number of the next record, when the records are known. */
  start?: bigint;
}

/** Where a table is in the database. */
interface Place {
  sqlName: string;
  /** When the schemas are asked for, and the database has them. */
  inSchema: string | undefined;
}

interface Fk {
  columns: string[];
  table: string;
  target: string[];
  /** Empty when there is none. */
  onDelete: string;
  onUpdate: string;
}

interface Tab extends Place {
  name: string;
  schema: string | undefined;
  description: string | undefined;
  primaryKey: string[];
  columns: Col[];
  unique: string[][];
  index: string[][];
  foreignKeys: Fk[];
  notes: string[];
}

function refuse(why: string): never {
  throw new DdlError(why);
}

const baseOf = (dialect: string): string => cut(dialect, "-")[0];

function rulesFor(dialect: string): Rules {
  return own(RULES, baseOf(dialect)) ?? refuse(`no rules for ${dialect}; there are rules for ${dialects.join(", ")}`);
}

/** Fills in `{name}` places. */
const fill = (template: string, values: Record<string, string>): string => template.replace(/\{([a-z_]+)\}/g, (all, k: string) => own(values, k) ?? all);

/** The rule for a type that is no array, with its SQL filled in. */
function typeRule(r: Rules, c: Col, type: Type, db: string, isKey: boolean): TypeRule {
  const rule = own(r.types, `${type.name}${c.unsigned && type.isInteger ? " unsigned" : ""}`) ?? [];
  if (typeof rule === "string") return { sql: rule };
  const size = (k: string) => type.params.get(k);
  for (const x of Array.isArray(rule) ? rule : [rule]) {
    const fits = (x.with ?? []).every((k) => size(k) !== undefined) && Object.entries(x.max ?? {}).every(([k, top]) => (size(k) ?? 0) <= top);
    if (!fits || (x.key && !isKey)) continue;
    return { ...x, sql: fill(x.sql, Object.fromEntries([...type.params].map(([k, n]) => [k, BigInt(n).toString()]))) };
  }
  return refuse(`${c.name}: no type for ${type} in ${db}`);
}

function sqlType(r: Rules, c: Col, type: Type, db: string, isKey: boolean, notes: string[]): string {
  if (c.ownType !== undefined) return c.ownType;
  if (type.array) {
    const rule = r.types.array!;
    if (typeof rule === "string") return rule.replace("{type}", () => sqlType(r, c, type.element, db, false, notes));
    const { sql, note } = rule as TypeRule;
    notes.push(`${c.name}: ${note}`);
    return sql;
  }
  const rule = typeRule(r, c, type, db, isKey);
  if (rule.note !== undefined) notes.push(`${c.name}: ${rule.note}`);
  return rule.sql;
}

function quote(r: Rules, n: string): string {
  const max = r.name_max;
  if (max && (max.in === "bytes" ? byteLength(n) : count(n)) > max.length) refuse(`${r.name}: the name is too long: ${n}`);
  if ([...(r.not_in_names ?? "")].some((c) => n.includes(c))) refuse(`${r.name}: a name cannot have ${r.not_in_names}: ${n}`);
  const [a, b] = r.quote;
  return a + n.replaceAll(b, b + b) + b;
}

const quoteAll = (r: Rules, names: string[]): string => names.map((n) => quote(r, n)).join(", ");

const fullName = (r: Rules, t: Place): string => (t.inSchema === undefined ? "" : `${quote(r, t.inSchema)}.`) + quote(r, t.sqlName);

/** The names in the database of columns of a table. */
const inDb = (t: Tab, names: string[]): string[] => names.map((n) => t.columns.find((c) => c.name === n)?.sqlName ?? n);

function textOf(r: Rules, s: string): string {
  if (r.literals.backslash_doubled) s = s.replaceAll("\\", "\\\\");
  return put(r.literals.string, s.replaceAll("'", "''"));
}

/** `v` in the place of `{}`; `$` in it is an ordinary character. */
const put = (template: string, v: string): string => template.replaceAll("{}", () => v);

/** A value that is not null as a literal. */
function literal(r: Rules, v: string, c: Col, type: Type, db: string): string {
  const lit = r.literals;
  const wrong = (): never => refuse(`${c.name}: ${JSON.stringify(v)} is not a ${type}`);
  if (type.array) {
    if (lit.array === "json") return textOf(r, v);
    const all = (elements(v) ?? wrong()).map((x) => (x === "null" ? null : type.name !== "json" && x.startsWith('"') ? (JSON.parse(x) as string) : x));
    if (lit.array !== "{}") return `[${all.map((x) => (x === null ? "NULL" : literal(r, x, c, type.element, db))).join(",")}]`;
    const one = (x: string) => (type.name === "binary" ? `\\x${base64Hex(x) ?? wrong()}` : x);
    const parts = all.map((x) => (x === null ? "NULL" : `"${one(x).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`));
    return textOf(r, `{${parts.join(",")}}`);
  }
  if (type.name === "float" || type.name === "double") {
    if (/^-?(NaN|Infinity)$/.test(v)) return put(lit.special_numbers ?? refuse(`${r.name} has no ${v}`), v);
    return db === "oracle" ? `to_binary_double('${v}')` : v;
  }
  if (type.isNumber) return v;
  switch (type.name) {
    case "boolean":
      return lit.boolean[type.isTrue(c.attrs, v) ? 0 : 1];
    case "date":
      return put(lit.date, v);
    case "datetime":
      return put(lit.datetime, v.replace("T", lit.separator));
    case "datetimetz": {
      const [n, fraction] = seconds(v) ?? wrong();
      const [y, m, d] = dateOf(Math.floor(n / 86_400));
      const s = ((n % 86_400) + 86_400) % 86_400;
      const two = (x: number) => String(Math.floor(x)).padStart(2, "0");
      const offset = lit.offset === "utc, left out" ? "" : lit.offset === "+00:00" ? "+00:00" : " +00:00";
      const time = `${two(s / 3600)}:${two((s / 60) % 60)}:${two(s % 60)}${fraction && `.${fraction}`}`;
      return put(lit.datetimetz, `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}${lit.separator}${time}${offset}`);
    }
    case "binary":
      return put(lit.binary, base64Hex(v) ?? wrong());
    default:
      return textOf(r, v);
  }
}

/** A generated name that fits every database. */
const short = (name: string): string => (byteLength(name) <= 60 ? name : `${[...name].slice(0, 40).join("")}_${sha256(encode(name)).slice(0, 8)}`);

const has = (all: string[][], x: string[]): boolean => all.some((y) => equal(x, y));

/** The table without the foreign keys to other schemas. */
function withinSchema(t: Tab, all: Tab[]): Tab {
  const apart = (f: Fk) => all.find((x) => x.name === f.table)?.inSchema !== t.inSchema;
  const notes = t.foreignKeys.filter(apart).map((f) => `the foreign key to ${f.table} is left out: it is in another schema`);
  return { ...t, foreignKeys: t.foreignKeys.filter((f) => !apart(f)), notes: [...t.notes, ...notes] };
}

const ACTIONS = [
  { key: "onDelete", known: "on_delete", says: "on delete", written: "on-delete" },
  { key: "onUpdate", known: "on_update", says: "on update", written: "on-update" },
] as const;

const dashed = (action: string): string => action.replaceAll(" ", "-");

/** Tables in the order to create them, with the foreign keys the database can have. `made`: tables made by other SQL. */
function ordered(all: Tab[], r: Rules, made: Set<string>): Tab[] {
  const k = r.keys;
  if (r.schemas?.foreign_key === "in one schema") all = all.map((t) => withinSchema(t, all));
  if (k.foreign_key === "none") return all;
  const keys = new Map<string, string[][]>();
  for (const t of all) {
    const full = (u: string[]) => u.every((n) => t.primaryKey.includes(n) || t.columns.some((c) => c.required && c.name === n));
    keys.set(t.name, [t.primaryKey, ...t.unique.filter((u) => k.unique !== "index where not null" || full(u))]);
  }
  const targetFirst = k.foreign_key === "in_table, target first";
  const paths = { onDelete: new Map(all.map((t) => [t.name, new Set([t.name])])), onUpdate: new Map(all.map((t) => [t.name, new Set([t.name])])) };
  const [done, todo] = [[] as Tab[], [...all]];
  while (todo.length > 0) {
    const left = new Set(todo.map((t) => t.name));
    const waits = (t: Tab) => t.foreignKeys.some((f) => f.table !== t.name && left.has(f.table));
    const next = targetFirst ? Math.max(todo.findIndex((t) => !waits(t)), 0) : 0;
    const [t] = todo.splice(next, 1) as [Tab];
    const foreignKeys: Fk[] = [];
    for (let f of t.foreignKeys) {
      const those = made.has(f.table) ? undefined : keys.get(f.table);
      if (those) {
        const sorted = (key: string[]) => [...key].sort();
        const key = those.find((key) => equal(sorted(key), sorted(f.target)));
        if (!key) {
          t.notes.push(`the foreign key to ${f.table} is left out: its target is no key`);
          continue;
        }
        const pairs = new Map(f.target.map((n, i) => [n, f.columns[i]!]));
        f = { ...f, target: key, columns: key.map((n) => pairs.get(n)!) };
      }
      if (targetFirst && f.table !== t.name && left.has(f.table)) {
        t.notes.push(`the foreign key to ${f.table} is left out: it closes a circle`);
        continue;
      }
      const cols = t.columns.filter((c) => f.columns.includes(c.name));
      const needed = cols.filter((c) => c.required || t.primaryKey.includes(c.name));
      for (const { key, known, says } of ACTIONS) {
        const action = f[key];
        if (!k[known].includes(dashed(action))) continue;
        const refused = (k.on_delete_not_on ?? []).some((x) => {
          if (x === "identity") return cols.some((c) => c.identity);
          if (x === "set-null: required") return action === "set null" && needed.length > 0;
          return action === "set default" && needed.some((c) => c.default === undefined && !c.attrs.has("default-by"));
        });
        if (refused) {
          t.notes.push(`no ${says} ${action} from ${f.table}: the database does not allow it for these columns`);
          f = { ...f, [key]: "" };
        } else if (k.one_cascade_path) {
          const reach = paths[key];
          const below = [...reach.get(t.name)!];
          const above = [...reach.values()].filter((to) => to.has(f.table));
          if (above.some((to) => below.some((n) => to.has(n)))) {
            t.notes.push(`no ${says} ${action} from ${f.table}: the database allows one path`);
            f = { ...f, [key]: "" };
          } else {
            for (const to of above) for (const n of below) to.add(n);
          }
        }
      }
      foreignKeys.push(f);
    }
    done.push({ ...t, foreignKeys });
  }
  return done;
}

/** The condition of the CHECK of a column. What cannot be checked is reported. */
function check(r: Rules, db: string, t: Tab, c: Col, sql: string, needed: boolean, note: (s: string) => void): string | undefined {
  const { limits, type } = c;
  const name = quote(r, c.sqlName);
  const left = (keys: string[], why: string): undefined => {
    if (keys.length > 0) note(`${c.name}: ${keys.join(", ")} not checked: ${why}`);
  };
  if (limits.has("pattern")) left(["pattern"], "every database has its own regular expressions");
  const all = [...(c.choices.length > 0 ? ["enum"] : []), ...["min", "max", "len-min", "len-max"].filter((k) => limits.has(k))];
  if (type.array) return left(all, "the column is an array");
  const written = c.ownType;
  const known = own(r.own_types, type.isInteger || type.name === "decimal" || type.name === "double" ? "number" : type.name === "string" ? "text" : type.name);
  if (written && !(known && new RegExp(`^(?:${known})$`).test(written.toLowerCase()))) return left(all, "the type is written for this database");
  const notOn = r.keys.check_not_on ?? [];
  if (c.identity && notOn.includes("identity")) return left(all, "the database numbers the column");
  const changes = t.foreignKeys.some((f) => f.columns.includes(c.name) && ACTIONS.some(({ key, known, written }) => r.keys[known].includes(dashed(f[key])) && notOn.includes(`${written} ${dashed(f[key])}`)));
  if (changes) return left(all, "a foreign key changes the column");

  const parts: string[] = [];
  if (c.choices.length > 0) parts.push(`${name} in (${c.choices.map((v) => (type.isInteger ? literal(r, v, c, type, db) : textOf(r, v))).join(", ")})`);
  const compared = (k: string) => (k.endsWith("min") ? ">=" : "<=");
  let [bounds, lengths] = [all.filter((k) => k === "min" || k === "max"), all.filter((k) => k.startsWith("len"))];
  if (c.attrs.has("separator")) {
    left([...bounds, ...lengths], "they are for the parts of a value");
    [bounds, lengths] = [[], []];
  }
  if (bounds.length > 0 && c.attrs.has("parse-as")) {
    left(bounds, `the column is a text, not a ${c.attrs.get("parse-as")}`);
  } else if (bounds.length > 0 && typeRule(r, c, type, db, false).text) {
    left(bounds, "the database keeps the values as text");
  } else {
    for (const k of bounds) {
      const bound = limits.get(k)!;
      if (/^-?Infinity$/.test(bound) && r.literals.special_numbers === undefined) {
        left([k], `the database has no ${bound}`);
        continue;
      }
      const v = literal(r, bound, c, type, db);
      parts.push(`${name} ${compared(k)} ${type.name === "float" ? `cast(${v} as ${sql})` : v}`); // 0.1 of 32 bits is not 0.1 of 64
    }
  }
  if (lengths.length > 0 && type.name !== "string") left(lengths, "the column is no text in the database");
  else if (r.length.not_on !== undefined && new RegExp(`^(?:${r.length.not_on})$`, "u").test(sql)) left(lengths, "the database does not count the characters of a long text");
  else parts.push(...lengths.map((k) => `${fill(r.length.sql, { name })} ${compared(k)} ${BigInt(limits.get(k)!)}`));
  if (parts.length === 0) return undefined;
  const condition = parts.join(" and ");
  return r.keys.check_null && !needed ? `${name} is null or (${condition})` : condition;
}

interface Created {
  before: string[];
  after: string[];
  foreignKeys: string[];
  notes: string[];
}

function create(t: Tab, db: string, r: Rules, places: ReadonlyMap<string, Tab>): Created {
  const { keys: k, comments, identity: numbering } = r;
  const out: Created = { before: [], after: [], foreignKeys: [], notes: [...t.notes] };
  const note = (s: string) => out.notes.push(s);
  const [table, tableText] = [fullName(r, t), textOf(r, t.sqlName)];
  const schemaText = textOf(r, t.inSchema ?? r.schemas?.default ?? "");
  const twice = t.columns.find((c, i) => t.columns.findIndex((x) => x.sqlName === c.sqlName) < i);
  if (twice) refuse(`${t.name}: two columns are called ${twice.sqlName} in the database`);
  if (t.schema !== undefined && t.inSchema === undefined) note(`schema ${t.schema} is not used: the table goes where the connection points`);
  const keyed = new Set([...t.primaryKey, ...[...t.unique, ...t.index, ...t.foreignKeys.map((f) => f.columns)].flat()]);
  const isKey = (c: Col) => keyed.has(c.name) || c.choices.length > 0;
  const sql = new Map(t.columns.map((c) => [c.name, sqlType(r, c, c.type, db, isKey(c), [])]));
  const wrongInKeys = k.not_in_keys === undefined ? undefined : new RegExp(`^(?:${k.not_in_keys})$`, "u");
  const size = (s: string) => {
    const m = /^(varchar|varbinary|char|binary)\((\d+)\)/.exec(s);
    return m ? Number(m[2]) * (m[1]!.endsWith("char") ? k.max_bytes!.character : 1) : 8;
  };
  const fits = (names: string[]): boolean => {
    const types = names.map((n) => sql.get(n)!);
    if (wrongInKeys && types.some((s) => wrongInKeys.test(s))) {
      note(`a key on ${names.join(",")} is left out: its type cannot be in a key`);
      return false;
    }
    if (k.max_bytes && types.reduce((n, s) => n + size(s), 0) > k.max_bytes.total) {
      note(`a key on ${names.join(",")} is left out: it is longer than ${k.max_bytes.total} bytes`);
      return false;
    }
    return true;
  };
  const pk = t.primaryKey.length === 0 || fits(t.primaryKey) ? t.primaryKey : [];
  const unique: string[][] = [];
  for (const u of t.unique.filter(fits)) if (!equal(u, pk) && !has(unique, u)) unique.push(u);
  const index: string[][] = [];
  for (const x of t.index.filter(fits)) if (!k.one_index_per_columns || (!equal(x, pk) && !has([...unique, ...index], x))) index.push(x);
  const foreignKeys = t.foreignKeys.filter((f) => fits(f.columns));

  const [lines, extra] = [[] as string[], [] as string[]];
  let pkDone = false;
  for (const c of t.columns) {
    const [n, name] = [c.name, quote(r, c.sqlName)];
    let type = sqlType(r, c, c.type, db, isKey(c), out.notes);
    if (c.identity) type = own(numbering.types, type) ?? type;
    const needed = c.required || t.primaryKey.includes(n);
    const filled: Record<string, string> = { table, name, type, table_text: tableText, name_text: textOf(r, c.sqlName), schema_text: schemaText };
    if (r.not_null && !needed && !type.startsWith(r.not_null.except)) type = r.not_null.nullable.replace("{type}", () => type);
    let line = `${name} ${type}`;
    if (c.identity) {
      const i = numbering;
      if (i.column === undefined || (i.only_primary_key && !equal(pk, [n]))) {
        note(`${n}: ${i.note ?? "no numbering of new records outside the primary key"}`);
      } else {
        filled.sequence = fullName(r, { sqlName: short(`seq_${t.name}_${n}`), inSchema: t.inSchema });
        filled.sequence_text = textOf(r, filled.sequence);
        for (const x of i.before ?? []) out.before.push(fill(x, filled) + (c.start !== undefined && x.startsWith("create sequence") ? ` start with ${c.start}` : ""));
        line = fill(i.column, filled);
        pkDone ||= i.only_primary_key === true;
        out.after.push(...(i.after_data ?? []).filter((x) => !x.includes("identity_insert")).map((x) => fill(x, filled)));
        if (i.key !== undefined && ![pk, ...unique].some((key) => key[0] === n)) extra.push(fill(i.key, filled));
        if (i.note !== undefined && c.start === undefined) note(`${n}: ${i.note}`);
      }
    }
    const by = c.attrs.get("default-by");
    if (by !== undefined) {
      const x = own(r.default_by, by);
      if (x === undefined) note(`${n}: no default for ${by}`);
      else line += ` default ${x.replace("{fraction}", /\((\d)\)/.exec(type)?.[1] ?? "0")}`;
    } else if (c.default !== undefined) {
      const x = literal(r, c.default, c, c.type, db);
      const wrapped = r.default_in_parentheses !== undefined && new RegExp(`^(?:${r.default_in_parentheses})`, "u").test(type);
      line += wrapped ? ` default (${x})` : ` default ${x}`;
    }
    if (needed && !r.not_null && !(pkDone && equal(pk, [n]))) line += " not null";
    const about = c.attrs.get("description");
    if (about) {
      filled.text = textOf(r, about);
      if (comments.in_column !== undefined) line += fill(comments.in_column, filled);
      else if (comments.column !== undefined) out.after.push(fill(comments.column, filled));
      else if (comments.note !== undefined) note(comments.note);
    }
    const condition = check(r, db, t, c, sql.get(n)!, needed, note);
    if (condition !== undefined) {
      const named = () => quote(r, short(`ck_${t.name}_${n}`));
      if (k.check !== "in_table") out.after.push(`alter table ${table} add constraint ${named()} check (${condition})`);
      else line += `${k.check_named ? ` constraint ${named()}` : ""} check (${condition})`;
    }
    lines.push(line);
  }
  lines.push(...extra);
  if (pk.length > 0 && k.primary_key === "none") note("the primary key is not checked");
  else if (pk.length > 0 && !pkDone) lines.push(`primary key (${quoteAll(r, inDb(t, pk))})`);
  unique.forEach((u, i) => {
    const full = u.every((n) => pk.includes(n) || t.columns.some((c) => c.required && c.name === n));
    const names = quoteAll(r, inDb(t, u));
    if (k.unique === "none") note("no unique keys");
    else if (k.unique === "ok" || full) lines.push(`unique (${names})`);
    // nulls would count as equal
    else out.after.push(`create unique index ${quote(r, short(`uq_${t.name}_${i}`))} on ${table} (${names}) where ${inDb(t, u).map((n) => `${quote(r, n)} is not null`).join(" and ")}`);
  });
  index.forEach((x, i) => {
    if (k.index === "none") note("no indexes");
    else out.after.push(`create index ${quote(r, short(`ix_${t.name}_${i}`))} on ${table} (${quoteAll(r, inDb(t, x))})`);
  });
  foreignKeys.forEach((f, i) => {
    if (k.foreign_key === "none") return void note("no foreign keys");
    const to = places.get(f.table)!;
    let q = `foreign key (${quoteAll(r, inDb(t, f.columns))}) references ${fullName(r, to)} (${quoteAll(r, inDb(to, f.target))})`;
    for (const { key, known, says } of ACTIONS) {
      if (f[key] === "" || f[key] === "no action") continue;
      if (k[known].includes(dashed(f[key]))) q += ` ${says} ${f[key]}`;
      else note(`no ${says} ${f[key]}`);
    }
    if (k.foreign_key.startsWith("in_table")) lines.push(q);
    else out.foreignKeys.push(`alter table ${table} add ${k.foreign_key_named ? `constraint ${quote(r, short(`fk_${t.name}_${i}`))} ` : ""}${q}`);
  });
  let end = (r.after_table ?? "").replace("{key}", () => (pk.length === 0 ? "tuple()" : `(${quoteAll(r, inDb(t, pk))})`));
  if (t.description) {
    const filled = { table, table_text: tableText, schema_text: schemaText, text: textOf(r, t.description) };
    if (comments.in_table !== undefined) end += fill(comments.in_table, filled);
    else if (comments.table !== undefined) out.after.push(fill(comments.table, filled));
    else if (comments.note !== undefined) note(comments.note);
  }
  out.before.push(`create table ${table} (\n  ${lines.join(",\n  ")}\n)${end}`);
  out.notes = [...new Set(out.notes)].sort(compare);
  return out;
}

/** A table of a file, its columns in the order of the data. */
function tabOf(t: Table, name: string, r: Rules, dialect: string, schemas: boolean): Tab {
  const string = Type.parse("string")!;
  const notes: string[] = [];
  const columns = t.columns.map((c): Col => {
    const a = c.attrs;
    const label = c.name ?? `column_${a.get("index")}`;
    if (!c.type) notes.push(`${label}: no type: taken for a text`);
    const d = a.get("default");
    const ownType = ownTypeOf(a, dialect);
    return {
      name: label,
      sqlName: a.get("sql-name") ?? label,
      limits: c.limits,
      position: c.position ?? c.index ?? Infinity,
      type: c.type ?? string,
      attrs: a,
      ...(d !== undefined && { default: a.get("escape") === "backslash" ? unescape(d) : d }),
      choices: a.get("enum")?.split("|") ?? [],
      required: a.flag("required"),
      unsigned: a.flag("unsigned"),
      identity: a.flag("identity"),
      ...(ownType !== undefined && { ownType }),
      ...(t.read && a.flag("identity") && { start: nextNumber(t, c.position) }),
    };
  });
  for (let p = 0; p < (t.width ?? 0); p++) {
    if (t.columnAt(p)) continue;
    const cell = t.headerCells?.[p] || `column_${p}`;
    notes.push(`${cell}: not described: taken for a text`);
    columns.push({ name: cell, sqlName: cell, limits: new Map(), position: p, type: string, attrs: new Attrs(), choices: [], required: false, unsigned: false, identity: false });
  }
  columns.sort((a, b) => (a.position === b.position ? 0 : a.position - b.position));
  return {
    name,
    sqlName: t.keys.get("sql-name") ?? name,
    inSchema: schemas && r.schemas ? t.keys.get("schema") : undefined,
    schema: t.keys.get("schema"),
    description: t.keys.get("description"),
    primaryKey: t.primaryKey,
    unique: [...t.unique, ...columns.filter((c) => c.attrs.flag("unique")).map((c) => [c.name])],
    index: t.index,
    foreignKeys: t.foreignKeys.map((f) => ({ columns: f.columns, table: f.table, target: f.target, onDelete: (f.onDelete ?? "").replaceAll("-", " "), onUpdate: (f.onUpdate ?? "").replaceAll("-", " ") })),
    columns,
    notes,
  };
}

function nextNumber(t: Table, position: number | undefined): bigint {
  let last = 0n;
  for (const r of position === undefined ? [] : t.records) {
    const v = r[position!];
    if (typeof v !== "string" || !/^-?[0-9]+$/.test(v)) continue;
    const n = BigInt(v);
    if (n > last) last = n;
  }
  return last + 1n;
}

/** Is SQL written for this dialect meant for this target? `postgres-17` is for `postgres`, `postgres-17` and `postgres-17-1`. */
export function matches(written: string, target: string): boolean {
  const [a, b] = [written.split("-"), target.split("-")];
  return a.every((x, i) => i >= b.length || x === b[i]);
}

/** The type a column has of its own in a database: the closest version counts, then the shortest, then the last. */
function ownTypeOf(a: Attrs, target: string): string | undefined {
  let [found, parts, common]: [string | undefined, number, number] = [undefined, 0, 0];
  for (const k of a.keys()) {
    const dialect = dialectOfType(k);
    if (dialect === undefined || !matches(dialect, target)) continue;
    const n = dialect.split("-").length;
    const both = Math.min(n, target.split("-").length);
    if (found === undefined || both > common || (both === common && n <= parts)) [found, parts, common] = [trim(a.get(k)!, " "), n, both];
  }
  return found;
}

function checkTarget(dialect: string): void {
  if (!isDialect(dialect)) refuse(`${dialect} is no SQL dialect: write it like postgres or mysql-8-4`);
}

/** The SQL of a line, or of the script it names. */
function statement(doc: Doc, s: Sql): string {
  if (s.statement !== undefined) return s.statement;
  const raw = doc.open(s.reference!) ?? refuse(`line ${s.line}: the script ${s.reference} cannot be read`);
  return (utf8(withoutBom(raw)) ?? refuse(`line ${s.line}: the script ${s.reference} is not UTF-8`)).trim();
}

/**
 * The SQL written in the file for a database, in the order to run it: `sql-pre-data`, `sql-post-data`, then the queries
 * of `sql-dql`, which are no part of loading. `keyword`: only these lines. Scripts are read; nothing is run.
 */
export function sqlFor(doc: Doc, dialect: string, keyword?: "sql-pre-data" | "sql-post-data" | "sql-dql"): string[] {
  checkTarget(dialect);
  const kinds = keyword === undefined ? ["sql-pre-data", "sql-post-data", "sql-dql"] : [keyword];
  return kinds.flatMap((k) => doc.sql.filter((s) => s.keyword === k && matches(s.dialect, dialect)).map((s) => statement(doc, s)));
}

/**
 * Everything that makes the tables of a file in a database: `postgres`, `mysql`, or with a version, `postgres-17`.
 * Throws a {@link DdlError} when they cannot be made.
 */
export function script(doc: Doc, dialect: string, { schemas = false }: ScriptOptions = {}): Script {
  checkTarget(dialect);
  const r = rulesFor(dialect);
  const db = baseOf(dialect);
  const out: Script = { dialect, before: [], after: [], notes: [], order: [], schemas };
  const written = new Map<number, string[]>();
  const last: string[] = [];
  for (const s of doc.sql) {
    if (s.keyword === "sql-dql" || !matches(s.dialect, dialect)) continue;
    const sql = trimEnd(statement(doc, s), "; \n");
    if (s.keyword === "sql-post-data") last.push(sql);
    else if (s.table !== undefined && /^create\s+table\b/i.test(sql)) written.set(s.table, [...(written.get(s.table) ?? []), sql]);
    else out.before.push(sql);
  }
  const all: Tab[] = [];
  for (const t of doc.tables) {
    if (t.name !== undefined) all.push(tabOf(t, t.name, r, dialect, schemas));
    else if (!written.has(t.position)) refuse(`table ${t.position} has no name: write # table name=…`);
  }
  const position = (name: string) => doc.table(name)!.position;
  const made = new Set(all.map((t) => t.name).filter((n) => written.has(position(n))));
  const foreignKeys: string[] = [];
  const places = new Map(all.map((t) => [t.name, t]));
  const there = new Set<string>();
  const madeSchemas = new Set<string>();
  for (const t of ordered(all, r, made)) {
    out.order.push(t.name);
    const own = written.get(position(t.name));
    if (own) {
      written.delete(position(t.name));
      out.before.push(...own);
      out.notes.push(`${t.name}: made by the SQL in the file`);
      continue;
    }
    const place = JSON.stringify([t.inSchema, t.sqlName]);
    if (there.has(place)) refuse(`two tables are called ${t.sqlName} in the database${schemas || t.schema === undefined ? "" : "; they may be in different schemas: ask for schemas"}`);
    there.add(place);
    if (t.inSchema !== undefined && !madeSchemas.has(t.inSchema)) {
      madeSchemas.add(t.inSchema);
      const { create: sql, note } = r.schemas!;
      if (sql !== undefined) out.before.push(fill(sql, { schema: quote(r, t.inSchema), schema_text: textOf(r, t.inSchema), schema_name_text: textOf(r, quote(r, t.inSchema)) }));
      if (note !== undefined) out.notes.push(`${t.inSchema}: ${note}`);
    }
    const c = create(t, db, r, places);
    out.before.push(...c.before);
    out.after.push(...c.after);
    foreignKeys.push(...c.foreignKeys);
    out.notes.push(...c.notes.map((n) => `${t.name}: ${n}`));
  }
  out.before.push(...[...written.values()].flat()); // tables without a name
  out.after.push(...foreignKeys, ...last);
  out.notes.push(...(r.warnings ?? []));
  return out;
}

/** Records, and bytes, of one INSERT. */
const ROWS = 500;
const SIZE = 500_000;

/**
 * All the SQL that makes the tables and fills them, in the order to run it: one statement at a time, without the
 * semicolon. A script of the file comes as one, with several statements in it.
 */
export function* statements(doc: Doc, script: Script): Generator<string> {
  const r = rulesFor(script.dialect);
  const db = baseOf(script.dialect);
  const unnamed = doc.tables.find((t) => !t.name); // the SQL of the file makes it, but under which name
  if (unnamed) refuse(`the data of table ${unnamed.position} has nowhere to go: write # table name=…`);
  if (db === "mysql" || db === "mariadb") {
    // moments are written in UTC without saying so; a 0 stays a 0 in a numbered column; 0000-00-00 comes back as it was
    yield "set time_zone = '+00:00'";
    yield "set sql_mode = 'STRICT_ALL_TABLES,NO_AUTO_VALUE_ON_ZERO'";
  }
  yield* script.before;
  for (const n of script.order) {
    const t = doc.table(n);
    if (!t) continue;
    if (!t.read) refuse(`${n}: the data in ${t.reference} cannot be read`);
    if (t.records.length === 0) continue;
    const tab = tabOf(t, n, r, script.dialect, script.schemas);
    const columns = tab.columns.filter((c) => c.position < (t.width ?? 0));
    const table = fullName(r, tab);
    const around = (all: string[] = []) => (columns.some((c) => c.identity) ? all.filter((q) => q.includes("identity_insert")).map((q) => fill(q, { table })) : []);
    yield* around(r.identity.before_data);
    const head = `insert into ${table} (${quoteAll(r, columns.map((c) => c.sqlName))}) values\n`;
    for (const group of r.keys.foreign_key === "in_table, target first" ? levels(t) : [t.records]) {
      let rows: string[] = [];
      let size = byteLength(head);
      for (const record of group) {
        const row = `(${columns.map((c) => literalOrNull(r, record[c.position]!, c, db)).join(", ")})`;
        const length = byteLength(row);
        if (rows.length === ROWS || (rows.length > 0 && size + length > SIZE)) {
          yield head + rows.join(",\n");
          rows = [];
          size = byteLength(head);
        }
        size += length + (rows.length > 0 ? 2 : 0);
        rows.push(row);
      }
      yield head + rows.join(",\n");
    }
    yield* around(r.identity.after_data);
  }
  yield* script.after;
}

const literalOrNull = (r: Rules, v: string | null, c: Col, db: string): string => (v === null ? "NULL" : literal(r, v, c, c.type, db));

/** The records in groups: those that refer to records of the same table come in a later group than these. */
function levels(t: Table): Row[][] {
  const links = t.foreignKeys.filter((f) => f.table === t.name).flatMap((f) => {
    const [from, to] = [t.positions(f.columns), t.positions(f.target)];
    return from && to ? [{ from, to }] : [];
  });
  const key = (r: Row, at: number[]) => at.map((p) => (r[p] === null ? "\0" : `${r[p]}\0 `)).join("");
  const out: Row[][] = [];
  let left = t.records;
  while (links.length > 0 && left.length > 0) {
    const there = links.map(({ to }) => new Set(left.map((r) => key(r, to))));
    const waits = left.map((r) => links.some(({ from }, i) => from.every((p) => r[p] !== null) && there[i]!.has(key(r, from))));
    const ready = left.filter((_, i) => !waits[i]);
    if (ready.length === 0) break; // a circle: the database will say so
    out.push(ready);
    left = left.filter((_, i) => waits[i]);
  }
  return left.length > 0 ? [...out, left] : out;
}
