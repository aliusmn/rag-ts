import { runVectorStoreContract } from '@aliusmn/rag-core/testing';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { PgVectorStore, type PgVectorStoreOptions } from '../src/index.js';

// Needs a server: `docker compose up -d`, then
// TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('PgVectorStore (live)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const schema = `test_${crypto.randomUUID().replaceAll('-', '')}`;
  let n = 0;
  const create = (opts: Partial<PgVectorStoreOptions> = {}) =>
    new PgVectorStore({ pool, table: `${schema}.t${n++}`, ...opts });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  for (const index of ['hnsw', 'ivfflat', 'none'] as const) {
    runVectorStoreContract(() => create({ index }), { name: `PgVectorStore contract (${index})`, timeoutMs: 20_000 });
  }
  // Above 2,000 dimensions the index has to use halfvec.
  runVectorStoreContract(() => create(), {
    name: 'PgVectorStore contract (3072d)',
    dimension: 3072,
    timeoutMs: 20_000,
  });

  it('refuses a table with another dimension, and survives concurrent init', async () => {
    const s = create();
    await Promise.all([s.init({ dimension: 3 }), s.init({ dimension: 3 }), s.init({ dimension: 3 })]);
    await expect(s.init({ dimension: 4 })).rejects.toThrow(/3-dimensional/);
  });

  it('still fills topK when a filter excludes the nearest neighbours', async () => {
    const s = create();
    await s.init({ dimension: 3 });
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      id: `d${i}::0`,
      docId: `d${i}`,
      text: 'x',
      // The wanted tenant is the farthest away from the query.
      metadata: { docId: `d${i}`, tenantId: i >= 2700 ? 'small' : 'big' },
      vector: [1, i / 3000, 0],
    }));
    await s.upsert(rows);
    // Forces the planner to use the vector index, the case that used to lose results.
    const fresh = new pg.Pool({ connectionString: url, options: '-c enable_seqscan=off -c enable_bitmapscan=off' });
    try {
      const s2 = new PgVectorStore({ pool: fresh, table: `${schema}.t${n - 1}` });
      const hits = await s2.search([1, 0, 0], { topK: 10, filter: { must: { tenantId: 'small' } } });
      expect(hits.map((h) => h.docId)).toEqual(Array.from({ length: 10 }, (_, i) => `d${2700 + i}`));
    } finally {
      await fresh.end();
    }
  }, 30_000);

  it('leaves a shared pool open on close, and releases clients after errors', async () => {
    const s = create();
    for (let i = 0; i < 15; i++) await expect(s.search([1, 0], { topK: 1 })).rejects.toThrow(/does not exist/);
    await s.close();
    await expect(pool.query('SELECT 1')).resolves.toBeDefined();
  });
});
