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
import { QdrantClient } from '@qdrant/js-client-rest';
import { metadataPath, toQdrantFilter } from './filter.js';
import { uuidV5 } from './uuid.js';

export { toQdrantFilter } from './filter.js';

export type QdrantIndexType = 'keyword' | 'integer' | 'float' | 'bool' | 'datetime';

export interface QdrantStoreOptions {
  /** Server URL, e.g. `http://localhost:6333`. Not needed when `client` is given. */
  url?: string;
  apiKey?: string;
  /** An existing client to reuse. */
  client?: QdrantClient;
  collection: string;
  /** Both rank higher scores first. Default `Cosine`. */
  distance?: 'Cosine' | 'Dot';
  /**
   * Metadata keys to index, e.g. `{ tenantId: 'keyword' }`. Index the keys you filter on:
   * it speeds up large collections. `docId` and `acl` are always indexed.
   */
  payloadIndexes?: Record<string, QdrantIndexType>;
  /** Store name reported by `/health`. Default "qdrant". */
  name?: string;
}

interface Payload {
  chunkId: string;
  docId: string;
  text: string;
  metadata: Metadata;
}

/**
 * Qdrant adapter. Point ids must be UUIDs, so each chunk id maps to a deterministic
 * UUID v5 and the original id is kept in the payload.
 */
export class QdrantStore implements VectorStore {
  readonly name: string;
  readonly client: QdrantClient;
  readonly collection: string;
  private readonly distance: 'Cosine' | 'Dot';
  private readonly payloadIndexes: Record<string, QdrantIndexType>;

  constructor(opts: QdrantStoreOptions) {
    if (!opts.client && !opts.url) throw new Error('QdrantStore needs `url` or `client`');
    this.name = opts.name ?? 'qdrant';
    this.client =
      opts.client ??
      new QdrantClient({ url: opts.url!, ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}) });
    this.collection = opts.collection;
    this.distance = opts.distance ?? 'Cosine';
    this.payloadIndexes = { docId: 'keyword', acl: 'keyword', ...opts.payloadIndexes };
  }

  async init({ dimension }: { dimension: number }): Promise<void> {
    if (!(await this.exists())) {
      try {
        await this.client.createCollection(this.collection, { vectors: { size: dimension, distance: this.distance } });
      } catch (err) {
        // Another process may have created it in the meantime.
        if (!(await this.exists())) throw err;
      }
    }
    const { config } = await this.collectionInfo();
    const vectors = config.params.vectors;
    const size = vectors && typeof vectors.size === 'number' ? vectors.size : undefined;
    if (size !== dimension) {
      throw new Error(
        `Qdrant collection "${this.collection}" holds ${size ?? 'named'}-dimensional vectors, but the embedder produces ${dimension}. Use another collection.`,
      );
    }
    await this.client.createPayloadIndex(this.collection, { field_name: 'docId', field_schema: 'keyword', wait: true });
    for (const [key, type] of Object.entries(this.payloadIndexes)) {
      await this.client.createPayloadIndex(this.collection, {
        field_name: metadataPath(key),
        field_schema: type,
        wait: true,
      });
    }
  }

  async upsert(chunks: ChunkWithVector[]): Promise<void> {
    if (chunks.length === 0) return;
    const points = await Promise.all(
      chunks.map(async ({ id, docId, text, metadata, vector }) => ({
        id: await uuidV5(id),
        vector,
        payload: { chunkId: id, docId, text, metadata } satisfies Payload,
      })),
    );
    await this.client.upsert(this.collection, { wait: true, points });
  }

  async search(vector: number[], { topK, filter, minScore }: SearchOptions): Promise<SearchHit[]> {
    const qFilter = toQdrantFilter(filter);
    if (!qFilter || topK < 1) return [];
    const { points } = await this.client.query(this.collection, {
      query: vector,
      limit: topK,
      filter: qFilter,
      with_payload: true,
      ...(minScore !== undefined ? { score_threshold: minScore } : {}),
    });
    return points.map((p) => ({ ...toChunk(p.payload), score: p.score }));
  }

  async deleteByDocId(docIds: string[]): Promise<void> {
    if (docIds.length === 0) return;
    await this.client.delete(this.collection, {
      wait: true,
      filter: { must: [{ key: 'docId', match: { any: docIds } }] },
    });
  }

  async deleteByFilter(filter: Filter): Promise<void> {
    const qFilter = toQdrantFilter(filter);
    if (!qFilter) return;
    await this.client.delete(this.collection, { wait: true, filter: qFilter });
  }

  async fetchByFilter(filter: Filter, limit: number): Promise<Chunk[]> {
    const qFilter = toQdrantFilter(filter);
    if (!qFilter || limit < 1) return [];
    const { points } = await this.client.scroll(this.collection, { filter: qFilter, limit, with_payload: true });
    return points.map((p) => toChunk(p.payload));
  }

  async updateMetadata(filter: Filter, patch: Metadata): Promise<void> {
    const qFilter = toQdrantFilter(filter);
    if (!qFilter) return;
    await this.client.setPayload(this.collection, { payload: patch, key: 'metadata', filter: qFilter, wait: true });
  }

  async scan({ filter, limit, cursor }: ScanOptions): Promise<ScanPage> {
    const qFilter = toQdrantFilter(filter);
    if (!qFilter) return { chunks: [] };
    const page = await this.client.scroll(this.collection, {
      filter: qFilter,
      limit,
      with_payload: true,
      ...(cursor !== undefined ? { offset: cursor } : {}),
    });
    return {
      chunks: page.points.map((p) => toChunk(p.payload)),
      ...(typeof page.next_page_offset === 'string' ? { cursor: page.next_page_offset } : {}),
    };
  }

  /** Kept in the collection's metadata, which needs Qdrant 1.16 or newer. */
  async getIndexInfo(): Promise<IndexInfo | undefined> {
    if (!(await this.exists())) return undefined;
    const { config } = await this.collectionInfo();
    const info = config.metadata?.ragIndexInfo as (IndexInfo & { modelId?: string | null }) | null | undefined;
    if (!info) return undefined;
    return {
      dimension: info.dimension,
      ...(info.modelId ? { modelId: info.modelId } : {}),
      ...(info.reindexing ? { reindexing: true } : {}),
    };
  }

  async setIndexInfo(info: IndexInfo): Promise<void> {
    // Every field is written, in case the server merges objects instead of replacing them.
    const { dimension, modelId = null, reindexing = false } = info;
    await this.client.updateCollection(this.collection, {
      metadata: { ragIndexInfo: { dimension, modelId, reindexing } },
    });
  }

  async ping(): Promise<void> {
    if (!(await this.exists())) throw new Error(`Qdrant collection "${this.collection}" does not exist`);
  }

  /** Qdrant briefly answers 500 while another process is still creating the collection. */
  private async collectionInfo() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.getCollection(this.collection);
      } catch (err) {
        if (attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 100 * attempt));
      }
    }
  }

  private async exists(): Promise<boolean> {
    return (await this.client.collectionExists(this.collection)).exists;
  }
}

function toChunk(payload: Record<string, unknown> | null | undefined): Chunk {
  const { chunkId, docId, text, metadata } = payload as unknown as Payload;
  return { id: chunkId, docId, text, metadata };
}
