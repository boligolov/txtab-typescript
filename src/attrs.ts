/** A value of a key: `true` is 1; `false`, null and undefined leave the key out; a list repeats it. */
export type KeyValue = string | number | bigint | boolean | null | undefined | readonly string[];

/** Keys and values, as an object, pairs or {@link Attrs}: `{ name: "id", type: "long", required: true }`. */
export type Keys = Attrs | Iterable<readonly [string, KeyValue]> | { readonly [key: string]: KeyValue };

export const valuesOf = (v: KeyValue): string[] =>
  v === null || v === undefined || v === false ? [] : v === true ? ["1"] : typeof v === "object" ? [...v] : [String(v)];

export function pairsOf(keys: Keys): [string, string[]][] {
  if (keys instanceof Attrs) return [...keys].map(([k, all]) => [k, [...all]]);
  const all = Symbol.iterator in keys ? [...(keys as Iterable<readonly [string, KeyValue]>)] : Object.entries(keys);
  return all.map(([k, v]) => [k, valuesOf(v)]);
}

/**
 * The keys of a system line as they are written, in their order: `name=amount null=NA null=-`.
 *
 * A key that may be repeated (`null`, `true`, `false`, `sql-type`) has all its values, any other has one.
 */
export class Attrs {
  readonly #map = new Map<string, string[]>();

  constructor(keys: Keys = []) {
    for (const [k, all] of pairsOf(keys)) if (all.length > 0) this.#map.set(k, all);
  }

  /** The value of a key; the last one, when it has several. */
  get(key: string): string | undefined {
    return this.#map.get(key)?.at(-1);
  }

  /** All values of a key that may be repeated. */
  all(key: string): readonly string[] {
    return this.#map.get(key) ?? [];
  }

  has(key: string): boolean {
    return this.#map.has(key);
  }

  /** Is a flag such as `required` set to 1? */
  flag(key: string): boolean {
    return this.get(key) === "1";
  }

  /** Replaces the values of a key; a new key goes to the end. */
  set(key: string, ...values: string[]): this {
    this.#map.set(key, values);
    return this;
  }

  /** Adds one more value to a key. */
  push(key: string, value: string): this {
    const all = this.#map.get(key);
    if (all) all.push(value);
    else this.#map.set(key, [value]);
    return this;
  }

  delete(key: string): boolean {
    return this.#map.delete(key);
  }

  get size(): number {
    return this.#map.size;
  }

  keys(): IterableIterator<string> {
    return this.#map.keys();
  }

  [Symbol.iterator](): IterableIterator<[string, readonly string[]]> {
    return this.#map.entries();
  }

  /** `{ name: "amount", null: ["NA", "-"] }`: a text, or a list when a key has several values. */
  toJSON(): Record<string, string | string[]> {
    return Object.fromEntries([...this.#map].map(([k, all]) => [k, all.length === 1 ? all[0]! : [...all]]));
  }
}
