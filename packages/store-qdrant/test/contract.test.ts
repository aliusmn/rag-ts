import { runVectorStoreContract } from '@aliusmn/rag-core/testing';
import { describe, expect, it } from 'vitest';
import { QdrantStore } from '../src/index.js';

// Needs a server: `docker compose up -d`, then TEST_QDRANT_URL=http://localhost:56333 pnpm test
const url = process.env.TEST_QDRANT_URL;

describe.skipIf(!url)('QdrantStore (live)', () => {
  const create = () => new QdrantStore({ url: url!, collection: `test_${crypto.randomUUID()}` });

  runVectorStoreContract(create, {
    name: 'QdrantStore contract',
    timeoutMs: 20_000,
    cleanup: async (store) => {
      const s = store as QdrantStore;
      await s.client.deleteCollection(s.collection);
    },
  });

  it('refuses a collection with another dimension, and survives concurrent init', async () => {
    // Several rounds, because the race does not show up every time.
    for (let round = 0; round < 5; round++) {
      const s = create();
      try {
        await Promise.all(Array.from({ length: 4 }, () => s.init({ dimension: 3 })));
        await expect(s.init({ dimension: 4 })).rejects.toThrow(/3-dimensional/);
      } finally {
        await s.client.deleteCollection(s.collection);
      }
    }
  }, 20_000);
});
