// A description as a page of Markdown: what the tables hold, for people.

import type { Attrs } from "./attrs.ts";
import type { Column, Doc, Note, Table } from "./model.ts";
import { hasSpaceAtAnEnd, words } from "./text.ts";
import { own } from "./vocab.ts";

const META: Record<string, string> = {
  source: "Source",
  comment: "About",
  grain: "One row is",
  "as-of": "As of",
  exported: "Exported",
  created: "Written",
  author: "Author",
  license: "License",
  tool: "Tool",
  tags: "Tags",
};

/** A text from the file, so that Markdown and HTML show it as it is. */
const text = (s: string): string => words(s.replace(/[\\`*_[\]<>|#]/g, "\\$&").replaceAll("&", "&amp;")).join(" ");

/** A value or a name in a code span. */
function code(s: string): string {
  s = s.replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("|", "\\|");
  let fence = "`";
  while (s.includes(fence)) fence += "`";
  return s === "" || s.includes("`") || hasSpaceAtAnEnd(s) ? `${fence} ${s} ${fence}` : `\`${s}\``;
}

const codes = (all: readonly string[]): string => all.map(code).join(", ");

/** A table without the columns that are empty everywhere. */
function grid(head: string[], rows: string[][]): string[] {
  const keep = head.map((_, i) => i).filter((i) => rows.some((r) => r[i] !== ""));
  const line = (cells: string[]) => `| ${keep.map((i) => cells[i]).join(" | ")} |`;
  return [line(head), `|${" --- |".repeat(keep.length)}`, ...rows.map(line), ""];
}

/** A list, with an empty line after it. */
const closed = (list: string[]): string[] => (list.length > 0 ? [...list, ""] : []);

const meta = (all: Map<string, string>): string[] => closed([...all].map(([k, v]) => `- ${own(META, k) ?? text(k)}${v && `: ${text(v)}`}`));

function notes(found: Note[], primaryKey: readonly string[]): string[] {
  return closed(
    found.map((n) => {
      const at: string[] = [];
      const key = n.keys.all("key");
      if (key.length > 0) at.push(key.map((v, i) => `${code(primaryKey[i] ?? "")} = ${code(v)}`).join(", "));
      else if (n.row !== undefined) at.push(`record ${n.row + 1}`);
      if (n.col !== undefined) at.push(code(n.col));
      const by = ["author", "created"].flatMap((k) => n.keys.get(k) || []).map(text).join(", ");
      return `- ${at.join(", ")}${at.length > 0 ? ": " : ""}${text(n.text)}${by && ` (${by})`}`;
    }),
  );
}

const LIMITS = [["min", "from"], ["max", "to"], ["len-min", "length from"], ["len-max", "length to"], ["pattern", "matches"], ["default", "default"], ["default-by", "default"], ["codelist", "codes of"], ["references", "refers to"]] as const;

/** What the values of a column may be. */
function rules(a: Attrs, isKey: boolean): string {
  const out: string[] = [];
  if (isKey) out.push("primary key");
  else if (a.flag("required")) out.push("required");
  if (a.flag("unique")) out.push("unique");
  if (a.flag("identity")) out.push("numbered by the database");
  const list = a.get("enum");
  if (list !== undefined) out.push(`one of ${codes(list.split("|"))}`);
  for (const [k, says] of LIMITS) {
    const v = a.get(k);
    if (v !== undefined) out.push(`${says} ${code(v)}`);
  }
  return out.join(", ");
}

function row(t: Table, c: Column): string[] {
  const type = c.get("type");
  const unit = c.get("unit") ?? "";
  return [
    code(c.label),
    text(c.get("title") ?? ""),
    type === undefined ? "" : code(type + (c.attrs.flag("unsigned") ? " unsigned" : "")),
    unit.startsWith("@") ? `see ${code(unit.slice(1))}` : text(unit),
    rules(c.attrs, c.name !== undefined && t.primaryKey.includes(c.name)),
    text(c.get("description") ?? ""),
  ];
}

function table(doc: Doc, t: Table): string[] {
  const out = [`## ${text(t.label)}`, ""];
  const about = t.keys.get("description");
  if (about) out.push(text(about), "");
  if (!t.implicit) out.push(...meta(t.meta)); // else it is the file's, and is there already
  const count = t.read ? t.records.length : t.rows;
  const facts = count === undefined ? [] : [`${count} ${count === 1 ? "record" : "records"}`];
  if (t.reference !== undefined) facts.push(`in ${code(t.reference)}`);
  if (facts.length > 0) out.push(`${facts.join(", ")}.`, "");
  const rows = t.columns.map((c): [number, string[]] => [c.position ?? c.index ?? Infinity, row(t, c)]);
  t.headerCells?.forEach((h, p) => {
    if (!t.columnAt(p)) rows.push([p, [code(h || `column ${p}`), "", "", "", "", ""]]);
  });
  rows.sort(([a], [b]) => (a === b ? 0 : a - b));
  if (rows.length > 0) out.push(...grid(["Column", "Title", "Type", "Unit", "Values", "Description"], rows.map(([, r]) => r)));
  for (const [col, labels] of t.labels) {
    out.push(`Values of ${code(col)}:`, "", ...grid(["Value", "Meaning"], [...labels].map(([v, x]) => [code(v), text(x)])));
  }
  const keys = t.primaryKey.length > 0 ? [`- Primary key: ${codes(t.primaryKey)}`] : [];
  keys.push(...t.unique.map((u) => `- Unique: ${codes(u)}`));
  keys.push(...t.foreignKeys.map((f) => `- ${codes(f.columns)} → ${code(f.table)} (${codes(f.target)})${f.onDelete === undefined ? "" : `, on delete: ${f.onDelete}`}${f.onUpdate === undefined ? "" : `, on update: ${f.onUpdate}`}`));
  out.push(...closed(keys));
  const mine = notes(doc.notes.filter((n) => n.table === t.position), t.primaryKey);
  if (mine.length > 0) out.push("### Notes", "", ...mine);
  return [...out, ...queries(doc, t.position, "###")];
}

function queries(doc: Doc, position: number | undefined, level: string): string[] {
  const out: string[] = [];
  for (const s of doc.sql) {
    if (s.table !== position || s.keyword !== "sql-dql") continue;
    const body = s.statement ?? `-- see ${s.reference}`;
    const fence = body.includes("```") ? "````" : "```";
    out.push(`${fence}sql`, `-- ${s.dialect}`, body, fence, "");
  }
  return out.length > 0 ? [`${level} Queries`, "", ...out] : [];
}

/** The description of a file that was read, as a page of Markdown. */
export function markdown(doc: Doc, title: string): string {
  const own = notes(doc.notes.filter((n) => n.table === undefined), []);
  const out = [`# ${text(title)}`, "", ...meta(doc.meta), ...own, ...queries(doc, undefined, "##"), ...doc.tables.flatMap((t) => table(doc, t))];
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}
