import { mirror, same, UNCACHEABLE } from "./session-state-storage.js";

const plain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "toJSON");
};

/** Assign an own enumerable data property, also for the key "__proto__". */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

/** Mutable deep copy of JSON-shaped ledger data, ~8x faster than structuredClone for
 * plain objects/arrays. Frozen subtrees (immutable host-owned evidence) and anything
 * that is not plain JSON keep their exact previous treatment. */
export function cloneJson<T>(value: T, shareFrozen = false): T {
  if (value === null || typeof value !== "object") return value;
  if (shareFrozen && Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return structuredClone(value);
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) copy[i] = cloneJson(value[i], shareFrozen);
    return copy as T;
  }
  if (!plain(value)) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = cloneJson((value as Record<string, unknown>)[key], shareFrozen);
    // An own "__proto__" key (legal in JSON tool input) must stay a data property,
    // never become a prototype assignment.
    setOwn(copy, key, item);
  }
  return copy as T;
}

/** Per-slot encoding cache: a value structurally proven unchanged since it was last
 * encoded reuses its JSON bytes' size and SHA-256 instead of re-serialising and
 * re-hashing. Any doubt (class instances, toJSON, cycles) re-encodes. It never
 * changes what is published, only what it costs. */
export class RowEncodingCache<E> {
  private slots = new Map<string, { mirror: unknown; entry: E }>();
  private used = new Set<string>();
  lookup(slot: string, value: unknown): E | undefined {
    this.used.add(slot);
    const cached = this.slots.get(slot);
    return cached && same(cached.mirror, value) ? cached.entry : undefined;
  }
  store(slot: string, value: unknown, entry: E): void {
    this.used.add(slot);
    try { this.slots.set(slot, { mirror: mirror(value), entry }); }
    catch (error) { if (error !== UNCACHEABLE) throw error; this.slots.delete(slot); }
  }
  /** Forget slots not looked up since the previous sweep (removed rows). */
  sweep(): void {
    for (const slot of this.slots.keys()) if (!this.used.has(slot)) this.slots.delete(slot);
    this.used.clear();
  }
}
