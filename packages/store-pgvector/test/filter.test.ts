import { describe, expect, it } from 'vitest';
import { PgVectorStore, toSqlWhere } from '../src/index.js';

describe('toSqlWhere', () => {
  it('binds every key and value as a parameter', () => {
    const params: unknown[] = ['vector', 5];
    const evil = `x' OR '1'='1`;
    const sql = toSqlWhere({ must: { [evil]: evil }, mustNot: { status: ['draft', 'old'] } }, params);
    expect(sql).not.toContain("OR '1'");
    expect(sql).toBe(
      '(metadata @> $3::jsonb OR metadata @> $4::jsonb) AND NOT (metadata @> $5::jsonb OR metadata @> $6::jsonb OR metadata @> $7::jsonb OR metadata @> $8::jsonb)',
    );
    expect(params.slice(2, 4)).toEqual([JSON.stringify({ [evil]: evil }), JSON.stringify({ [evil]: [evil] })]);
  });

  it('uses the doc_id column for docId, and handles empty filters', () => {
    const params: unknown[] = [];
    expect(toSqlWhere({ must: { docId: 'a' } }, params)).toBe('doc_id = ANY($1::text[])');
    expect(params).toEqual([['a']]);
    expect(toSqlWhere(undefined, [])).toBe('TRUE');
    expect(toSqlWhere({ must: { t: [] } }, [])).toBe('FALSE');
  });
});

it('rejects undefined values, which JSON would turn into a match-everything condition', () => {
  expect(() => toSqlWhere({ must: { tenantId: undefined as never } }, [])).toThrow(/tenantId/);
  expect(() => toSqlWhere({ mustNot: { t: ['a', null as never] } }, [])).toThrow(/"t"/);
});

it('rejects unsafe table names', () => {
  for (const table of ['a; DROP TABLE x', 'a"b', 'a.b.c', '']) {
    expect(() => PgVectorStore.fromUrl('postgres://localhost/x', { table })).toThrow(/Invalid table name/);
  }
});
