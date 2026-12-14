import type { Filter, Metadata, MetadataValue } from './types.js';

type Scalar = string | number | boolean;

function valueMatches(actual: MetadataValue | undefined, expected: Scalar): boolean {
  if (actual === undefined) return false;
  if (Array.isArray(actual)) return (actual as Scalar[]).includes(expected);
  return actual === expected;
}

/**
 * Reference implementation of `Filter` semantics (see the `Filter` docs).
 * Adapters that filter in application code can use it directly; DB adapters
 * must translate it to the same behaviour.
 */
export function matchesFilter(metadata: Metadata, filter: Filter | undefined): boolean {
  if (!filter) return true;
  for (const [key, expected] of Object.entries(filter.must ?? {})) {
    const actual = metadata[key];
    const ok = Array.isArray(expected)
      ? expected.some((e) => valueMatches(actual, e))
      : valueMatches(actual, expected);
    if (!ok) return false;
  }
  for (const [key, forbidden] of Object.entries(filter.mustNot ?? {})) {
    if (valueMatches(metadata[key], forbidden)) return false;
  }
  return true;
}

/** Combine filters with AND. A key present in both `must`s must satisfy both. */
export function mergeFilters(...filters: (Filter | undefined)[]): Filter | undefined {
  const present = filters.filter((f): f is Filter => !!f);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const must: NonNullable<Filter['must']> = {};
  const mustNot: NonNullable<Filter['mustNot']> = {};
  for (const f of present) {
    for (const [k, v] of Object.entries(f.must ?? {})) {
      if (!(k in must)) {
        must[k] = v;
        continue;
      }
      // Intersect: both constraints must hold for the same key.
      const a = toArray(must[k]!);
      const b = toArray(v);
      const both = a.filter((x) => b.includes(x));
      // An empty intersection can never match; keep an impossible marker value.
      must[k] = both.length === 1 ? both[0]! : both.length === 0 ? [] : (both as Array<string | number>);
    }
    Object.assign(mustNot, f.mustNot);
  }
  return {
    ...(Object.keys(must).length ? { must } : {}),
    ...(Object.keys(mustNot).length ? { mustNot } : {}),
  };
}

function toArray(v: Scalar | Array<string | number>): Scalar[] {
  return Array.isArray(v) ? v : [v];
}
