import { describe, expect, it } from 'vitest';
import { createRag } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const long = (w: string) => Array.from({ length: 2000 }, (_, i) => `${w}${i}`).join(' ');

describe('change detection (contentHash)', () => {
  it('skips a document whose content and metadata did not change', async () => {
    const embedder = fakeEmbedder();
    const rag = createRag({ store: tinyStore(), embedder });
    const doc = { docId: 'a', input: { kind: 'text' as const, text: 'Hello world' }, metadata: { tag: 'x' } };
    expect(await rag.ingest(doc)).toMatchObject({ skipped: false, chunks: 1 });
    const callsAfterFirst = embedder.calls.length;
    expect(await rag.ingest(doc)).toMatchObject({ skipped: true, chunks: 0 });
    expect(embedder.calls.length).toBe(callsAfterFirst); // no embedding cost
  });

  it('treats whitespace-only differences as unchanged (hash is taken after normalisation)', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'Hello world' } });
    const r = await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'Hello   world  \r\n' } });
    expect(r.skipped).toBe(true);
  });

  it('re-ingests when the text changes', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'v1' } });
    const r = await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'v2' } });
    expect(r.skipped).toBe(false);
    expect(store.rows.get('a::0')!.text).toBe('v2');
  });

  it('re-ingests when only the metadata changes', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'same' }, metadata: { tenantId: 't1' } });
    const r = await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'same' }, metadata: { tenantId: 't2' } });
    expect(r.skipped).toBe(false);
    expect(store.rows.get('a::0')!.metadata.tenantId).toBe('t2');
  });

  it('is not fooled by metadata key order', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'same' }, metadata: { x: 1, y: 2 } });
    const r = await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'same' }, metadata: { y: 2, x: 1 } });
    expect(r.skipped).toBe(true);
  });

  it('re-ingests when forced', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    const doc = { docId: 'a', input: { kind: 'text' as const, text: 'same' } };
    await rag.ingest(doc);
    expect(await rag.ingest({ ...doc, force: true })).toMatchObject({ skipped: false, chunks: 1 });
  });

  it('always re-ingests when the store cannot look up existing chunks', async () => {
    const store = tinyStore();
    delete (store as { fetchByFilter?: unknown }).fetchByFilter;
    const rag = createRag({ store, embedder: fakeEmbedder() });
    const doc = { docId: 'a', input: { kind: 'text' as const, text: 'same' } };
    await rag.ingest(doc);
    expect((await rag.ingest(doc)).skipped).toBe(false);
    expect(store.rows.size).toBe(1);
  });

  it('removes orphan chunks when a document gets shorter', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    const first = await rag.ingest({ docId: 'a', input: { kind: 'text', text: long('w') } });
    expect(first.chunks).toBeGreaterThan(1);
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'short now' } });
    expect([...store.rows.keys()]).toEqual(['a::0']);
  });

  it('does not touch other documents', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'one' } });
    await rag.ingest({ docId: 'ab', input: { kind: 'text', text: 'two' } });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'three' } });
    expect(store.rows.get('ab::0')!.text).toBe('two');
  });

  it('clears old chunks when a document becomes empty', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({ docId: 'a', input: { kind: 'text', text: 'content' } });
    expect(await rag.ingest({ docId: 'a', input: { kind: 'text', text: '   ' } })).toMatchObject({
      chunks: 0,
      skipped: false,
    });
    expect(store.rows.size).toBe(0);
  });
});

describe('remove', () => {
  it('deletes all chunks of the given documents only', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest([
      { docId: 'a', input: { kind: 'text', text: long('a') } },
      { docId: 'b', input: { kind: 'text', text: 'keep me' } },
      { docId: 'c', input: { kind: 'text', text: 'and me too' } },
    ]);
    await rag.remove('a');
    expect(new Set([...store.rows.values()].map((r) => r.docId))).toEqual(new Set(['b', 'c']));
    await rag.remove(['b', 'c', 'missing']);
    expect(store.rows.size).toBe(0);
  });

  it('is a no-op for an empty list', async () => {
    const store = tinyStore();
    let called = false;
    store.deleteByDocId = async () => {
      called = true;
    };
    await createRag({ store, embedder: fakeEmbedder() }).remove([]);
    expect(called).toBe(false);
  });

  it('makes a removed document ingestable again (not skipped)', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    const doc = { docId: 'a', input: { kind: 'text' as const, text: 'same' } };
    await rag.ingest(doc);
    await rag.remove('a');
    expect((await rag.ingest(doc)).skipped).toBe(false);
  });
});
