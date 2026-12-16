import type {
  Chunk,
  ChunkWithVector,
  Filter,
  IndexInfo,
  Metadata,
  ScanOptions,
  ScanPage,
  SearchHit,
  SearchOptions,
  VectorStore,
} from '@aliusmn/rag-core';
import pg from 'pg';
import { toSqlWhere } from './filter.js';

export { toSqlWhere } from './filter.js';

export interface PgVectorStoreOptions {
  /** An existing pool, shared with your ORM. `close()` leaves it open. */
  pool?: pg.Pool;
  /** Alternative to `pool`: the store creates its own pool and `close()` ends it. */
  connectionString?: string;
  /** Table name, optionally with a schema (`rag.chunks`). Default `rag_chunks`. */
  table?: string;
  /**
   * Vector index. `hnsw` (default) suits most cases. `ivfflat` builds faster, but should be
   * created after loading data. `none` compares every row: exact, for small tables.
   */
  index?: 'hnsw' | 'ivfflat' | 'none';
  /** Store name reported by `/health`. Default "pgvector". */
  name?: string;
}

interface Row {
  id: string;
  doc_id: string;
  text: string;
  metadata: Metadata;
}

/** pgvector can index at most 2,000 dimensions as `vector` and 4,000 as `halfvec`. */
const MAX_VECTOR_INDEX = 2000;
const MAX_HALFVEC_INDEX = 4000;

/** PostgreSQL + pgvector adapter using cosine similarity. Needs pgvector 0.7 or newer. */
export class PgVectorStore implements VectorStore {
  readonly name: string;
  readonly pool: pg.Pool;
  private readonly ownsPool: boolean;
  private readonly index: 'hnsw' | 'ivfflat' | 'none';
  private readonly schema: string | undefined;
  private readonly tableName: string;
  /** Quoted, safe to put in SQL. */
  private readonly table: string;
  /** One row describing the embedding model. */
  private readonly infoTable: string;
  private iterativeScan: boolean | undefined;

  constructor(opts: PgVectorStoreOptions) {
    if (opts.pool) {
      this.pool = opts.pool;
      this.ownsPool = false;
    } else if (opts.connectionString) {
      this.pool = new pg.Pool({ connectionString: opts.connectionString });
      // Without a listener, a dropped idle connection would crash the process. The pool replaces it.
      this.pool.on('error', (err) => console.error('[rag-store-pgvector] idle connection error', err.message));
      this.ownsPool = true;
    } else {
      throw new Error('PgVectorStore needs `pool` or `connectionString`');
    }
    this.name = opts.name ?? 'pgvector';
    this.index = opts.index ?? 'hnsw';
    const match = /^(?:([A-Za-z_]\w{0,62})\.)?([A-Za-z_]\w{0,45})$/.exec(opts.table ?? 'rag_chunks');
    if (!match) {
      throw new Error(
        `Invalid table name "${opts.table}": use letters, digits and _ (max 46 characters), optionally "schema.table"`,
      );
    }
    this.schema = match[1];
    this.tableName = match[2]!;
    this.table = this.relation('');
    this.infoTable = this.relation('_info');
  }

  static fromUrl(connectionString: string, opts: Omit<PgVectorStoreOptions, 'pool' | 'connectionString'> = {}) {
    return new PgVectorStore({ ...opts, connectionString });
  }

  async init({ dimension }: { dimension: number }): Promise<void> {
    if (!Number.isInteger(dimension) || dimension < 1) throw new Error(`Invalid dimension ${dimension}`);
    if (this.index !== 'none' && dimension > MAX_HALFVEC_INDEX) {
      throw new Error(
        `pgvector cannot index ${dimension} dimensions (max ${MAX_HALFVEC_INDEX}). Use a smaller embedding or index: 'none'.`,
      );
    }
    await this.transaction(async (client) => {
      // Serialises concurrent init() calls: CREATE ... IF NOT EXISTS is not race-free on its own.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('rag-store-pgvector'))`);
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      if (this.schema) await client.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.table} (
          id text PRIMARY KEY,
          doc_id text NOT NULL,
          text text NOT NULL,
          metadata jsonb NOT NULL,
          embedding vector(${dimension}) NOT NULL
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.infoTable} (id int PRIMARY KEY CHECK (id = 1), info jsonb NOT NULL)`,
      );
      const { rows } = await client.query<{ dimension: number }>(
        `SELECT atttypmod AS dimension FROM pg_attribute WHERE attrelid = $1::regclass AND attname = 'embedding'`,
        [this.table],
      );
      if (rows[0]?.dimension !== dimension) {
        throw new Error(
          `Table ${this.table} holds ${rows[0]?.dimension}-dimensional vectors, but the embedder produces ${dimension}. Use another table.`,
        );
      }
      const idx = (suffix: string) => `"${this.tableName}_${suffix}"`;
      await client.query(`CREATE INDEX IF NOT EXISTS ${idx('doc_id_idx')} ON ${this.table} (doc_id)`);
      await client.query(
        `CREATE INDEX IF NOT EXISTS ${idx('metadata_idx')} ON ${this.table} USING gin (metadata jsonb_path_ops)`,
      );
      if (this.index !== 'none') {
        const { column, type } = this.vectorColumn(dimension);
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${idx(`${this.index}_idx`)} ON ${this.table} USING ${this.index} ((${column}) ${type}_cosine_ops)`,
        );
      }
    });
  }

  async upsert(chunks: ChunkWithVector[]): Promise<void> {
    // One statement cannot update a row twice, so the last chunk with an id wins.
    const rows = [...new Map(chunks.map((c) => [c.id, c])).values()];
    if (rows.length === 0) return;
    await this.pool.query(
      `INSERT INTO ${this.table} (id, doc_id, text, metadata, embedding)
       SELECT id, doc_id, text, metadata::jsonb, embedding::vector
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(id, doc_id, text, metadata, embedding)
       ON CONFLICT (id) DO UPDATE SET doc_id = EXCLUDED.doc_id, text = EXCLUDED.text,
         metadata = EXCLUDED.metadata, embedding = EXCLUDED.embedding`,
      [
        rows.map((c) => c.id),
        rows.map((c) => c.docId),
        rows.map((c) => c.text),
        rows.map((c) => JSON.stringify(c.metadata)),
        rows.map((c) => JSON.stringify(c.vector)),
      ],
    );
  }

  async search(vector: number[], { topK, filter, minScore }: SearchOptions): Promise<SearchHit[]> {
    if (topK < 1) return [];
    const { column, type } = this.vectorColumn(vector.length);
    const params: unknown[] = [JSON.stringify(vector), topK];
    const where = toSqlWhere(filter, params);
    const distance = `${column} <=> $1::${type}(${vector.length})`;
    const sql = `SELECT id, doc_id, text, metadata, 1 - (${distance}) AS score
      FROM ${this.table} WHERE ${where} ORDER BY ${distance} LIMIT $2`;

    const rows = await this.transaction(async (client) => {
      for (const setting of await this.searchSettings(client, topK)) await client.query(`SET LOCAL ${setting}`);
      return (await client.query<Row & { score: number }>(sql, params)).rows;
    });
    return rows
      .map((r) => ({ ...toChunk(r), score: Number.isNaN(r.score) ? 0 : r.score })) // NaN: an all-zero vector
      .filter((h) => minScore === undefined || h.score >= minScore)
      .sort((a, b) => b.score - a.score);
  }

  async deleteByDocId(docIds: string[]): Promise<void> {
    if (docIds.length === 0) return;
    await this.pool.query(`DELETE FROM ${this.table} WHERE doc_id = ANY($1::text[])`, [docIds]);
  }

  async deleteByFilter(filter: Filter): Promise<void> {
    const params: unknown[] = [];
    const where = toSqlWhere(filter, params);
    await this.pool.query(`DELETE FROM ${this.table} WHERE ${where}`, params);
  }

  async fetchByFilter(filter: Filter, limit: number): Promise<Chunk[]> {
    const params: unknown[] = [limit];
    const where = toSqlWhere(filter, params);
    const { rows } = await this.pool.query<Row>(
      `SELECT id, doc_id, text, metadata FROM ${this.table} WHERE ${where} LIMIT $1`,
      params,
    );
    return rows.map(toChunk);
  }

  async updateMetadata(filter: Filter, patch: Metadata): Promise<void> {
    const params: unknown[] = [JSON.stringify(patch)];
    const where = toSqlWhere(filter, params);
    await this.pool.query(`UPDATE ${this.table} SET metadata = metadata || $1::jsonb WHERE ${where}`, params);
  }

  async scan({ filter, limit, cursor }: ScanOptions): Promise<ScanPage> {
    const params: unknown[] = [limit + 1, cursor ?? null];
    const where = toSqlWhere(filter, params);
    const { rows } = await this.pool.query<Row>(
      `SELECT id, doc_id, text, metadata FROM ${this.table}
       WHERE ($2::text IS NULL OR id > $2::text) AND ${where} ORDER BY id LIMIT $1`,
      params,
    );
    const chunks = rows.slice(0, limit).map(toChunk);
    return { chunks, ...(rows.length > limit ? { cursor: chunks[chunks.length - 1]!.id } : {}) };
  }

  async getIndexInfo(): Promise<IndexInfo | undefined> {
    const found = await this.pool.query<{ t: string | null }>('SELECT to_regclass($1)::text AS t', [this.infoTable]);
    if (!found.rows[0]?.t) return undefined;
    const { rows } = await this.pool.query<{ info: IndexInfo }>(`SELECT info FROM ${this.infoTable}`);
    return rows[0]?.info;
  }

  async setIndexInfo(info: IndexInfo): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.infoTable} (id, info) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET info = EXCLUDED.info`,
      [JSON.stringify(info)],
    );
  }

  async ping(): Promise<void> {
    await this.pool.query(`SELECT 1 FROM ${this.table} LIMIT 1`);
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  private relation(suffix: string): string {
    return `${this.schema ? `"${this.schema}".` : ''}"${this.tableName}${suffix}"`;
  }

  /** The indexed expression. Must be identical in the index and in queries for the index to be used. */
  private vectorColumn(dimension: number): { column: string; type: 'vector' | 'halfvec' } {
    return this.index !== 'none' && dimension > MAX_VECTOR_INDEX
      ? { column: `embedding::halfvec(${dimension})`, type: 'halfvec' }
      : { column: 'embedding', type: 'vector' };
  }

  /**
   * An index scan returns a fixed number of candidates and filters them afterwards, so with a
   * filter it can come back with fewer than topK rows. Iterative scans keep going until it has enough.
   */
  private async searchSettings(client: pg.PoolClient, topK: number): Promise<string[]> {
    if (this.index === 'none') return [];
    if (this.iterativeScan === undefined) {
      const { rows } = await client.query<{ v: string }>(
        `SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'`,
      );
      const [major = 0, minor = 0] = (rows[0]?.v ?? '').split('.').map(Number);
      this.iterativeScan = major > 0 || minor >= 8;
    }
    if (this.index === 'ivfflat') return this.iterativeScan ? ['ivfflat.iterative_scan = relaxed_order'] : [];
    return [
      `hnsw.ef_search = ${Math.min(1000, Math.max(40, Math.ceil(topK)))}`,
      ...(this.iterativeScan ? ['hnsw.iterative_scan = strict_order'] : []),
    ];
  }

  private async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => {
        broken = e; // do not return a broken connection to the pool
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }
}

function toChunk(r: Row): Chunk {
  return { id: r.id, docId: r.doc_id, text: r.text, metadata: r.metadata };
}
