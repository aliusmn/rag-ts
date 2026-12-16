// Public interfaces of rag-core. Every adapter (vector store, embedder, parser,
// reranker) implements one of these; the core never imports a concrete driver.

export type MetadataValue = string | number | boolean | string[];
export type Metadata = Record<string, MetadataValue>;

export interface Chunk {
  /** `${docId}::${index}`, stable so re-ingesting a document overwrites its chunks. */
  id: string;
  docId: string;
  text: string;
  /** Source, title, tenant, tags, ... Always contains `docId`, `chunkIndex` and `contentHash`. */
  metadata: Metadata;
}

/**
 * A deliberately small, DB-neutral filter. Each adapter translates it to its own
 * query language (Qdrant payload filter, SQL `WHERE`, ...).
 *
 * Semantics, per key (all keys are ANDed):
 * - `must[key] = scalar`   → metadata[key] equals it (or, if metadata[key] is an array, contains it)
 * - `must[key] = array`    → metadata[key] matches ANY of the values (same rule as above)
 * - `mustNot[key] = scalar`→ metadata[key] does not equal / contain it (missing keys pass)
 * - `mustNot[key] = array` → metadata[key] matches NONE of the values (an empty array excludes nothing)
 */
export interface Filter {
  must?: Record<string, string | number | boolean | Array<string | number>>;
  mustNot?: Record<string, string | number | boolean | Array<string | number | boolean>>;
}

export interface SearchHit extends Chunk {
  score: number;
}

export type ChunkWithVector = Chunk & { vector: number[] };

export interface SearchOptions {
  topK: number;
  filter?: Filter;
  minScore?: number;
}

/** Who may read a document. An empty object means nobody. */
export type Acl = 'public' | { users?: string[]; groups?: string[] };

/** The person a search runs for. `{}` is an anonymous visitor, who only sees public documents. */
export interface Access {
  userId?: string;
  groups?: string[];
}

/** What the stored vectors were made with. Vectors from different models cannot be compared. */
export interface IndexInfo {
  dimension: number;
  modelId?: string;
  /** Set while `reindex()` is switching models, when the index holds vectors from both. */
  reindexing?: boolean;
}

export interface ScanOptions {
  filter?: Filter;
  limit: number;
  /** `cursor` from the previous page. Omit for the first page. */
  cursor?: string;
}

export interface ScanPage {
  chunks: Chunk[];
  /** Missing on the last page. */
  cursor?: string;
}

// 1. Vector store: the only part that knows about Qdrant / pgvector / etc.
export interface VectorStore {
  readonly name: string;
  /** Create the collection/table if missing. Must be idempotent. */
  init(opts: { dimension: number }): Promise<void>;
  upsert(chunks: ChunkWithVector[]): Promise<void>;
  /** Results sorted by score, highest first. Higher score = more similar. */
  search(vector: number[], opts: SearchOptions): Promise<SearchHit[]>;
  deleteByDocId(docIds: string[]): Promise<void>;
  deleteByFilter?(filter: Filter): Promise<void>;
  /** Used for change detection and (later) context expansion. */
  fetchByFilter?(filter: Filter, limit: number): Promise<Chunk[]>;
  /** Merges `patch` into the metadata of matching chunks, leaving other keys and vectors alone. */
  updateMetadata?(filter: Filter, patch: Metadata): Promise<void>;
  /** Pages through all matching chunks in a stable order. Used by `reindex()`. */
  scan?(opts: ScanOptions): Promise<ScanPage>;
  /** Returns what `setIndexInfo` stored; `undefined` if nothing was stored or the collection does not exist yet. */
  getIndexInfo?(): Promise<IndexInfo | undefined>;
  setIndexInfo?(info: IndexInfo): Promise<void>;
  /** Lightweight connectivity check used by `GET /health`. */
  ping?(): Promise<void>;
  close?(): Promise<void>;
}

// 2. Embedder: usually wrapped from a Vercel AI SDK model via `aiSdkEmbedder`.
export interface Embedder {
  readonly dimension: number;
  /** Optional model identifier, stored for consistency checks. */
  readonly modelId?: string;
  embedMany(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

// 3. Chunker: splits text into pieces.
export interface ChunkPiece {
  text: string;
  metadata: Metadata;
}
export interface Chunker {
  /** May be async, e.g. for chunkers that call an embedding model. */
  split(text: string, meta: Metadata): ChunkPiece[] | Promise<ChunkPiece[]>;
  /** Implement this to handle table sections too; otherwise they go to the default `TableChunker`. */
  splitTable?(table: TableData, meta: Metadata): ChunkPiece[] | Promise<ChunkPiece[]>;
}
/**
 * Picks a chunker per parsed section. `section.metadata` already includes the document's
 * own metadata and `source`. Return `undefined` to use the automatic choice.
 */
export type ChunkerSelector = (section: ParsedSection) => Chunker | undefined;

// 4. Parser: turns a source (text, table, file, URL) into sections.
export type TableCell = string | number | boolean | Date | null;

export interface TableData {
  columns: string[];
  /** One array per row, in column order. Short rows are padded with empty cells. */
  rows: (TableCell | undefined)[][];
  /** Shown in every chunk, so a chunk says which table it came from. */
  title?: string;
  sheet?: string;
}

export type ParserInput =
  | { kind: 'text'; text: string; format?: 'text' | 'markdown' | 'html' }
  | { kind: 'table'; table: TableData }
  | { kind: 'file'; data: Uint8Array; filename: string; mimeType?: string }
  | { kind: 'url'; url: string };

export interface ParsedSection {
  text: string;
  /** Set for tabular data; `text` is then ignored. */
  table?: TableData;
  metadata: Metadata;
}

export interface Parser {
  readonly name?: string;
  supports(input: ParserInput): boolean;
  parse(input: ParserInput): Promise<ParsedSection[]>;
}

// 5. Reranker (optional): reorders search results.
export interface Reranker {
  rerank(query: string, hits: SearchHit[], topN: number): Promise<SearchHit[]>;
}

// ---------------------------------------------------------------------------
// Pipeline types

export interface IngestDocument {
  docId: string;
  input: ParserInput;
  metadata?: Metadata;
  /**
   * Who may read the document; enforced when a search passes `access`. When omitted, a
   * document that is already stored keeps its ACL.
   */
  acl?: Acl;
  /** Re-ingest even if the content hash did not change. */
  force?: boolean;
}

export interface WriteOptions {
  /**
   * Restricts the call to documents matching this filter, e.g. `{ must: { tenantId: 't1' } }`.
   * Ingest writes the filter's single `must` values into the metadata and fails with `FORBIDDEN`
   * if the document, or a stored one with the same docId, falls outside the scope. Deletes skip
   * documents outside it.
   */
  scope?: Filter;
}

export interface IngestResult {
  docId: string;
  chunks: number;
  skipped: boolean;
  durationMs: number;
}

/** Work handed to your queue. Plain JSON, unless a document holds file bytes (`kind: 'file'`). */
export interface IngestJob {
  jobId: string;
  documents: IngestDocument[];
  scope?: Filter;
}

export interface JobStatus {
  jobId: string;
  /** `partial`: some documents failed. `failed`: all of them did. */
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  documents: {
    docId: string;
    status: 'queued' | 'done' | 'skipped' | 'failed';
    chunks?: number;
    error?: { code: string; message: string };
  }[];
  createdAt: string;
  updatedAt: string;
  scope?: Filter;
}

/** Where job statuses are kept. `set` replaces the whole status. */
export interface JobStore {
  get(jobId: string): Promise<JobStatus | undefined>;
  set(job: JobStatus): Promise<void>;
}

export interface ReindexOptions {
  /** Only re-embed matching chunks. Not allowed when the embedding model changed. */
  filter?: Filter;
  /**
   * Copy chunks from this store into the configured one, embedding them on the way. Use it to
   * move to a model with another dimension, or to another database, without downtime.
   */
  from?: VectorStore;
  /** Called after every batch with the number of chunks done so far. */
  onProgress?: (chunks: number) => void;
}

export interface ReindexResult {
  chunks: number;
  durationMs: number;
}

export interface RetrieveOptions {
  /** Only return documents this person may read. Without it, ACLs are not checked. */
  access?: Access;
  topK?: number;
  filter?: Filter;
  minScore?: number;
}

export interface PromptInput {
  question: string;
  /** Numbered, formatted context built from the retrieved chunks. */
  context: string;
  hits: SearchHit[];
}

export interface AnswerOptions extends RetrieveOptions {
  /** Extra system instructions appended to the default system prompt. */
  system?: string;
  abortSignal?: AbortSignal;
}

export interface AnswerResult {
  /** The chunks the answer was grounded on, in the order they were numbered in the context. */
  sources: SearchHit[];
  /** Streamed answer text. Can be consumed once. */
  textStream: AsyncIterable<string>;
  /** Resolves to the full answer text once the stream has finished. */
  text: Promise<string>;
}
