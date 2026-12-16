import { describe, expect, it } from 'vitest';
import { toQdrantFilter } from '../src/index.js';
import { uuidV5 } from '../src/uuid.js';

describe('toQdrantFilter', () => {
  it('translates must and mustNot', () => {
    expect(toQdrantFilter({ must: { tenantId: 't1', public: true }, mustNot: { year: 2024 } })).toEqual({
      must: [
        { key: 'metadata.tenantId', match: { any: ['t1'] } },
        { key: 'metadata.public', match: { value: true } },
      ],
      must_not: [{ key: 'metadata.year', match: { any: [2024] } }],
    });
  });

  it('splits mixed types and uses a range for decimals', () => {
    expect(toQdrantFilter({ must: { x: ['a', 1, 1.5] } })).toEqual({
      must: [
        {
          should: [
            { key: 'metadata.x', match: { any: ['a'] } },
            { key: 'metadata.x', match: { any: [1] } },
            { key: 'metadata.x', range: { gte: 1.5, lte: 1.5 } },
          ],
        },
      ],
    });
  });

  it('quotes unusual keys and rejects keys it cannot express', () => {
    expect(toQdrantFilter({ must: { 'a.b': 'x' } })!.must).toEqual([{ key: 'metadata."a.b"', match: { any: ['x'] } }]);
    expect(() => toQdrantFilter({ must: { 'a"b': 'x' } })).toThrow(/cannot be used/);
  });

  it('returns null for a filter that can never match', () => {
    expect(toQdrantFilter({ must: { t: [] } })).toBeNull();
    expect(toQdrantFilter(undefined)).toEqual({});
  });
});

it('uuidV5 is deterministic and well-formed', async () => {
  const id = await uuidV5('doc::0');
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(await uuidV5('doc::0')).toBe(id);
  expect(await uuidV5('doc::1')).not.toBe(id);
});
