import { describe, expect, it } from 'vitest';
import { createRag, type Embedder } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const named = (modelId: string, dimension = 64): Embedder & { calls: string[][] } =>
  Object.assign(fakeEmbedder(dimension), { modelId });
const doc = (docId: string, metadata = {}) => ({
  docId,
  input: { kind: 'text' as const, text: `text ${docId}` },
  metadata,
});

describe('embedding model check', () => {
  it('refuses a different model or dimension, and accepts the same one', async () => {
    const store = tinyStore();
    await createRag({ store, embedder: named('a') }).ingest(doc('1'));
    await expect(createRag({ store, embedder: named('a') }).init()).resolves.toBeUndefined();
    const other = createRag({ store, embedder: named('b') });
    await expect(other.init()).rejects.toMatchObject({ code: 'EMBEDDING_MISMATCH' });
    await expect(other.retrieve('text')).rejects.toThrow(/reindex\(\)/);
    await expect(createRag({ store, embedder: named('a', 32) }).init()).rejects.toThrow(/reindex\(\{ from/);
  });
});

describe('reindex', () => {
  it('switches the model in place, keeping ids, text and metadata', async () => {
    const store = tinyStore();
    await createRag({ store, embedder: named('a') }).ingest([doc('1', { t: 'x' }), doc('2'), doc('3')]);
    const before = structuredClone([...store.rows.values()].map(({ vector: _v, ...c }) => c));

    const embedder = named('b');
    const rag = createRag({ store, embedder, ingest: { batchSize: 1, concurrency: 2 } });
    const progress: number[] = [];
    expect(await rag.reindex({ onProgress: (n) => progress.push(n) })).toMatchObject({ chunks: 3 });
    expect(progress).toEqual([2, 3]);
    expect(embedder.calls.flat().sort()).toEqual(['text 1', 'text 2', 'text 3']);
    expect([...store.rows.values()].map(({ vector: _v, ...c }) => c)).toEqual(before);
    await expect(rag.retrieve('text')).resolves.toHaveLength(3);
    await expect(createRag({ store, embedder: named('a') }).init()).rejects.toThrow(/"b"/);
  });

  it('keeps the index closed to both models if it stops halfway, and can be resumed', async () => {
    const store = tinyStore();
    await createRag({ store, embedder: named('a') }).ingest([doc('1'), doc('2')]);
    const b = named('b');
    let calls = 0;
    const flaky: Embedder = {
      ...b,
      embedQuery: (t) => b.embedQuery(t),
      embedMany: async (t) => {
        if (++calls > 1) throw new Error('down');
        return b.embedMany(t);
      },
    };
    const cfg = { batchSize: 1, concurrency: 1, retries: 0 };
    await expect(createRag({ store, embedder: flaky, ingest: cfg }).reindex()).rejects.toThrow('down');
    await expect(createRag({ store, embedder: named('a') }).init()).rejects.toThrow(/unfinished reindex/);
    const rag = createRag({ store, embedder: named('b') });
    await expect(rag.init()).rejects.toThrow(/unfinished reindex/);
    await rag.reindex();
    await expect(rag.init()).resolves.toBeUndefined();
  });

  it('allows a filter only while the model is unchanged', async () => {
    const store = tinyStore();
    await createRag({ store, embedder: named('a') }).ingest([doc('1', { t: 'x' }), doc('2', { t: 'y' })]);
    const filter = { must: { t: 'x' } };
    expect((await createRag({ store, embedder: named('a') }).reindex({ filter })).chunks).toBe(1);
    await expect(createRag({ store, embedder: named('b') }).reindex({ filter })).rejects.toThrow(/without a filter/);
  });

  it('copies from another store, even with a different dimension', async () => {
    const from = tinyStore();
    await createRag({ store: from, embedder: named('a') }).ingest([doc('1'), doc('2')]);
    const store = tinyStore();
    const rag = createRag({ store, embedder: named('b', 16) });
    expect((await rag.reindex({ from })).chunks).toBe(2);
    expect(store.rows.get('1::0')!.vector).toHaveLength(16);
    expect(from.rows.get('1::0')!.vector).toHaveLength(64);
    await expect(rag.reindex({ from: store })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // Unchanged documents are still recognised after the move.
    expect((await rag.ingest(doc('1'))).skipped).toBe(true);
  });

  it('reports stores without scan support', async () => {
    const store = tinyStore();
    delete (store as { scan?: unknown }).scan;
    await expect(createRag({ store, embedder: named('a') }).reindex()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
