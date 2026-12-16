import { RagError } from './errors.js';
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
    const ok = Array.isArray(expected) ? expected.some((e) => valueMatches(actual, e)) : valueMatches(actual, expected);
    if (!ok) return false;
  }
  for (const [key, forbidden] of Object.entries(filter.mustNot ?? {})) {
    if (toArray(forbidden).some((f) => valueMatches(metadata[key], f))) return false;
  }
  return true;
}

/**
 * Throws if a filter holds `undefined`, `null` or `NaN`, e.g. `{ must: { tenantId: user?.tenantId } }`
 * without a user. Such a value could otherwise be dropped on the way to the DB and match everything.
 */
export function assertFilter(filter: Filter | undefined): void {
  for (const part of [filter?.must, filter?.mustNot]) {
    for (const [key, value] of Object.entries(part ?? {})) {
      for (const v of (Array.isArray(value) ? value : [value]) as unknown[]) {
        if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) continue;
        throw new RagError('INVALID_INPUT', `Filter value for "${key}" must be a string, number or boolean`);
      }
    }
  }
}

/**
 * Combine filters with AND: the result never matches more than any single input.
 * When two filters constrain the same key with `must`, only values allowed by both remain.
 */
export function mergeFilters(...filters: (Filter | undefined)[]): Filter | undefined {
  const present = filters.filter((f): f is Filter => !!f);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const must: NonNullable<Filter['must']> = {};
  const mustNot: NonNullable<Filter['mustNot']> = {};
  for (const f of present) {
    for (const [k, v] of Object.entries(f.must ?? {})) {
      if (!Object.hasOwn(must, k)) {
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
    for (const [k, v] of Object.entries(f.mustNot ?? {})) {
      mustNot[k] = Object.hasOwn(mustNot, k) ? [...new Set([...toArray(mustNot[k]!), ...toArray(v)])] : v;
    }
  }
  return {
    ...(Object.keys(must).length ? { must } : {}),
    ...(Object.keys(mustNot).length ? { mustNot } : {}),
  };
}

function toArray(v: Scalar | Scalar[]): Scalar[] {
  return Array.isArray(v) ? v : [v];
}
