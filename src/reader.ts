import { commentFits, description, isOurs, openArchive, storage } from "./archive.ts";
import { type Diagnostic, fail, ReadError } from "./errors.ts";
import { apply } from "./ext.ts";
import { type Files, filesOf, type FilesInit } from "./files.ts";
import { Doc } from "./model.ts";
import { parseCore } from "./parse.ts";
import { encode, startsWith, utf8, withoutBom } from "./text.ts";
import { EXTENSIONS, type ExtensionName } from "./vocab.ts";

/** The bytes of a file; a text stands for its bytes in UTF-8. */
export type Data = Uint8Array | ArrayBuffer | string;

export interface ReadOptions {
  /** Where the files are that the document refers to; without it they are reported as not found. */
  files?: FilesInit;
  /** Only these extensions, all of them when not given; keys and lines of the others are reported as unknown. */
  extensions?: readonly ExtensionName[];
}

export const bytesOf = (data: Data): Uint8Array => (typeof data === "string" ? encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data));

function read(data: Uint8Array, files: Files, names: readonly ExtensionName[] = EXTENSIONS): Doc {
  const doc = parseCore(data, files, names);
  if (!doc.ok) return doc;
  if (names.includes("archive")) {
    for (const t of doc.tables) for (let n = storage(t.keys).wrong; n > 0; n--) doc.report("storage-invalid", t.line, t.label);
  }
  apply(doc, names);
  return doc;
}

/** Reads the bytes of a `.txtab`. It never throws for a bad file: see {@link Doc.recognized}, {@link Doc.error} and {@link Doc.diagnostics}. */
export function parse(data: Data, options: ReadOptions = {}): Doc {
  return read(bytesOf(data), filesOf(options.files), options.extensions);
}

/** Reads the bytes of a `.txtab.zip`. The files it refers to are those in the archive. */
export function parseArchive(data: Uint8Array | ArrayBuffer, options: Pick<ReadOptions, "extensions"> = {}): Doc {
  try {
    const { files, main, comment } = openArchive(bytesOf(data));
    const doc = read(main, files, options.extensions);
    if (doc.ok && isOurs(comment) && !commentFits(comment, main)) doc.report("archive-comment-mismatch");
    return doc;
  } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    const doc = new Doc();
    doc.error = e.diagnostic as Diagnostic;
    doc.diagnostics.push(doc.error);
    return doc;
  }
}

/**
 * The description of a `.txtab` or a `.txtab.zip` without the data, as it is written; undefined when it is not a Text
 * Tables file. The data is not checked. Throws a {@link ReadError} when the file cannot be read.
 */
export function peek(data: Data): string | undefined {
  let main = bytesOf(data);
  if (startsWith(main, [0x50, 0x4b])) {
    const a = openArchive(main);
    if (isOurs(withoutBom(a.comment))) return new TextDecoder().decode(a.comment);
    main = a.main;
  }
  main = withoutBom(main);
  if (!isOurs(main)) return undefined;
  const text = utf8(main) ?? fail("encoding-invalid-bytes");
  return description(text).map((s) => `${s}\n`).join("");
}
