import { streamText, type LanguageModel } from 'ai';
import { ACL_KEY, accessFilter, aclToPrincipals } from './access.js';
import { MarkdownChunker } from './chunkers/markdown.js';
import { RecursiveChunker } from './chunkers/recursive.js';
import { TableChunker } from './chunkers/table.js';
import { RagError } from './errors.js';
import { MemoryJobStore, queuedStatus, runIngestJob } from './jobs.js';
import { textParser } from './parsers/builtin.js';
import { assertFilter, matchesFilter, mergeFilters } from './filter.js';
import type {
  Access,
  Acl,
  AnswerOptions,
  AnswerResult,
  Chunk,
  ChunkPiece,
  ChunkWithVector,
  Chunker,
  ChunkerSelector,
  Embedder,
  Filter,
  IndexInfo,
  IngestDocument,
  IngestJob,
  IngestResult,
  JobStatus,
  JobStore,
  Metadata,
  ParsedSection,
  Parser,
  PromptInput,
  ReindexOptions,
  ReindexResult,
  Reranker,
  RetrieveOptions,
  SearchHit,
  VectorStore,
  WriteOptions,
} from './types.js';
import { chunkArray, mapWithConcurrency, withRetry } from './util/async.js';
import { sha256Hex, stableStringify } from './util/hash.js';
import { normalizeText } from './util/normalize.js';
import { normalizeTable } from './util/table.js';

export interface IngestConfig {
  /** Chunks per embedding call. Default 64. */
  batchSize?: number;
  /** Embedding calls in flight at once. Default 2. */
  concurrency?: number;
  /** Retries per failed embedding batch (exponential backoff). Default 3. */
  retries?: number;
  /** Delay before the first retry. Default 500 ms. */
  retryDelayMs?: number;
  /**
   * Puts a job on your own queue (BullMQ, Cloudflare Queues, ...). The worker passes it to
   * `rag.runJob(job)`. Enables `rag.enqueue()`, and makes `POST /ingest` answer `202`.
   */
  enqueue?: (job: IngestJob) => unknown;
  /** Default: in this process's memory. Use a shared store if jobs run in another process. */
  jobStore?: JobStore;
  /** Times `runJob()` tries a failed document again. Default 2. */
  jobRetries?: number;
  /** Called after every document, including skipped ones. */
  onIngested?: (result: IngestResult) => void | Promise<void>;
}

export interface RetrievalConfig {
  /** Default number of chunks returned. Default 5. */
  topK?: number;
  /** Default minimum similarity score. Default: none. */
  minScore?: number;
  /** Candidates fetched before reranking. Default `topK * 4`. Only used with a reranker. */
  rerankCandidates?: number;
}

export interface RagConfig {
  store: VectorStore;
  embedder: Embedder;
  /** Language model used by `answer()`. Optional if you only ingest/retrieve. */
  model?: LanguageModel;
  /**
   * One chunker for every document, or a function that picks one per section. When omitted
   * (or when the function returns `undefined`), Markdown/HTML sections use `MarkdownChunker`
   * tables use `TableChunker` and everything else `RecursiveChunker` (800 tokens, 100 overlap).
   */
  chunker?: Chunker | ChunkerSelector;
  /** Extra parsers, tried in order before the built-in text/Markdown/HTML parser. */
  parsers?: Parser[];
  reranker?: Reranker;
  /**
   * Asks an external permission system which of these documents may be read; return the allowed
   * ids. Runs on every search, after the filter and ACL, and before reranking.
   */
  authorize?: (docIds: string[], access: Access | undefined) => string[] | Promise<string[]>;
  retrieval?: RetrievalConfig;
  ingest?: IngestConfig;
  /** Builds the user prompt for `answer()`. */
  prompt?: (input: PromptInput) => string;
  /** System prompt for `answer()`. `null` sends none. */
  system?: string | null;
  /** Formats retrieved chunks into the `context` string given to `prompt`. */
  formatContext?: (hits: SearchHit[]) => string;
}

export interface Rag {
  readonly store: VectorStore;
  readonly embedder: Embedder;
  /** Creates the collection/table. Idempotent; other methods call it lazily if needed. */
  init(): Promise<void>;
  ingest(doc: IngestDocument, opts?: WriteOptions): Promise<IngestResult>;
  ingest(docs: IngestDocument[], opts?: WriteOptions): Promise<IngestResult[]>;
  /** Whether `ingest.enqueue` is configured. */
  readonly canEnqueue: boolean;
  /** Queues documents through `ingest.enqueue` and returns at once. */
  enqueue(docs: IngestDocument | IngestDocument[], opts?: WriteOptions): Promise<{ jobId: string }>;
  /**
   * Runs a queued job in your worker. A failed document is retried and then recorded in the
   * returned status; it does not stop the others or throw. Safe to run again.
   */
  runJob(job: IngestJob): Promise<JobStatus>;
  /** Status of a job; `undefined` if unknown, or created under another `scope`. */
  getJob(jobId: string, opts?: WriteOptions): Promise<JobStatus | undefined>;
  /**
   * Embeds stored chunks again from their text, without parsing or chunking. Needed after
   * changing the embedding model. Pause ingestion while it runs.
   */
  reindex(opts?: ReindexOptions): Promise<ReindexResult>;
  /** Changes who may read a document, without embedding it again. */
  updateAccess(docId: string, acl: Acl, opts?: WriteOptions): Promise<void>;
  /** Deletes documents and all their chunks. */
  remove(docIds: string | string[], opts?: WriteOptions): Promise<void>;
  /** Retrieval only, no LLM. */
  retrieve(query: string, opts?: RetrieveOptions): Promise<SearchHit[]>;
  /** Retrieval + streamed LLM answer. */
  answer(question: string, opts?: AnswerOptions): Promise<AnswerResult>;
  /** Checks that the vector store is reachable. */
  health(): Promise<{ ok: boolean; store: string; error?: string }>;
  close(): Promise<void>;
}

/** Metadata keys the core sets on every chunk; user metadata cannot override them. */
export const RESERVED_METADATA_KEYS = ['docId', 'chunkIndex', 'contentHash', 'ingestedAt', ACL_KEY] as const;

export const DEFAULT_SYSTEM_PROMPT =
  'You answer questions using only the provided context. ' +
  'If the context does not contain the answer, say that you could not find it in the documents. ' +
  'Cite the sources you used by their number, like [1]. ' +
  'Answer in the same language as the question.';

export function defaultPrompt({ question, context }: PromptInput): string {
  return `Context:\n${context || '(no relevant documents found)'}\n\nQuestion: ${question}`;
}

export function defaultFormatContext(hits: SearchHit[]): string {
  return hits
    .map((h, i) => {
      const label = h.metadata.title ?? h.metadata.source ?? h.docId;
      return `[${i + 1}] ${String(label)}\n${h.text}`;
    })
    .join('\n\n');
}

export function createRag(config: RagConfig): Rag {
  const { store, embedder } = config;
  const parsers: Parser[] = [...(config.parsers ?? []), textParser()];
  const recursive = new RecursiveChunker();
  const markdown = new MarkdownChunker();
  const tables = new TableChunker();
  const ingestCfg = {
    batchSize: config.ingest?.batchSize ?? 64,
    concurrency: config.ingest?.concurrency ?? 2,
    retries: config.ingest?.retries ?? 3,
    retryDelayMs: config.ingest?.retryDelayMs ?? 500,
  };
  const retrievalCfg = { topK: config.retrieval?.topK ?? 5, minScore: config.retrieval?.minScore };

  const indexInfo = (): IndexInfo => ({
    dimension: embedder.dimension,
    ...(embedder.modelId !== undefined ? { modelId: embedder.modelId } : {}),
  });

  /** Creates the index and refuses to use one that was built with another embedding model. */
  async function openIndex(): Promise<void> {
    const stored = await store.getIndexInfo?.();
    if (stored) {
      checkDimension(stored);
      if (stored.reindexing) {
        throw new RagError(
          'EMBEDDING_MISMATCH',
          `Store "${store.name}" has an unfinished reindex. Run rag.reindex() to complete it.`,
        );
      }
      if (modelChanged(stored)) {
        throw new RagError(
          'EMBEDDING_MISMATCH',
          `Store "${store.name}" was built with embedding model "${stored.modelId}", but "${embedder.modelId}" is configured. ` +
            'Run rag.reindex() to embed the stored chunks again, or switch back.',
        );
      }
    }
    await store.init({ dimension: embedder.dimension });
    if (!stored || (stored.modelId === undefined && embedder.modelId !== undefined)) {
      await store.setIndexInfo?.(indexInfo());
    }
  }

  const modelChanged = (stored: IndexInfo) =>
    stored.modelId !== undefined && embedder.modelId !== undefined && stored.modelId !== embedder.modelId;

  function checkDimension(stored: IndexInfo): void {
    if (stored.dimension === embedder.dimension) return;
    throw new RagError(
      'EMBEDDING_MISMATCH',
      `Store "${store.name}" holds ${stored.dimension}-dimensional vectors, but the embedder produces ${embedder.dimension}. ` +
        'Configure a new collection or table and fill it with rag.reindex({ from: oldStore }).',
    );
  }

  let initPromise: Promise<void> | undefined;
  const init = () => {
    initPromise ??= openIndex().catch((err) => {
      initPromise = undefined; // allow a retry after e.g. the DB comes up
      throw err;
    });
    return initPromise;
  };

  const chunkerFor = (section: ParsedSection): Chunker => {
    const chosen = typeof config.chunker === 'function' ? config.chunker(section) : config.chunker;
    return chosen ?? (section.metadata.format === 'markdown' ? markdown : recursive);
  };

  async function embedAll(texts: string[]): Promise<number[][]> {
    const batches = chunkArray(texts, ingestCfg.batchSize);
    const results = await mapWithConcurrency(batches, ingestCfg.concurrency, (batch) =>
      withRetry(
        async () => {
          const vectors = await embedder.embedMany(batch);
          if (vectors.length !== batch.length) {
            throw new RagError(
              'ADAPTER_ERROR',
              `Embedder returned ${vectors.length} vectors for ${batch.length} texts`,
            );
          }
          return vectors;
        },
        { retries: ingestCfg.retries, baseDelayMs: ingestCfg.retryDelayMs },
      ),
    );
    return results.flat();
  }

  async function embedChunks(chunks: Chunk[]): Promise<ChunkWithVector[]> {
    const vectors = await embedAll(chunks.map((c) => c.text));
    return chunks.map((c, i) => {
      const vector = vectors[i]!;
      if (vector.length !== embedder.dimension) {
        throw new RagError(
          'ADAPTER_ERROR',
          `Embedder returned a ${vector.length}-dimensional vector, expected ${embedder.dimension}`,
        );
      }
      return { ...c, vector };
    });
  }

  async function ingestOne(doc: IngestDocument): Promise<IngestResult> {
    const started = Date.now();
    if (!doc.docId || typeof doc.docId !== 'string') {
      throw new RagError('INVALID_INPUT', 'docId must be a non-empty string');
    }
    const parser = parsers.find((p) => p.supports(doc.input));
    if (!parser) {
      const what = doc.input.kind === 'file' ? `file "${doc.input.filename}"` : `input of kind "${doc.input.kind}"`;
      throw new RagError('NO_PARSER', `No parser supports ${what}. Add one via createRag({ parsers }).`);
    }

    // 1-2. Parse + normalise.
    const sections = (await parser.parse(doc.input))
      .map((s): ParsedSection =>
        s.table
          ? { text: '', table: normalizeTable(s.table), metadata: s.metadata }
          : { text: normalizeText(s.text), metadata: s.metadata },
      )
      .filter((s) => s.table || s.text.length > 0);

    // 3. Change detection: skip if the stored version has the same hash.
    const contentHash = await sha256Hex(stableStringify({ sections, metadata: doc.metadata ?? {} }));
    const [existing] = (await store.fetchByFilter?.({ must: { docId: doc.docId } }, 1)) ?? [];
    const storedAcl = existing?.metadata[ACL_KEY];
    const acl = doc.acl !== undefined ? aclToPrincipals(doc.acl) : storedAcl;
    if (!doc.force && existing?.metadata.contentHash === contentHash) {
      const aclChanged = acl !== undefined && stableStringify(acl) !== stableStringify(storedAcl);
      if (!aclChanged || store.updateMetadata) {
        if (aclChanged) await store.updateMetadata!({ must: { docId: doc.docId } }, { [ACL_KEY]: acl });
        const result: IngestResult = { docId: doc.docId, chunks: 0, skipped: true, durationMs: Date.now() - started };
        await config.ingest?.onIngested?.(result);
        return result;
      }
    }

    // 4. Chunk.
    const source =
      doc.metadata?.source ??
      (doc.input.kind === 'file' ? doc.input.filename : doc.input.kind === 'url' ? doc.input.url : doc.input.kind);
    const ingestedAt = new Date().toISOString();
    const userMeta = stripReserved(doc.metadata ?? {});
    const pieces: ChunkPiece[] = [];
    for (const s of sections) {
      const section: ParsedSection = { ...s, metadata: { ...s.metadata, source, ...userMeta } };
      const chunker = chunkerFor(section);
      const split = section.table
        ? await (chunker.splitTable ? chunker : tables).splitTable!(section.table, section.metadata)
        : await chunker.split(section.text, section.metadata);
      for (const p of split) pieces.push(p);
    }
    const chunks: Chunk[] = pieces.map((p, i) => ({
      id: `${doc.docId}::${i}`,
      docId: doc.docId,
      text: p.text,
      metadata: {
        ...stripReserved(p.metadata),
        docId: doc.docId,
        chunkIndex: i,
        contentHash,
        ingestedAt,
        ...(acl !== undefined ? { [ACL_KEY]: acl } : {}),
      },
    }));

    // 5. Embed (before touching the store, so a failed embed leaves the old version intact).
    const withVectors = await embedChunks(chunks);

    // 6-7. Replace the old version: delete all its chunks, then upsert the new ones.
    await store.deleteByDocId([doc.docId]);
    for (const batch of chunkArray(withVectors, ingestCfg.batchSize)) await store.upsert(batch);

    const result: IngestResult = {
      docId: doc.docId,
      chunks: chunks.length,
      skipped: false,
      durationMs: Date.now() - started,
    };
    await config.ingest?.onIngested?.(result);
    return result;
  }

  /** Puts a document inside `scope`, or throws if it cannot be. */
  async function applyScope(doc: IngestDocument, scope: Filter | undefined): Promise<IngestDocument> {
    if (!scope) return doc;
    assertFilter(scope);
    if (!store.fetchByFilter) {
      throw new RagError('UNSUPPORTED', `Store "${store.name}" does not support ingest with a scope`);
    }
    const metadata: Metadata = { ...doc.metadata };
    for (const [key, value] of Object.entries(scope.must ?? {})) if (!Array.isArray(value)) metadata[key] = value;
    const [existing] = await store.fetchByFilter({ must: { docId: doc.docId } }, 1);
    if (
      !matchesFilter({ ...metadata, docId: doc.docId }, scope) ||
      (existing && !matchesFilter(existing.metadata, scope))
    ) {
      throw new RagError('FORBIDDEN', `Not allowed to write document "${doc.docId}"`);
    }
    return { ...doc, metadata };
  }

  async function ingest(doc: IngestDocument, opts?: WriteOptions): Promise<IngestResult>;
  async function ingest(docs: IngestDocument[], opts?: WriteOptions): Promise<IngestResult[]>;
  async function ingest(
    docs: IngestDocument | IngestDocument[],
    { scope }: WriteOptions = {},
  ): Promise<IngestResult | IngestResult[]> {
    await init();
    if (!Array.isArray(docs)) return ingestOne(await applyScope(docs, scope));
    assertUniqueIds(docs);
    // Check everything first, so a forbidden document does not leave the batch half written.
    const scoped: IngestDocument[] = [];
    for (const d of docs) scoped.push(await applyScope(d, scope));
    const results: IngestResult[] = [];
    for (const d of scoped) results.push(await ingestOne(d));
    return results;
  }

  const jobStore = config.ingest?.jobStore ?? new MemoryJobStore();

  async function enqueue(
    docs: IngestDocument | IngestDocument[],
    { scope }: WriteOptions = {},
  ): Promise<{ jobId: string }> {
    if (!config.ingest?.enqueue) {
      throw new RagError('UNSUPPORTED', 'enqueue() needs `ingest.enqueue` in createRag()');
    }
    const documents = Array.isArray(docs) ? docs : [docs];
    assertUniqueIds(documents);
    if (scope) {
      // Report forbidden documents to the caller now. The worker checks again when it runs.
      await init();
      for (const d of documents) await applyScope(d, scope);
    }
    const job: IngestJob = { jobId: crypto.randomUUID(), documents, ...(scope ? { scope } : {}) };
    const status = queuedStatus(job);
    // Saved first: the worker may start before `enqueue` returns.
    await jobStore.set(status);
    try {
      await config.ingest.enqueue(job);
    } catch (err) {
      await jobStore.set({ ...status, status: 'failed', updatedAt: new Date().toISOString() });
      throw err;
    }
    return { jobId: job.jobId };
  }

  const runJob = (job: IngestJob): Promise<JobStatus> =>
    runIngestJob(job, {
      jobStore,
      ingest: (doc, opts) => ingest(doc, opts),
      retries: config.ingest?.jobRetries ?? 2,
      retryDelayMs: ingestCfg.retryDelayMs,
    });

  async function getJob(jobId: string, { scope }: WriteOptions = {}): Promise<JobStatus | undefined> {
    const job = await jobStore.get(jobId);
    const restricted = Object.keys({ ...scope?.must, ...scope?.mustNot }).length > 0;
    if (job && restricted && stableStringify(job.scope) !== stableStringify(scope)) return undefined;
    return job;
  }

  async function reindex({ filter, from, onProgress }: ReindexOptions = {}): Promise<ReindexResult> {
    const started = Date.now();
    const source = from ?? store;
    assertFilter(filter);
    if (from === store) throw new RagError('INVALID_INPUT', '`from` must be a different store');
    if (!source.scan) throw new RagError('UNSUPPORTED', `Store "${source.name}" does not support reindex()`);

    if (from) {
      await init();
    } else {
      // Not init(): that refuses a changed model, which is what this call is here to fix.
      const stored = await store.getIndexInfo?.();
      if (stored) checkDimension(stored);
      const switching = !!stored && (stored.reindexing === true || modelChanged(stored));
      if (switching && filter) {
        throw new RagError(
          'INVALID_INPUT',
          'The embedding model changed, so every chunk must be reindexed. Call reindex() without a filter.',
        );
      }
      await store.init({ dimension: embedder.dimension });
      // Until this finishes the index holds vectors from both models, so nobody should search it.
      if (switching) await store.setIndexInfo?.({ ...indexInfo(), reindexing: true });
    }

    let chunks = 0;
    let cursor: string | undefined;
    do {
      const page = await source.scan({
        limit: ingestCfg.batchSize * ingestCfg.concurrency,
        ...(filter ? { filter } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const batch of chunkArray(await embedChunks(page.chunks), ingestCfg.batchSize)) await store.upsert(batch);
      chunks += page.chunks.length;
      cursor = page.cursor;
      onProgress?.(chunks);
    } while (cursor !== undefined);

    if (!from && !filter) await store.setIndexInfo?.(indexInfo());
    return { chunks, durationMs: Date.now() - started };
  }

  async function retrieve(query: string, opts: RetrieveOptions = {}): Promise<SearchHit[]> {
    if (!query.trim()) throw new RagError('INVALID_INPUT', 'query must not be empty');
    assertFilter(opts.filter);
    await init();
    const topK = opts.topK ?? retrievalCfg.topK;
    const minScore = opts.minScore ?? retrievalCfg.minScore;
    const vector = await embedder.embedQuery(query);
    const candidates = config.reranker ? Math.max(topK, config.retrieval?.rerankCandidates ?? topK * 4) : topK;
    const filter = mergeFilters(opts.filter, opts.access && accessFilter(opts.access));
    const search = (limit: number) =>
      store.search(vector, {
        topK: limit,
        ...(filter ? { filter } : {}),
        ...(minScore !== undefined ? { minScore } : {}),
      });
    const hits = config.authorize
      ? await searchAuthorized(search, candidates, config.authorize, opts.access)
      : await search(candidates);
    return config.reranker ? config.reranker.rerank(query, hits, topK) : hits;
  }

  async function updateAccess(docId: string, acl: Acl, { scope }: WriteOptions = {}): Promise<void> {
    await init();
    if (!store.updateMetadata || !store.fetchByFilter) {
      throw new RagError('UNSUPPORTED', `Store "${store.name}" does not support updateAccess()`);
    }
    assertFilter(scope);
    const principals = aclToPrincipals(acl);
    const filter = mergeFilters({ must: { docId } }, scope)!;
    const [existing] = await store.fetchByFilter(filter, 1);
    if (!existing) throw new RagError('NOT_FOUND', `Document "${docId}" not found`);
    await store.updateMetadata(filter, { [ACL_KEY]: principals });
  }

  async function answer(question: string, opts: AnswerOptions = {}): Promise<AnswerResult> {
    if (!config.model) throw new RagError('NO_MODEL', 'answer() needs a `model` in createRag()');
    const hits = await retrieve(question, opts);
    const context = (config.formatContext ?? defaultFormatContext)(hits);
    const prompt = (config.prompt ?? defaultPrompt)({ question, context, hits });
    const baseSystem = config.system === undefined ? DEFAULT_SYSTEM_PROMPT : config.system;
    const system = [baseSystem, opts.system].filter(Boolean).join('\n\n');

    // The AI SDK reports provider errors via `onError` and then just ends `textStream`,
    // which would look like a complete (but truncated) answer. Re-raise them instead.
    let streamError: unknown;
    const result = streamText({
      model: config.model,
      prompt,
      ...(system ? { system } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      onError: ({ error }) => {
        streamError ??= error;
      },
    });

    const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
    async function* textStream(): AsyncIterable<string> {
      for await (const delta of result.textStream) yield delta;
      if (streamError !== undefined) throw asError(streamError);
    }
    const text = Promise.resolve(result.text).then((t) => {
      if (streamError !== undefined) throw asError(streamError);
      return t;
    });
    text.catch(() => {}); // avoid an unhandled rejection if the caller only reads textStream

    return { sources: hits, textStream: textStream(), text };
  }

  return {
    store,
    embedder,
    init,
    ingest,
    canEnqueue: !!config.ingest?.enqueue,
    enqueue,
    runJob,
    getJob,
    reindex,
    updateAccess,
    async remove(docIds, { scope } = {}) {
      const ids = Array.isArray(docIds) ? docIds : [docIds];
      if (ids.length === 0) return;
      await init();
      if (!scope) return store.deleteByDocId(ids);
      assertFilter(scope);
      if (!store.deleteByFilter) {
        throw new RagError('UNSUPPORTED', `Store "${store.name}" does not support remove with a scope`);
      }
      await store.deleteByFilter(mergeFilters({ must: { docId: ids } }, scope)!);
    },
    retrieve,
    answer,
    async health() {
      try {
        await init();
        await store.ping?.();
        return { ok: true, store: store.name };
      } catch (err) {
        return { ok: false, store: store.name, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async close() {
      await store.close?.();
    },
  };
}

function assertUniqueIds(docs: IngestDocument[]): void {
  const ids = new Set<string>();
  for (const d of docs) {
    if (ids.has(d.docId)) throw new RagError('INVALID_INPUT', `Duplicate docId "${d.docId}" in one ingest call`);
    ids.add(d.docId);
  }
}

const MAX_AUTHORIZE_CANDIDATES = 1000;

/** Searches wider until `wanted` hits are authorized, the results run out, or the limit is reached. */
async function searchAuthorized(
  search: (limit: number) => Promise<SearchHit[]>,
  wanted: number,
  authorize: NonNullable<RagConfig['authorize']>,
  access: Access | undefined,
): Promise<SearchHit[]> {
  const allowed = new Map<string, boolean>();
  for (let limit = wanted * 4; ; limit *= 4) {
    const hits = await search(limit);
    const unknown = [...new Set(hits.map((h) => h.docId))].filter((id) => !allowed.has(id));
    if (unknown.length) {
      const ok = new Set(await authorize(unknown, access));
      for (const id of unknown) allowed.set(id, ok.has(id));
    }
    const visible = hits.filter((h) => allowed.get(h.docId));
    if (visible.length >= wanted || hits.length < limit || limit >= MAX_AUTHORIZE_CANDIDATES) {
      return visible.slice(0, wanted);
    }
  }
}

function stripReserved(meta: Metadata): Metadata {
  const out: Metadata = { ...meta };
  for (const k of RESERVED_METADATA_KEYS) delete out[k];
  return out;
}
