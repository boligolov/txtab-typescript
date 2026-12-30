// The vocabularies of the specification: core.json and extensions.json.

import coreData from "./data/core.ts";
import extensionsData from "./data/extensions.ts";
import { count } from "./text.ts";
import { Type } from "./types.ts";

export interface Kind {
  one_of?: string[];
  pattern?: string;
  ordered?: boolean;
  base_names?: string;
  names?: string;
  max_chars?: number;
  excluded_chars?: string[];
  unsafe_patterns?: string[];
  utf8_labels?: string[];
}

export interface Key {
  kind: string;
  list?: boolean;
  invalid?: string;
  unsafe?: string;
  only_with?: string;
  excludes?: string[];
  default?: string;
  types?: string[];
  not_less_than?: string;
}

export interface Line {
  unknown_key?: string;
  misplaced_keys?: string[];
  keys?: Record<string, Key>;
  /** Keys that end with a SQL dialect, by what is before it. */
  dialect_keys?: Record<string, Key>;
}

export interface TypeDef {
  pattern?: string;
  params?: string[];
  min?: string;
  max?: string;
  unsigned_max?: string;
  empty?: boolean;
  true?: string[];
  false?: string[];
}

interface Code {
  severity: "FAIL" | "WARN" | null;
  verify?: string;
}

interface Data {
  delim: string;
  quote: string;
}

interface Core {
  file: { recognized_by: string; keyword_pattern: string; custom_prefix: string };
  native: Data & { delim_suspects: string[] };
  described: Data;
  names: { delim: Record<string, string>; quote: Record<string, string | null>; escape: Record<string, Record<string, string>> };
  kinds: Record<string, Kind>;
  lines: Record<string, Line>;
  types: Record<string, TypeDef>;
  type_params: Record<string, { min: number; max?: number; not_above?: string; default?: number }>;
  sql: { dialects: Record<string, unknown>; dialect_pattern: string; script_key: string };
  codes: Record<string, Code>;
}

export interface Aggregate {
  types?: string[];
  result: string;
}

interface Extension {
  kinds: Record<string, Kind>;
  tokens?: Record<string, { part: string; pattern: string }>;
  table?: Record<string, Key>;
  column?: Record<string, Key>;
  lines?: Record<string, Line & { known?: Record<string, Aggregate> }>;
  codes: Record<string, Code>;
}

export const CORE = coreData as Core;
export const EXT = (extensionsData as { extensions: Record<string, Extension> }).extensions;
export const AGGREGATES = EXT.analytics!.lines!["agg-*"]!.known!;

/** The extensions of the specification. */
export const EXTENSIONS = ["constraints", "formats", "analytics", "sizes", "links", "archive"] as const;
export type ExtensionName = (typeof EXTENSIONS)[number];

/** A value of an object of a vocabulary; not what every object has, such as `constructor`. */
export const own = <T>(all: Record<string, T> | undefined, key: string): T | undefined => (all && Object.hasOwn(all, key) ? all[key] : undefined);

const seen = new Map<string, RegExp>();

/** A pattern of a vocabulary as a regular expression for the whole string. */
export function regex(pattern: string): RegExp {
  let r = seen.get(pattern);
  if (!r) seen.set(pattern, (r = new RegExp(`^(?:${pattern})$`, "su")));
  return r;
}

/** A pattern of a file, which has to match the whole string; undefined when it is no regular expression. */
export function whole(pattern: string): RegExp | undefined {
  const text = plainEscapes(pattern);
  try {
    new RegExp(text, "u"); // on its own first: "a)(b" is wrong, "(?:a)(b)" is not
    return new RegExp(`^(?:${text})$`, "u");
  } catch {
    return undefined;
  }
}

/** `\:` stands for `:` in other languages, and is refused with the flag u; `\-` is allowed only between brackets. */
function plainEscapes(pattern: string): string {
  let out = "";
  let inside = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") {
      const next = pattern[++i] ?? "";
      out += /[ !"#%&',:;<=>@_`~]/.test(next) || (next === "-" && !inside) ? next : c + next;
      continue;
    }
    if (c === "[") inside = true;
    else if (c === "]") inside = false;
    out += c;
  }
  return out;
}

export function codeOf(code: string): Code {
  const found = own(CORE.codes, code) ?? Object.values(EXT).find((x) => own(x.codes, code))?.codes[code];
  if (!found) throw new Error(`${code} is no code of the specification`);
  return found;
}

/** Is it written like a SQL dialect? It may be one that is not known. */
export const isDialect = (s: string): boolean => regex(CORE.sql.dialect_pattern).test(s);

/** What core.json says about a key of a line. */
export function keyDef(line: string, key: string): Key | undefined {
  const { keys, dialect_keys: more = {} } = CORE.lines[line]!;
  return own(keys, key) ?? Object.entries(more).find(([start]) => key.startsWith(start) && isDialect(key.slice(start.length)))?.[1];
}

/** The dialect at the end of a key such as `sql-type-postgres-17`. */
export function dialectOfType(key: string): string | undefined {
  const dialect = key.startsWith("sql-type-") ? key.slice(9) : "";
  return isDialect(dialect) ? dialect : undefined;
}

export const isList = (line: string, key: string): boolean => keyDef(line, key)?.list === true;
export const isCustom = (key: string): boolean => key.startsWith(CORE.file.custom_prefix);

/** A number that the kind uint allows. */
export const uint = (v: string): number => Number(v);

/** "0-99" as numbers. */
export function range(v: string): [number, number] {
  const [a, b] = v.split("-");
  return [Number(a), Number(b)];
}

const NAMES = new Map<string, object>([["/names/delim", CORE.names.delim], ["/names/quote", CORE.names.quote], ["/names/escape", CORE.names.escape]]);

function kindFits(k: Kind, v: string): boolean {
  if (k.one_of) return k.one_of.includes(v);
  if (k.pattern !== undefined && !regex(k.pattern).test(v)) return false;
  if (k.ordered) {
    const [first, last] = range(v);
    return first <= last;
  }
  if (k.base_names !== undefined) return Type.parse(v) !== undefined;
  if (k.names !== undefined) {
    if (Object.hasOwn(NAMES.get(k.names)!, v)) return true;
    return v !== "" && count(v) <= (k.max_chars ?? 0) && !k.excluded_chars?.some((c) => v.includes(c));
  }
  return true;
}

/** Is `v` a value of this kind? */
export const fits = (kind: string, v: string): boolean => kindFits(CORE.kinds[kind]!, v);

/** The same for a kind that an extension may have added. */
export const fitsExt = (ext: ExtensionName, kind: string, v: string): boolean => kindFits(own(EXT[ext]!.kinds, kind) ?? CORE.kinds[kind]!, v);
