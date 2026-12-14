import { runVectorStoreContract } from '@aliusmn/rag-core/testing';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/index.js';

runVectorStoreContract(() => new MemoryStore(), { name: 'MemoryStore contract' });

describe('MemoryStore specifics', () => {
  it('requires init and checks vector dimensions', async () => {
    const s = new MemoryStore();
    await expect(s.search([1, 0], { topK: 1 })).rejects.toThrow(/init/);
    await s.init({ dimension: 2 });
    await expect(s.upsert([{ id: 'a::0', docId: 'a', text: 'x', metadata: {}, vector: [1, 0, 0] }])).rejects.toThrow(
      /3 dimensions/,
    );
  });

  it('refuses to change dimension while holding data', async () => {
    const s = new MemoryStore();
    await s.init({ dimension: 2 });
    await s.upsert([{ id: 'a::0', docId: 'a', text: 'x', metadata: {}, vector: [1, 0] }]);
    await expect(s.init({ dimension: 3 })).rejects.toThrow(/cannot switch/);
    s.clear();
    await expect(s.init({ dimension: 3 })).resolves.toBeUndefined();
  });

  it('does not leak internal state through returned objects', async () => {
    const s = new MemoryStore();
    await s.init({ dimension: 2 });
    const meta = { tags: ['a'] };
    await s.upsert([{ id: 'a::0', docId: 'a', text: 'x', metadata: meta, vector: [1, 0] }]);
    meta.tags.push('mutated');
    const [hit] = await s.search([1, 0], { topK: 1 });
    expect(hit!.metadata.tags).toEqual(['a']);
    (hit!.metadata.tags as string[]).push('again');
    expect((await s.search([1, 0], { topK: 1 }))[0]!.metadata.tags).toEqual(['a']);
  });
});
