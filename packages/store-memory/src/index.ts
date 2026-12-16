import {
  cosineSimilarity,
  matchesFilter,
  type Chunk,
  type ChunkWithVector,
  type Filter,
  type IndexInfo,
  type Metadata,
  type ScanOptions,
  type ScanPage,
  type SearchHit,
  type SearchOptions,
  type VectorStore,
} from '@aliusmn/rag-core';

export interface MemoryStoreOptions {
  /** Store name reported by `/health`. Default "memory". */
  name?: string;
}

/**
 * In-memory VectorStore using brute-force cosine similarity. Meant for development
 * and tests: data is lost on restart and search is O(n).
 */
export class MemoryStore implements VectorStore {
  readonly name: string;
  private readonly rows = new Map<string, ChunkWithVector>();
  private dimension: number | undefined;
  private info: IndexInfo | undefined;

  constructor(opts: MemoryStoreOptions = {}) {
    this.name = opts.name ?? 'memory';
  }

  /** Number of stored chunks. */
  get size(): number {
    return this.rows.size;
  }

  async init({ dimension }: { dimension: number }): Promise<void> {
    if (this.dimension !== undefined && this.dimension !== dimension && this.rows.size > 0) {
      throw new Error(
        `MemoryStore already holds ${this.dimension}-dimensional vectors; cannot switch to ${dimension}. Clear it first.`,
      );
    }
    this.dimension = dimension;
  }

  async upsert(chunks: ChunkWithVector[]): Promise<void> {
    for (const c of chunks) this.checkVector(c.vector);
    for (const c of chunks) {
      this.rows.set(c.id, { ...c, metadata: structuredClone(c.metadata), vector: [...c.vector] });
    }
  }

  async search(vector: number[], { topK, filter, minScore }: SearchOptions): Promise<SearchHit[]> {
    this.checkVector(vector);
    const hits: SearchHit[] = [];
    for (const row of this.rows.values()) {
      if (!matchesFilter(row.metadata, filter)) continue;
      const score = cosineSimilarity(vector, row.vector);
      if (minScore !== undefined && score < minScore) continue;
      hits.push({ ...toChunk(row), score });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, Math.max(0, topK));
  }

  async deleteByDocId(docIds: string[]): Promise<void> {
    if (docIds.length === 0) return;
    const ids = new Set(docIds);
    for (const [key, row] of this.rows) if (ids.has(row.docId)) this.rows.delete(key);
  }

  async deleteByFilter(filter: Filter): Promise<void> {
    for (const [key, row] of this.rows) if (matchesFilter(row.metadata, filter)) this.rows.delete(key);
  }

  async fetchByFilter(filter: Filter, limit: number): Promise<Chunk[]> {
    const out: Chunk[] = [];
    for (const row of this.rows.values()) {
      if (out.length >= limit) break;
      if (matchesFilter(row.metadata, filter)) out.push(toChunk(row));
    }
    return out;
  }

  async updateMetadata(filter: Filter, patch: Metadata): Promise<void> {
    for (const row of this.rows.values()) {
      if (matchesFilter(row.metadata, filter)) Object.assign(row.metadata, structuredClone(patch));
    }
  }

  async scan({ filter, limit, cursor }: ScanOptions): Promise<ScanPage> {
    const left = [...this.rows.values()]
      .filter((r) => (cursor === undefined || r.id > cursor) && matchesFilter(r.metadata, filter))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const chunks = left.slice(0, limit).map(toChunk);
    return { chunks, ...(left.length > limit ? { cursor: chunks[chunks.length - 1]!.id } : {}) };
  }

  async getIndexInfo(): Promise<IndexInfo | undefined> {
    return this.info && { ...this.info };
  }

  async setIndexInfo(info: IndexInfo): Promise<void> {
    this.info = { ...info };
  }

  async ping(): Promise<void> {}

  /** Removes everything (handy between tests). */
  clear(): void {
    this.rows.clear();
    this.info = undefined;
  }

  private checkVector(v: number[]): void {
    if (this.dimension === undefined) throw new Error('MemoryStore.init() must be called first');
    if (v.length !== this.dimension) {
      throw new Error(`Vector has ${v.length} dimensions, store expects ${this.dimension}`);
    }
  }
}

function toChunk(row: ChunkWithVector): Chunk {
  return { id: row.id, docId: row.docId, text: row.text, metadata: structuredClone(row.metadata) };
}
