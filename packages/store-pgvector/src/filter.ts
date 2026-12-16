import { assertFilter, type Filter } from '@aliusmn/rag-core';

type Scalar = string | number | boolean;

const toArray = (v: Scalar | Scalar[]): Scalar[] => (Array.isArray(v) ? v : [v]);

/**
 * Translates a `Filter` to a SQL condition over the `doc_id` and `metadata` columns.
 * Keys and values are always bound as parameters, appended to `params`.
 */
export function toSqlWhere(filter: Filter | undefined, params: unknown[]): string {
  assertFilter(filter);
  const bind = (value: unknown) => `$${params.push(value)}`;

  const anyOf = (key: string, values: Scalar[]): string => {
    if (values.length === 0) return 'FALSE';
    // Same meaning as the metadata check, but uses the plain index on doc_id.
    if (key === 'docId' && values.every((v) => typeof v === 'string')) return `doc_id = ANY(${bind(values)}::text[])`;
    // Containment uses the GIN index: one form for a scalar, one for an array containing it.
    const forms = values.flatMap((v) => [{ [key]: v }, { [key]: [v] }]);
    return `(${forms.map((f) => `metadata @> ${bind(JSON.stringify(f))}::jsonb`).join(' OR ')})`;
  };

  const conditions: string[] = [];
  for (const [key, v] of Object.entries(filter?.must ?? {})) conditions.push(anyOf(key, toArray(v)));
  for (const [key, v] of Object.entries(filter?.mustNot ?? {})) conditions.push(`NOT ${anyOf(key, toArray(v))}`);
  return conditions.length ? conditions.join(' AND ') : 'TRUE';
}
