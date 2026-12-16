import type { Chunk, ChunkWithVector, Embedder, Filter, IndexInfo, SearchHit, VectorStore } from '../src/index.js';
import { cosineSimilarity, matchesFilter } from '../src/index.js';

/** Deterministic bag-of-words embedder: texts sharing words get similar vectors. */
export function fakeEmbedder(dimension = 64): Embedder & { calls: string[][] } {
  const vec = (text: string) => {
    const v = new Array<number>(dimension).fill(0);
    for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      let h = 0;
      for (const ch of w) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
      v[h % dimension]! += 1;
    }
    return v;
  };
  const calls: string[][] = [];
  return {
    dimension,
    modelId: 'fake',
    calls,
    async embedMany(texts) {
      calls.push(texts);
      return texts.map(vec);
    },
    async embedQuery(text) {
      return vec(text);
    },
  };
}

/** Minimal store for core tests (the real one lives in rag-store-memory). */
export function tinyStore(): VectorStore & { rows: Map<string, ChunkWithVector> } {
  const rows = new Map<string, ChunkWithVector>();
  let info: IndexInfo | undefined;
  return {
    name: 'tiny',
    rows,
    async init() {},
    async upsert(chunks) {
      for (const c of chunks) rows.set(c.id, c);
    },
    async search(vector, { topK, filter, minScore }) {
      const hits: SearchHit[] = [];
      for (const r of rows.values()) {
        if (!matchesFilter(r.metadata, filter)) continue;
        const score = cosineSimilarity(vector, r.vector);
        if (minScore !== undefined && score < minScore) continue;
        const { vector: _v, ...chunk } = r;
        hits.push({ ...chunk, score });
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, topK);
    },
    async deleteByDocId(ids) {
      for (const [k, r] of rows) if (ids.includes(r.docId)) rows.delete(k);
    },
    async updateMetadata(filter, patch) {
      for (const r of rows.values()) if (matchesFilter(r.metadata, filter)) Object.assign(r.metadata, patch);
    },
    async deleteByFilter(filter) {
      for (const [k, r] of rows) if (matchesFilter(r.metadata, filter)) rows.delete(k);
    },
    async scan({ filter, limit, cursor }) {
      const matching = [...rows.keys()].sort().filter((k) => matchesFilter(rows.get(k)!.metadata, filter));
      const left = matching.filter((k) => cursor === undefined || k > cursor);
      const chunks = left.slice(0, limit).map((k) => {
        const { vector: _v, ...chunk } = rows.get(k)!;
        return chunk;
      });
      return { chunks, ...(left.length > limit ? { cursor: chunks[chunks.length - 1]!.id } : {}) };
    },
    async getIndexInfo() {
      return info;
    },
    async setIndexInfo(next) {
      info = next;
    },
    async fetchByFilter(filter: Filter, limit: number) {
      const out: Chunk[] = [];
      for (const r of rows.values()) {
        if (out.length >= limit) break;
        if (matchesFilter(r.metadata, filter)) {
          const { vector: _v, ...chunk } = r;
          out.push(chunk);
        }
      }
      return out;
    },
  };
}
