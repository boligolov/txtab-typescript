/** Where the files are that a `.txtab` refers to with `reference=`. Paths have `/` between segments and no `.` or `..`. */
export interface Files {
  /** The bytes of a file; undefined when there is none or it cannot be read. */
  read(path: string): Uint8Array | undefined;
  /** The files below a directory (`""` is the top one), relative to it. Only a table stored by column needs it. */
  list?(directory: string): string[];
}

/** Files, or an object or a Map with their bytes or texts by path: `{ "data/orders.csv": bytes }`. */
export type FilesInit = Files | ReadonlyMap<string, Uint8Array | string> | { readonly [path: string]: Uint8Array | string };

const encoder = new TextEncoder();

/** `a/../b.csv` is `b.csv`, whether or not `a` exists. */
export function resolve(reference: string): string {
  const out: string[] = [];
  for (const s of reference.split("/")) {
    if (s === "..") out.pop();
    else if (s !== "" && s !== ".") out.push(s);
  }
  return out.join("/");
}

/** The names below a directory, relative to it. */
export function below(names: Iterable<string>, directory: string): string[] {
  const prefix = directory === "" ? "" : `${directory}/`;
  return [...names].filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
}

export function filesOf(init: FilesInit | undefined): Files {
  if (init === undefined) return { read: () => undefined };
  if (typeof (init as Files).read === "function") return init as Files;
  const all = new Map<string, Uint8Array | string>();
  for (const [path, data] of init instanceof Map ? init : Object.entries(init)) all.set(resolve(path), data);
  return {
    read(path) {
      const data = all.get(path);
      return typeof data === "string" ? encoder.encode(data) : data;
    },
    list: (directory) => below(all.keys(), directory),
  };
}

export const open = (files: Files, reference: string): Uint8Array | undefined => (reference.endsWith("/") ? undefined : files.read(resolve(reference)));
