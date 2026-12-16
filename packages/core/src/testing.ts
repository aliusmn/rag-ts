// Contract test suite for VectorStore adapters.
//
//   import { runVectorStoreContract } from '@aliusmn/rag-core/testing';
//   runVectorStoreContract(() => new MyWeaviateStore({ ... }));
//
// Requires vitest (an optional peer dependency of rag-core).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChunkWithVector, Metadata, VectorStore } from './types.js';

export interface VectorStoreContractOptions {
  /** Suite name. Default: "VectorStore contract". */
  name?: string;
  /** Vector dimension used by the suite. Default 4. */
  dimension?: number;
  /** Per-test timeout, useful for networked stores. */
  timeoutMs?: number;
  /** Called after each test, e.g. to drop the collection. `close()` is called first if present. */
  cleanup?: (store: VectorStore) => Promise<void>;
}

/** Unit vector along axis `i` with a small tilt along `j`, so scores are predictable. */
function vec(dim: number, i: number, tilt = 0, j = (i + 1) % dim): number[] {
  const v = new Array<number>(dim).fill(0);
  v[i] = 1;
  v[j] = (v[j] ?? 0) + tilt;
  return v;
}

function chunk(docId: string, index: number, vector: number[], metadata: Metadata = {}): ChunkWithVector {
  return {
    id: `${docId}::${index}`,
    docId,
    text: `${docId} chunk ${index}`,
    metadata: { docId, chunkIndex: index, ...metadata },
    vector,
  };
}

/**
 * Registers a `describe` block that checks an adapter behaves like every other
 * adapter: idempotent init, upsert-overwrites, cosine-style ranking, filter
 * semantics, deletes, and (if implemented) fetchByFilter / deleteByFilter.
 *
 * `factory` must return a fresh, empty store for every test.
 */
export function runVectorStoreContract(
  factory: () => VectorStore | Promise<VectorStore>,
  opts: VectorStoreContractOptions = {},
): void {
  const dim = opts.dimension ?? 4;
  if (dim < 3) throw new Error('dimension must be >= 3');
  const t = opts.timeoutMs;

  describe(opts.name ?? 'VectorStore contract', () => {
    let store: VectorStore;

    beforeEach(async () => {
      store = await factory();
      await store.init({ dimension: dim });
    }, t);

    afterEach(async () => {
      await store.close?.();
      await opts.cleanup?.(store);
    }, t);

    it('has a name', () => {
      expect(typeof store.name).toBe('string');
      expect(store.name.length).toBeGreaterThan(0);
    });

    it(
      'init is idempotent',
      async () => {
        await store.upsert([chunk('a', 0, vec(dim, 0))]);
        await store.init({ dimension: dim });
        const hits = await store.search(vec(dim, 0), { topK: 5 });
        expect(hits.map((h) => h.id)).toEqual(['a::0']);
      },
      t,
    );

    it(
      'returns an empty list from an empty store',
      async () => {
        expect(await store.search(vec(dim, 0), { topK: 5 })).toEqual([]);
      },
      t,
    );

    it(
      'round-trips id, docId, text and metadata',
      async () => {
        const meta = { title: 'Judul', page: 3, ocr: true, tags: ['hr', 'policy'] };
        await store.upsert([chunk('doc-1', 0, vec(dim, 0), meta)]);
        const [hit] = await store.search(vec(dim, 0), { topK: 1 });
        expect(hit).toBeDefined();
        expect(hit!.id).toBe('doc-1::0');
        expect(hit!.docId).toBe('doc-1');
        expect(hit!.text).toBe('doc-1 chunk 0');
        expect(hit!.metadata).toMatchObject({ docId: 'doc-1', chunkIndex: 0, ...meta });
        expect(hit).not.toHaveProperty('vector');
      },
      t,
    );

    it(
      'ranks by similarity, highest score first, and honours topK',
      async () => {
        await store.upsert([
          chunk('far', 0, vec(dim, 2)),
          chunk('near', 0, vec(dim, 0, 0.1)),
          chunk('exact', 0, vec(dim, 0)),
        ]);
        const hits = await store.search(vec(dim, 0), { topK: 2 });
        expect(hits.map((h) => h.docId)).toEqual(['exact', 'near']);
        expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
        expect(hits[0]!.score).toBeCloseTo(1, 3);
      },
      t,
    );

    it(
      'applies minScore',
      async () => {
        await store.upsert([chunk('exact', 0, vec(dim, 0)), chunk('orthogonal', 0, vec(dim, 2))]);
        const hits = await store.search(vec(dim, 0), { topK: 5, minScore: 0.5 });
        expect(hits.map((h) => h.docId)).toEqual(['exact']);
      },
      t,
    );

    it(
      'upsert overwrites a chunk with the same id',
      async () => {
        await store.upsert([chunk('a', 0, vec(dim, 0), { v: 1 })]);
        await store.upsert([{ ...chunk('a', 0, vec(dim, 0), { v: 2 }), text: 'updated' }]);
        const hits = await store.search(vec(dim, 0), { topK: 5 });
        expect(hits).toHaveLength(1);
        expect(hits[0]!.text).toBe('updated');
        expect(hits[0]!.metadata.v).toBe(2);
      },
      t,
    );

    describe('filters', () => {
      beforeEach(async () => {
        await store.upsert([
          chunk('t1-a', 0, vec(dim, 0), { tenantId: 't1', year: 2024, public: true, tags: ['hr', 'policy'] }),
          chunk('t1-b', 0, vec(dim, 0, 0.1), { tenantId: 't1', year: 2025, public: false, tags: ['finance'] }),
          chunk('t2-a', 0, vec(dim, 0, 0.2), { tenantId: 't2', year: 2025, public: true }),
        ]);
      }, t);

      const ids = async (filter: Parameters<VectorStore['search']>[1]['filter']) =>
        (await store.search(vec(dim, 0), { topK: 10, ...(filter ? { filter } : {}) })).map((h) => h.docId).sort();

      it(
        'must: string equality',
        async () => {
          expect(await ids({ must: { tenantId: 't1' } })).toEqual(['t1-a', 't1-b']);
        },
        t,
      );

      it(
        'must: number and boolean equality',
        async () => {
          expect(await ids({ must: { year: 2025 } })).toEqual(['t1-b', 't2-a']);
          expect(await ids({ must: { public: true } })).toEqual(['t1-a', 't2-a']);
        },
        t,
      );

      it(
        'must: several keys are ANDed',
        async () => {
          expect(await ids({ must: { tenantId: 't1', year: 2025 } })).toEqual(['t1-b']);
        },
        t,
      );

      it(
        'must: an array value matches any of them',
        async () => {
          expect(await ids({ must: { tenantId: ['t2', 'nope'] } })).toEqual(['t2-a']);
          expect(await ids({ must: { year: [2024, 2025] } })).toEqual(['t1-a', 't1-b', 't2-a']);
        },
        t,
      );

      it(
        'must: matches inside array-valued metadata',
        async () => {
          expect(await ids({ must: { tags: 'hr' } })).toEqual(['t1-a']);
          expect(await ids({ must: { tags: ['finance', 'hr'] } })).toEqual(['t1-a', 't1-b']);
        },
        t,
      );

      it(
        'must: a missing key never matches',
        async () => {
          expect(await ids({ must: { nope: 'x' } })).toEqual([]);
        },
        t,
      );

      it(
        'must: an empty array matches nothing',
        async () => {
          expect(await ids({ must: { tenantId: [] } })).toEqual([]);
        },
        t,
      );

      it(
        'mustNot: excludes matches, keeps chunks without the key',
        async () => {
          expect(await ids({ mustNot: { tenantId: 't1' } })).toEqual(['t2-a']);
          expect(await ids({ mustNot: { tags: 'hr' } })).toEqual(['t1-b', 't2-a']);
        },
        t,
      );

      it(
        'mustNot: an array excludes any of its values; an empty array excludes nothing',
        async () => {
          expect(await ids({ mustNot: { tags: ['hr', 'finance'] } })).toEqual(['t2-a']);
          expect(await ids({ mustNot: { year: [2024, 'x'] } })).toEqual(['t1-b', 't2-a']);
          expect(await ids({ mustNot: { tenantId: [] } })).toEqual(['t1-a', 't1-b', 't2-a']);
        },
        t,
      );

      it(
        'does not confuse types, and handles decimals and unusual keys',
        async () => {
          await store.upsert([chunk('odd', 0, vec(dim, 0), { 'a.b c': 'x', price: 1.5, code: '2024' })]);
          expect(await ids({ must: { 'a.b c': 'x' } })).toEqual(['odd']);
          expect(await ids({ must: { price: 1.5 } })).toEqual(['odd']);
          expect(await ids({ must: { code: 2024 } })).toEqual([]);
          expect(await ids({ must: { year: ['2024'] } })).toEqual([]);
        },
        t,
      );

      it(
        'must and mustNot combine',
        async () => {
          expect(await ids({ must: { tenantId: 't1' }, mustNot: { public: false } })).toEqual(['t1-a']);
        },
        t,
      );
    });

    it(
      'deleteByDocId removes every chunk of those documents only',
      async () => {
        await store.upsert([
          chunk('a', 0, vec(dim, 0)),
          chunk('a', 1, vec(dim, 0, 0.1)),
          chunk('ab', 0, vec(dim, 0, 0.2)),
          chunk('b', 0, vec(dim, 1)),
        ]);
        await store.deleteByDocId(['a', 'missing']);
        const hits = await store.search(vec(dim, 0), { topK: 10 });
        expect(hits.map((h) => h.docId).sort()).toEqual(['ab', 'b']);
        await store.deleteByDocId([]);
        expect(await store.search(vec(dim, 0), { topK: 10 })).toHaveLength(2);
      },
      t,
    );

    it(
      'fetchByFilter returns chunks without vectors, up to the limit (if implemented)',
      async () => {
        if (!store.fetchByFilter) return;
        await store.upsert([
          chunk('a', 0, vec(dim, 0), { tenantId: 't1' }),
          chunk('a', 1, vec(dim, 1), { tenantId: 't1' }),
          chunk('b', 0, vec(dim, 2), { tenantId: 't2' }),
        ]);
        const all = await store.fetchByFilter({ must: { docId: 'a' } }, 10);
        expect(all.map((c) => c.id).sort()).toEqual(['a::0', 'a::1']);
        expect(all[0]).not.toHaveProperty('vector');
        expect(await store.fetchByFilter({ must: { tenantId: 't1' } }, 1)).toHaveLength(1);
        expect(await store.fetchByFilter({ must: { docId: 'zzz' } }, 10)).toEqual([]);
      },
      t,
    );

    it(
      'updateMetadata merges into matching chunks only (if implemented)',
      async () => {
        if (!store.updateMetadata) return;
        await store.upsert([
          chunk('a', 0, vec(dim, 0), { keep: 1, acl: ['user:x', 'user:y'] }),
          chunk('a', 1, vec(dim, 0, 0.1)),
          chunk('b', 0, vec(dim, 0, 0.2), { acl: ['user:x'] }),
        ]);
        await store.updateMetadata({ must: { docId: 'a' } }, { acl: ['group:hr'] });
        const hits = await store.search(vec(dim, 0), { topK: 10 });
        expect(hits.map((h) => [h.id, h.metadata.acl])).toEqual([
          ['a::0', ['group:hr']],
          ['a::1', ['group:hr']],
          ['b::0', ['user:x']],
        ]);
        expect(hits[0]!.metadata).toMatchObject({ docId: 'a', chunkIndex: 0, keep: 1 });
        expect(await store.search(vec(dim, 0), { topK: 10, filter: { must: { acl: 'group:hr' } } })).toHaveLength(2);
      },
      t,
    );

    it(
      'scan pages through every matching chunk once (if implemented)',
      async () => {
        if (!store.scan) return;
        const chunks = Array.from({ length: 7 }, (_, i) =>
          chunk('a', i, vec(dim, 0), { tenantId: i < 5 ? 't1' : 't2' }),
        );
        await store.upsert(chunks);
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await store.scan({
            limit: 2,
            filter: { must: { tenantId: 't1' } },
            ...(cursor !== undefined ? { cursor } : {}),
          });
          expect(page.chunks.length).toBeLessThanOrEqual(2);
          for (const c of page.chunks) expect(c).not.toHaveProperty('vector');
          // Rewriting a page while scanning, as reindex does, must not skip or repeat chunks.
          await store.upsert(page.chunks.map((c) => ({ ...c, vector: vec(dim, 1) })));
          seen.push(...page.chunks.map((c) => c.id));
          cursor = page.cursor;
        } while (cursor !== undefined && ++pages < 20);
        expect(seen.sort()).toEqual(['a::0', 'a::1', 'a::2', 'a::3', 'a::4']);
        expect((await store.scan({ limit: 100 })).chunks).toHaveLength(7);
        expect(await store.scan({ limit: 5, filter: { must: { tenantId: 'none' } } })).toEqual({ chunks: [] });
      },
      t,
    );

    it(
      'index info round-trips and is undefined before it is set (if implemented)',
      async () => {
        if (!store.getIndexInfo || !store.setIndexInfo) return;
        expect(await store.getIndexInfo()).toBeUndefined();
        await store.setIndexInfo({ dimension: dim, modelId: 'model-a', reindexing: true });
        expect(await store.getIndexInfo()).toEqual({ dimension: dim, modelId: 'model-a', reindexing: true });
        await store.setIndexInfo({ dimension: dim, modelId: 'model-b' });
        await store.init({ dimension: dim });
        expect(await store.getIndexInfo()).toEqual({ dimension: dim, modelId: 'model-b' });
      },
      t,
    );

    it(
      'getIndexInfo works before init (if implemented)',
      async () => {
        const fresh = await factory();
        expect(await fresh.getIndexInfo?.()).toBeUndefined();
      },
      t,
    );

    it(
      'deleteByFilter removes only matching chunks (if implemented)',
      async () => {
        if (!store.deleteByFilter) return;
        await store.upsert([
          chunk('a', 0, vec(dim, 0), { tenantId: 't1' }),
          chunk('b', 0, vec(dim, 0, 0.1), { tenantId: 't2' }),
        ]);
        await store.deleteByFilter({ must: { tenantId: 't1' } });
        expect((await store.search(vec(dim, 0), { topK: 10 })).map((h) => h.docId)).toEqual(['b']);
      },
      t,
    );

    it(
      'ping resolves when the store is reachable (if implemented)',
      async () => {
        if (!store.ping) return;
        await expect(store.ping()).resolves.toBeUndefined();
      },
      t,
    );
  });
}
