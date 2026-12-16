import { assertFilter, type Filter } from '@aliusmn/rag-core';
import type { Schemas } from '@qdrant/js-client-rest';

type Scalar = string | number | boolean;
type Condition = Schemas['Condition'];

/** Payload path of a metadata key. Keys with dots or spaces need quoting. */
export function metadataPath(key: string): string {
  if (/^[\w-]+$/.test(key)) return `metadata.${key}`;
  if (key.includes('"')) throw new Error(`Metadata key ${JSON.stringify(key)} cannot be used in a Qdrant filter`);
  return `metadata."${key}"`;
}

/** Conditions that each match one or more of the values; a chunk matches if any of them does. */
function anyOf(key: string, values: Scalar[]): Condition[] {
  const strings = values.filter((v) => typeof v === 'string');
  const integers = values.filter((v) => typeof v === 'number' && Number.isInteger(v)) as number[];
  const out: Condition[] = [];
  if (strings.length) out.push({ key, match: { any: strings } });
  if (integers.length) out.push({ key, match: { any: integers } });
  for (const v of values) {
    if (typeof v === 'boolean') out.push({ key, match: { value: v } });
    // Qdrant cannot `match` decimals, but a closed range on one number is the same thing.
    else if (typeof v === 'number' && !Number.isInteger(v)) out.push({ key, range: { gte: v, lte: v } });
  }
  return out;
}

const toArray = (v: Scalar | Scalar[]): Scalar[] => (Array.isArray(v) ? v : [v]);

/** Translates a `Filter`. Returns `null` when it can never match (an empty `must` array). */
export function toQdrantFilter(filter: Filter | undefined): Schemas['Filter'] | null {
  assertFilter(filter);
  const must: Condition[] = [];
  const mustNot: Condition[] = [];
  for (const [key, expected] of Object.entries(filter?.must ?? {})) {
    const conditions = anyOf(metadataPath(key), toArray(expected));
    if (conditions.length === 0) return null;
    must.push(conditions.length === 1 ? conditions[0]! : { should: conditions });
  }
  for (const [key, forbidden] of Object.entries(filter?.mustNot ?? {})) {
    mustNot.push(...anyOf(metadataPath(key), toArray(forbidden)));
  }
  return { ...(must.length ? { must } : {}), ...(mustNot.length ? { must_not: mustNot } : {}) };
}
