import { describe, expect, it } from 'vitest';
import { matchesFilter, mergeFilters } from '../src/index.js';

describe('mergeFilters', () => {
  it('keeps both exclusions when two filters use mustNot on the same key', () => {
    const merged = mergeFilters({ mustNot: { status: 'draft' } }, { mustNot: { status: 'archived' } });
    expect(matchesFilter({ status: 'draft' }, merged)).toBe(false);
    expect(matchesFilter({ status: 'archived' }, merged)).toBe(false);
    expect(matchesFilter({ status: 'live' }, merged)).toBe(true);
  });

  it('intersects must values, matching nothing when they conflict', () => {
    expect(mergeFilters({ must: { t: ['a', 'b'] } }, { must: { t: ['b', 'c'] } })).toEqual({ must: { t: 'b' } });
    const conflict = mergeFilters({ must: { t: 'a' } }, { must: { t: 'b' } });
    expect(matchesFilter({ t: 'a' }, conflict)).toBe(false);
    expect(matchesFilter({ t: 'b' }, conflict)).toBe(false);
  });

  it('is not confused by keys that exist on Object.prototype', () => {
    expect(mergeFilters({ must: { constructor: 'x' } }, { must: { t: 'a' } })).toEqual({
      must: { constructor: 'x', t: 'a' },
    });
  });
});
