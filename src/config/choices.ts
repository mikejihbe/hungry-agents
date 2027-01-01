import { isDeepStrictEqual } from "node:util";

interface Provenance {
  fields: Map<string, { original: unknown; baseline: unknown }>;
  extra: Record<string, unknown>;
}

const provenance = new WeakMap<object, Provenance>();

export function configChoices(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(configChoices);
  if (typeof value !== "object" || value === null) return value;
  const tracked = provenance.get(value);
  const entries = Object.entries(value).flatMap(([key, current]) => {
    const patch = configChoices(current);
    const field = tracked?.fields.get(key);
    const saved = field && isDeepStrictEqual(patch, field.baseline) ? field.original : patch;
    return saved == null ? [] : [[key, saved]];
  });
  return { ...tracked?.extra, ...Object.fromEntries(entries) };
}

/** Reads and spreads see resolved values. Assigning a field pins it, even at its current default. */
export function withConfigChoices<T extends object>(value: T, raw: Record<string, unknown>): T {
  const fields: Provenance["fields"] = new Map();
  const extra = Object.fromEntries(Object.entries(raw).filter(([key]) => !Object.hasOwn(value, key)));
  for (const [key, current] of Object.entries(value)) {
    const original = raw[key];
    // Explicit containers are serialized from their children, which have their own provenance.
    if (original !== undefined && current !== null && typeof current === "object") continue;
    fields.set(key, { original, baseline: configChoices(current) });
    Object.defineProperty(value, key, {
      enumerable: true,
      configurable: true,
      get: () => current,
      set(next: unknown) {
        fields.delete(key);
        Object.defineProperty(value, key, { value: next, writable: true, enumerable: true, configurable: true });
      },
    });
  }
  provenance.set(value, { fields, extra });
  return value;
}

export function hasConfigChoice(value: object, key: string): boolean {
  return Object.hasOwn(configChoices(value) as object, key);
}
