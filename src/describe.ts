import { WriteError } from "./errors.ts";
import { csvRecords } from "./parse.ts";
import { bytesOf, type Data } from "./reader.ts";
import { ReadError } from "./errors.ts";
import { count, decodeAs, trim } from "./text.ts";
import { Attrs } from "./attrs.ts";
import { Type } from "./types.ts";
import { CORE, fits, own } from "./vocab.ts";
import { token } from "./write.ts";

const TYPES = ["int", "long", "decimal", "double", "boolean", "date", "datetime", "datetimetz", "time", "uuid"];

/** What stands for a missing value in many exports. Taken for one only when all the other values are of one type. */
const NULLS = ["NULL", "null", "NA", "N/A", "\\N", "NaN", "None", "-"];

/** Characters that the delimiter is guessed from. */
const SAMPLE = 1 << 16;

/** A valid name for a column or a table called `name`, not one of `used`; adds it there. */
export function identifier(name: string, used: Set<string>): string {
  let n = name;
  if (!fits("identifier", n)) {
    n = trim(name.normalize("NFKD").replace(/[^\0-\x7f]/gu, "").replace(/[^A-Za-z0-9_]+/g, "_"), "_");
    if (n === "") n = `column_${used.size}`;
    else if (/^[0-9]/.test(n)) n = `column_${n}`;
  }
  let out = n;
  for (let i = 2; used.has(out); i++) out = `${n}_${i}`;
  used.add(out);
  return out;
}

/** The delimiter that gives the most fields, the same number in every record of the beginning. */
function guessDelim(text: string): string {
  let head = text;
  if (count(text) > SAMPLE) {
    head = [...text.slice(0, 2 * SAMPLE)].slice(0, SAMPLE).join("");
    head = head.slice(0, head.lastIndexOf("\n") + 1) || head;
  }
  let best: [string, number] = ["comma", 1];
  for (const [name, d] of Object.entries(CORE.names.delim)) {
    const widths = new Set<number>();
    try {
      for (const [, fields] of csvRecords(head, d, '"')) widths.add(fields.length);
    } catch (e) {
      if (!(e instanceof ReadError)) throw e;
      continue; // not quoted like this
    }
    const [w = 0] = widths;
    if (widths.size === 1 && w > best[1]) best = [name, w];
  }
  return best[0];
}

/** Type and null marker; undefined when there is nothing to say. */
function infer(values: string[]): [string?, string?] {
  const some = new Set(values);
  some.delete("");
  if (some.size === 0) return [];
  const none = new Attrs();
  for (const marker of [undefined, ...NULLS.filter((m) => some.has(m))]) {
    const left = [...some].filter((v) => v !== marker);
    if (left.length === 0) continue;
    if (left.some((v) => /^-?0[0-9]/.test(v) && !/[-:T]/.test(v.slice(1)))) break; // codes with leading zeros are not numbers
    for (const t of TYPES) {
      if (t === "boolean" && left.every((v) => v === "0" || v === "1")) continue;
      const type = Type.parse(t)!;
      if (left.every((v) => type.fits(none, v))) return [t, marker];
    }
  }
  return ["string"];
}

export interface DescribeOptions {
  /** A label of the WHATWG Encoding Standard; UTF-8 when it is not given. */
  encoding?: string;
  /** A character, or `comma`, `tab`, `semicolon`, `pipe`; guessed when it is not given. */
  delim?: string;
}

/**
 * The text of a `.txtab` for a CSV file next to it, called `fileName`: the columns, their types, the number of records.
 * Throws a {@link WriteError} when the file cannot be read as a table.
 */
export function describe(data: Data, fileName: string, options: DescribeOptions = {}): string {
  const refuse = (why: string): never => {
    throw new WriteError(why);
  };
  const label = options.encoding ?? "utf-8";
  const found = decodeAs(bytesOf(data), label) ?? refuse(`the encoding ${label} is not known`);
  const text = found.text ?? refuse(`not ${label}: name the encoding`);
  const delim = options.delim ?? guessDelim(text);
  if (!fits("delim", delim)) refuse(`${delim} is no delimiter`);
  let records: [number, string[]][] = [];
  try {
    records = [...csvRecords(text, own(CORE.names.delim, delim) ?? delim, '"')];
  } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    refuse(e.message);
  }
  const [first, ...rows] = records;
  const header = first?.[1] ?? refuse("the file is empty");
  const wrong = rows.find(([, r]) => r.length !== header.length);
  if (wrong) refuse(`line ${wrong[0]} has ${wrong[1].length} fields, the header row has ${header.length}`);
  if (new Set(header).size !== header.length) refuse("two columns have the same header");
  const line = (keyword: string, keys: [string, string | undefined][]) =>
    `# ${[keyword, ...keys.flatMap(([k, v]) => (v === undefined ? [] : [token(k, v)]))].join(" ")}\n`;
  const isUtf8 = found.marked || CORE.kinds.encoding!.utf8_labels!.includes(label.trim().toLowerCase());
  const used = new Set<string>();
  return [
    "# texttables=1\n",
    line("table", [
      ["name", identifier(fileName.replace(/\.[^.]*$/, ""), new Set())],
      ["reference", fileName],
      ["delim", delim],
      ["encoding", isUtf8 ? undefined : label],
      ["rows", String(rows.length)],
    ]),
    ...header.map((h, i) => {
      const name = identifier(h, used);
      const [type, marker] = infer(rows.map(([, r]) => r[i]!));
      return line("column", [["name", name], ["title", h === name ? undefined : h], ["type", type], ["null", marker]]);
    }),
  ].join("");
}
