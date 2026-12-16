import { describe, expect, it, vi } from 'vitest';
import { createRag, type Acl, type RagConfig } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const setup = (config: Partial<RagConfig> = {}) => {
  const store = tinyStore();
  const embedder = fakeEmbedder();
  return { store, embedder, rag: createRag({ store, embedder, ...config }) };
};
const doc = (docId: string, acl?: Acl, text = `leave ${docId}`) => ({
  docId,
  input: { kind: 'text' as const, text },
  ...(acl ? { acl } : {}),
});

describe('ACL', () => {
  it('matches users and groups separately, and hides documents without an ACL', async () => {
    const { rag } = setup();
    await rag.ingest([doc('pub', 'public'), doc('user', { users: ['x'] }), doc('group', { groups: ['x'] })]);
    await rag.ingest([doc('none'), doc('nobody', {})]);
    const see = async (access?: object) =>
      (await rag.retrieve('leave', { topK: 10, ...(access ? { access } : {}) })).map((h) => h.docId).sort();
    expect(await see({})).toEqual(['pub']);
    expect(await see({ userId: 'x' })).toEqual(['pub', 'user']);
    expect(await see({ groups: ['x'] })).toEqual(['group', 'pub']);
    expect(await see({ userId: 'public' })).toEqual(['pub']);
    expect(await see()).toHaveLength(5);
  });

  it('cannot be widened by the filter or set through metadata', async () => {
    const { rag } = setup();
    await rag.ingest({ ...doc('a', { users: ['x'] }), metadata: { acl: ['public'] } });
    expect(await rag.retrieve('leave', { access: {}, filter: { must: { acl: 'user:x' } } })).toEqual([]);
    expect(await rag.retrieve('leave', { access: {} })).toEqual([]);
  });

  it('updates the ACL of an unchanged document without embedding it', async () => {
    const { rag, store, embedder } = setup();
    await rag.ingest(doc('a', { users: ['x'] }));
    const calls = embedder.calls.length;
    expect((await rag.ingest(doc('a', { users: ['y'] }))).skipped).toBe(true);
    expect(store.rows.get('a::0')!.metadata.acl).toEqual(['user:y']);
    await rag.updateAccess('a', 'public');
    expect(store.rows.get('a::0')!.metadata.acl).toEqual(['public']);
    expect(embedder.calls.length).toBe(calls);
  });

  it('keeps the ACL when a document is ingested again without one', async () => {
    const { rag, store } = setup();
    await rag.ingest(doc('a', { users: ['x'] }));
    await rag.ingest(doc('a', undefined, 'leave changed'));
    expect(store.rows.get('a::0')!).toMatchObject({ text: 'leave changed', metadata: { acl: ['user:x'] } });
    await rag.ingest({ ...doc('a', undefined, 'leave changed'), force: true });
    expect(store.rows.get('a::0')!.metadata.acl).toEqual(['user:x']);
  });

  it('updateAccess reports missing documents and respects the scope', async () => {
    const { rag } = setup();
    await rag.ingest({ ...doc('a', 'public'), metadata: { tenantId: 't1' } });
    await expect(rag.updateAccess('zzz', 'public')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const scope = { must: { tenantId: 't2' } };
    await expect(rag.updateAccess('a', {}, { scope })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await rag.retrieve('leave', { access: {} })).toHaveLength(1);
  });
});

describe('authorize', () => {
  const docs = Array.from({ length: 30 }, (_, i) => doc(`d${i}`, 'public', `leave ${'x '.repeat(i)}`));

  it('drops forbidden documents and searches wider to fill topK', async () => {
    const authorize = vi.fn(async (ids: string[]) => ids.filter((id) => Number(id.slice(1)) >= 20));
    const { rag } = setup({ authorize });
    await rag.ingest(docs);
    const hits = await rag.retrieve('leave', { topK: 3, access: { userId: 'x' } });
    expect(hits.map((h) => h.docId)).toEqual(['d20', 'd21', 'd22']);
    const asked = authorize.mock.calls.flatMap((c) => c[0]);
    expect(new Set(asked).size).toBe(asked.length); // each document is checked once
  });

  it('adds to the ACL instead of replacing it', async () => {
    const { rag } = setup({ authorize: (ids) => ids });
    await rag.ingest([doc('pub', 'public'), doc('private', { users: ['y'] }), doc('none')]);
    expect((await rag.retrieve('leave', { access: { userId: 'x' } })).map((h) => h.docId)).toEqual(['pub']);
  });

  it('runs before the reranker, and also without access', async () => {
    const rerank = vi.fn(async (_q: string, hits: never[]) => hits);
    const { rag } = setup({ authorize: () => [], reranker: { rerank } });
    await rag.ingest(docs.slice(0, 3));
    expect(await rag.retrieve('leave')).toEqual([]);
    expect(rerank.mock.calls[0]![1]).toEqual([]);
  });
});
