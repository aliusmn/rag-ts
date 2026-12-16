# rag-ts

TypeScript packages for building RAG (retrieval-augmented generation): ingest documents, search them and answer questions with an LLM. The core is framework-independent, so it works in any TypeScript app: Hono, Express, NestJS, Next.js, a queue worker or a CLI script. The vector DB, embedding model and LLM are chosen by your project through configuration.

## Packages

| Package                                                  | What it contains                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@aliusmn/rag-core`](packages/core)                     | Interfaces, chunkers, ingest/retrieve/answer pipeline, `aiSdkEmbedder`, text/Markdown/HTML parser, `VectorStore` contract tests (`/testing`). Framework-independent. |
| [`@aliusmn/rag-store-memory`](packages/store-memory)     | In-memory vector store for development and tests                                                                                                                     |
| [`@aliusmn/rag-store-qdrant`](packages/store-qdrant)     | [Qdrant](https://qdrant.tech) vector store                                                                                                                           |
| [`@aliusmn/rag-store-pgvector`](packages/store-pgvector) | PostgreSQL + [pgvector](https://github.com/pgvector/pgvector) vector store                                                                                           |
| [`@aliusmn/hono-rag`](packages/hono)                     | Optional [Hono](https://hono.dev) integration: middleware and ready-made HTTP routes with Zod validation                                                             |

Design principles:

- **The core does not depend on any web framework or vector DB.** It only knows interfaces, so the same code runs in an HTTP server, a background worker or a script.
- **Framework integrations are thin, optional packages.** `hono-rag` only maps HTTP requests to core calls; other frameworks can call the core directly.
- **One adapter package per vector DB**, so a project only installs the driver it uses.
- **Embeddings and LLMs go through the [Vercel AI SDK](https://ai-sdk.dev)**: switching provider is a one-line config change.
- **Ingest and query live in the same package**, so both always use the same chunker, embedder and metadata schema.
- **Everything is replaceable**: chunker, parsers, reranker, prompt and context format have defaults you can override.
- **Runs on Node.js, Bun, Deno and Cloudflare Workers**: the core uses Web APIs only.

## Quick start

```bash
pnpm add @aliusmn/rag-core @aliusmn/rag-store-memory ai @ai-sdk/openai
```

```ts
// rag.ts
import { openai } from '@ai-sdk/openai';
import { createRag, aiSdkEmbedder } from '@aliusmn/rag-core';
import { MemoryStore } from '@aliusmn/rag-store-memory';

export const rag = createRag({
  store: new MemoryStore(),
  embedder: aiSdkEmbedder(openai.embedding('text-embedding-3-small'), 1536),
  model: openai('gpt-4o-mini'),
  retrieval: { topK: 5, minScore: 0.3 },
});

await rag.init();

await rag.ingest({
  docId: 'leave-policy',
  input: { kind: 'text', text: '# Leave\nEmployees get 12 days of annual leave.', format: 'markdown' },
});

const { textStream, sources } = await rag.answer('How many days of annual leave do I get?');
for await (const delta of textStream) process.stdout.write(delta);
console.log(sources.map((s) => s.docId)); // ['leave-policy']
```

### Using it in any framework

Call the core from your own handlers. For example, with Express:

```ts
app.post('/search', async (req, res) => {
  const hits = await rag.retrieve(req.body.query, { topK: 5 });
  res.json({ hits });
});
```

For Hono there is a ready-made integration; see [Hono integration](#hono-integration-aliusmnhono-rag).

### Examples

Runnable projects with their own instructions:

- [`examples/hono-qdrant`](examples/hono-qdrant): several companies in one app, with document permissions per user and group
- [`examples/hono-pgvector`](examples/hono-pgvector): public questions, admin-only writes and background ingest

## Core API (`@aliusmn/rag-core`)

### `createRag(config)`

| Option          | Default       | Description                                                                                                                                                                               |
| --------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`         | required      | A `VectorStore` (e.g. `new MemoryStore()`)                                                                                                                                                |
| `embedder`      | required      | An `Embedder`, usually `aiSdkEmbedder(model, dimension)`                                                                                                                                  |
| `model`         | none          | AI SDK language model, needed only for `answer()`                                                                                                                                         |
| `chunker`       | auto          | A chunker, or a function that picks one per section (see [Chunkers](#chunkers)). If omitted: `MarkdownChunker` for Markdown/HTML, `TableChunker` for tables, `RecursiveChunker` otherwise |
| `parsers`       | `[]`          | Extra parsers, tried before the built-in text/Markdown/HTML parser                                                                                                                        |
| `authorize`     | none          | Asks your own permission system which documents may be read, see [Access control](#access-control)                                                                                        |
| `reranker`      | none          | Reorders results; `topK * 4` candidates are fetched first (`retrieval.rerankCandidates`)                                                                                                  |
| `retrieval`     | `{ topK: 5 }` | Defaults for `topK`, `minScore`, `rerankCandidates`                                                                                                                                       |
| `ingest`        | see below     | `batchSize` (64), `concurrency` (2), `retries` (3), `retryDelayMs` (500), `onIngested` hook, and [background ingest](#background-ingest)                                                  |
| `prompt`        | built-in      | `({ question, context, hits }) => string`                                                                                                                                                 |
| `system`        | built-in      | System prompt for `answer()`; `null` sends none                                                                                                                                           |
| `formatContext` | built-in      | Turns hits into the numbered context string (`[1] title\ntext`)                                                                                                                           |

### Methods

```ts
await rag.init(); // creates the collection; idempotent, also called lazily

await rag.ingest([
  { docId: 'leave', input: { kind: 'text', text: '...' }, metadata: { tenantId: 't1', tags: ['hr'] } },
  { docId: 'faq', input: { kind: 'file', data: bytes, filename: 'faq.md' } },
]); // → [{ docId, chunks, skipped, durationMs }]

await rag.reindex(); // embeds stored chunks again, see "Changing the embedding model"

await rag.updateAccess('leave', { groups: ['hr'] }); // see "Access control"
await rag.remove(['leave']); // deletes a document and all its chunks

const hits = await rag.retrieve('annual leave', { topK: 5, filter: { must: { tenantId: 't1' } } });

const { sources, textStream, text } = await rag.answer('How many leave days?');
for await (const delta of textStream) process.stdout.write(delta);

await rag.health(); // → { ok, store, error? }
await rag.close();
```

### Ingest pipeline

One `rag.ingest()` call runs every step and is safe to repeat for the same document:

1. **Parse**: the first parser whose `supports()` matches. The core handles inline tables, and text, Markdown and HTML (inline, or files with `.txt`, `.md`, `.html` extensions or matching MIME types).
2. **Normalize**: line endings, control characters, repeated spaces and blank lines.
3. **Check for changes**: a SHA-256 `contentHash` of the normalized text and metadata. If it matches the stored version, the document is skipped with no embedding cost. Pass `force: true` to re-ingest anyway. This needs a store with `fetchByFilter`; without it, documents are always re-ingested.
4. **Chunk**: `RecursiveChunker` (800 tokens, 100 overlap) or `MarkdownChunker` (splits at headings, prefixes a breadcrumb like `[Handbook > Leave > Annual leave]`).
5. **Embed**: batches of 64 with retry and limited concurrency. If embedding fails, the stored version is left untouched.
6. **Replace**: old chunks are deleted (no orphans when a document gets shorter), then new ones are upserted.
7. **Report**: returns `{ docId, chunks, skipped, durationMs }` and calls `onIngested`.

Every chunk gets the id `${docId}::${index}` and the metadata `docId`, `chunkIndex`, `contentHash`, `ingestedAt` and `source`, plus `acl` if it has one; user metadata cannot override these reserved keys.

### Background ingest

For large documents, hand the work to a queue instead of waiting for it. rag-ts does not include a queue; give it a function that adds a job to yours:

```ts
const rag = createRag({
  store,
  embedder,
  ingest: {
    enqueue: (job) => queue.add('rag-ingest', job), // BullMQ, Cloudflare Queues, ...
    jobStore, // where statuses are kept, see below
    jobRetries: 2, // per document
  },
});

const { jobId } = await rag.enqueue([{ docId: 'manual', input: { kind: 'text', text: '...' } }]);
await rag.getJob(jobId); // → { status, documents: [{ docId, status, chunks?, error? }], ... }

// In the worker, which creates `rag` with the same configuration:
new Worker('rag-ingest', (job) => rag.runJob(job.data));
```

- `runJob` continues when a document fails and records the error. The job ends as `completed`, `partial` (some documents failed) or `failed` (all did). It does not throw for failed documents, so your queue will not retry them; check the returned `status` if you want that. Running a job twice is safe, because unchanged documents are skipped.
- Job statuses are kept in memory by default, which only works if jobs run in the same process. With a separate worker, pass a `jobStore` both can reach. It needs two methods:

```ts
const jobStore: JobStore = {
  get: async (id) => JSON.parse((await redis.get(`rag-job:${id}`)) ?? 'null') ?? undefined,
  set: async (job) => void (await redis.set(`rag-job:${job.jobId}`, JSON.stringify(job), 'EX', 86_400)),
};
```

### Access control

Give a document an ACL when you ingest it, and say who is asking when you search:

```ts
await rag.ingest({
  docId: 'salaries',
  input: { kind: 'text', text: '...' },
  acl: { users: ['ann'], groups: ['hr'] }, // or 'public'
});

await rag.retrieve('salary bands', { access: { userId: 'bob', groups: ['hr'] } }); // found through the group
await rag.retrieve('salary bands', { access: {} }); // anonymous: public documents only

await rag.updateAccess('salaries', { users: ['ann'] }); // takes effect without embedding again
```

- The check runs inside the vector DB query, so `topK` still returns the best documents the person may read. `answer()` takes the same `access`.
- **Documents without an ACL are hidden** from searches that pass `access`. Make them visible with `updateAccess(docId, 'public')`.
- **Searches without `access` skip the check**, which is meant for trusted server code.
- Ingesting a document again without `acl` keeps its current one.

If permissions live in another system, use `authorize`. It receives the docIds found by each search and returns those that may be read; everything else is dropped before reranking and before the LLM sees it:

```ts
createRag({
  store,
  embedder,
  authorize: (docIds, access) => permissions.filterReadable(access?.userId, docIds),
});
```

It is an extra check on top of the ACL, not a replacement. If the other system alone should decide, ingest documents with `acl: 'public'`; otherwise searches with `access` hide them before `authorize` runs.

The search widens until it has enough readable results, up to about 1,000 candidates. Prefer ACLs when most people can read only a small part of the documents.

### Changing the embedding model

Vectors from different models cannot be compared. The store therefore remembers which model built it, and `rag.init()` throws `EMBEDDING_MISMATCH` if another one is configured. How to switch depends on the dimension:

```ts
// Same dimension: embed everything again in place. Stop processes that use the old model first;
// newly started ones are refused until it finishes.
await rag.reindex();

// Other dimension, or no downtime: fill a new collection from the old one, then switch your app to it.
const next = createRag({ store: new QdrantStore({ url, collection: 'docs-v2' }), embedder: newEmbedder });
await next.reindex({ from: new QdrantStore({ url, collection: 'docs' }) });
```

`reindex({ from })` also moves data between databases, for example from Qdrant to PostgreSQL. `reindex({ filter })` limits it to some chunks, as long as the model did not change. `onProgress` reports the number of chunks done. It works from the stored chunk text, so documents are not parsed or chunked again. Pause ingestion while it runs.

### Filters

`Filter` is small and DB-neutral; every adapter must implement the same semantics (checked by the contract tests):

```ts
{
  must: {
    tenantId: 't1';
  }
} // equals
{
  must: {
    tenantId: ['t1', 't2'];
  }
} // any of
{
  must: {
    tags: 'hr';
  }
} // array metadata contains
{
  mustNot: {
    status: 'draft';
  }
} // excludes; chunks without the key pass
```

Keys are ANDed; a missing key never matches `must`; an empty `must` array matches nothing. `mustNot` also accepts an array, which excludes any of its values. `mergeFilters(a, b)` combines filters so that both apply.

### Chunkers

```ts
new RecursiveChunker({ size: 800, overlap: 100, lengthFunction, separators });
new MarkdownChunker({ size: 800, overlap: 100, breadcrumb: true, maxHeadingDepth: 6 });
new TableChunker({ mode: 'row-group', size: 800, maxRows, metadataColumns });
new SemanticChunker({ embedder, size: 800, minSize: 100, breakpointPercentile: 95, bufferSize: 1, locale: 'id' });
```

| Chunker            | Splits at                                           | Use it for                                      |
| ------------------ | --------------------------------------------------- | ----------------------------------------------- |
| `RecursiveChunker` | Paragraphs, then lines, sentences and words         | Plain text (automatic)                          |
| `MarkdownChunker`  | Headings                                            | Markdown and HTML (automatic)                   |
| `TableChunker`     | Rows, see [Tables](#tables-and-spreadsheets)        | Spreadsheets and other tables (automatic)       |
| `SemanticChunker`  | Changes of topic, found by embedding every sentence | Long text without headings, such as transcripts |

`SemanticChunker` is never chosen automatically because it costs extra: with the default `bufferSize: 1`, ingest embeds about three times the document's tokens just to find the split points. A lower `breakpointPercentile` gives more, smaller chunks.

To use different chunkers for different documents, pass a function. It receives each parsed section, whose `metadata` includes the document's own metadata; return `undefined` for the automatic choice:

```ts
createRag({
  store,
  embedder,
  chunker: (section) => (section.metadata.type === 'transcript' ? new SemanticChunker({ embedder }) : undefined),
});
```

You can also write your own: a `Chunker` has one method, `split(text, metadata)`, which returns `{ text, metadata }[]` or a promise of it.

Changing the chunker does not re-chunk documents that are already stored, because unchanged documents are skipped. Ingest them again with `force: true`.

Sizes are measured in tokens, approximated as 4 characters per token. Pass a real tokenizer as `lengthFunction` for exact budgets.

### Tables and spreadsheets

Ingest rows as `kind: 'table'`. `TableChunker` splits between rows, never inside one, and repeats the header and table name in every chunk:

```ts
import { createRag, TableChunker, tableFromRecords } from '@aliusmn/rag-core';

const rag = createRag({
  store,
  embedder,
  chunker: (section) =>
    section.table ? new TableChunker({ mode: 'row', metadataColumns: { City: 'city' } }) : undefined,
});

await rag.ingest({
  docId: 'customers::sheet-1',
  input: {
    kind: 'table',
    table: { title: 'Customers', columns: ['Name', 'City'], rows: [['Budi', 'Jakarta']] },
    // or from objects: tableFromRecords([{ Name: 'Budi', City: 'Jakarta' }], { title: 'Customers' })
  },
});

await rag.retrieve('Budi', { filter: { must: { city: 'Jakarta' } } });
```

- `mode: 'row-group'` (default) puts as many rows as fit in a Markdown table. `mode: 'row'` makes one chunk per row as `Column: value` lines, which suits looking up single records.
- `metadataColumns` copies columns into metadata for filtering. In `row` mode values keep their type; in `row-group` mode the metadata is a list of the distinct values as strings.
- Chunks also get `rowStart`, `rowEnd`, `tableTitle` and `sheet` metadata.
- Give a large spreadsheet several docIds, for example one per sheet or per 1,000 rows. Changes are detected per document, so one edited row then re-embeds only its own part.
- Retrieval returns only the best few chunks, so it cannot answer totals, averages or rankings. Query a database for those.

### Errors

The core throws `RagError` with a `code`: `INVALID_INPUT`, `NO_PARSER`, `NO_MODEL`, `ADAPTER_ERROR`, `EMBEDDING_MISMATCH`, `FORBIDDEN`, `NOT_FOUND` or `UNSUPPORTED` (the store lacks an optional method the call needs).

## Hono integration (`@aliusmn/hono-rag`)

Optional. Mounts the core as HTTP routes in a Hono app.

```bash
pnpm add @aliusmn/hono-rag hono
```

```ts
import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { ragRoutes } from '@aliusmn/hono-rag';
import { rag } from './rag';

const app = new Hono();
app.route(
  '/rag',
  ragRoutes(rag, {
    auth: bearerAuth({ token: process.env.RAG_ADMIN_TOKEN! }),
    authFor: ['ingest', 'delete'],
  }),
);

export default app;
```

```bash
curl -X POST localhost:3000/rag/ingest -H "authorization: Bearer $RAG_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"docId":"leave-policy","text":"# Leave\nEmployees get 12 days of annual leave.","format":"markdown"}'

curl -N -X POST localhost:3000/rag/ask -H 'content-type: application/json' \
  -d '{"question":"How many days of annual leave do I get?"}'
```

### Routes from `ragRoutes(rag, options)`

| Method   | Path                       | Body                                                                                    | Response                                               |
| -------- | -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `POST`   | `/ingest`                  | `{ docId, text, format?, metadata?, acl?, force? }` or `{ documents: [...] }` (max 100) | `200 { results }`                                      |
| `GET`    | `/ingest/:jobId`           | –                                                                                       | `200` job status, or `404`. Only with `ingest.enqueue` |
| `DELETE` | `/documents/:docId`        | –                                                                                       | `204`                                                  |
| `PUT`    | `/documents/:docId/access` | `"public"` or `{ users?, groups? }`                                                     | `204`, or `404`                                        |
| `POST`   | `/search`                  | `{ query, topK?, minScore?, filter? }` (topK ≤ 50)                                      | `200 { hits }`                                         |
| `POST`   | `/ask`                     | `{ question, topK?, minScore?, filter?, stream? }`                                      | SSE stream, or JSON with `stream: false`               |
| `GET`    | `/health`                  | –                                                                                       | `200 { ok, store }` or `503`                           |

When `createRag` has an [`ingest.enqueue`](#background-ingest) function, `POST /ingest` queues the documents and answers `202 { jobId }`.

`/ask` streams Server-Sent Events: one `sources` event (the hits, JSON), then `delta` events (JSON-encoded text pieces), then `done` (`{ text }`). If the model fails mid-answer the stream ends with an `error` event instead of `done`. With `stream: false` the response is `{ answer, sources }`.

### Options

```ts
ragRoutes(rag, {
  routes: { delete: false }, // turn routes off (all on by default)
  auth: bearerAuth({ token }), // any Hono middleware
  authFor: ['ingest', 'delete'], // default when auth is set: everything except health
  resolveFilter: (c) => ({ must: { tenantId: c.get('user').tenantId } }), // see Multi-tenant apps
  maxUploadBytes: 20 * 1024 * 1024, // body limit for /ingest (default 20 MiB)
  maxQueryBytes: 64 * 1024, // body limit for /search and /ask (default 64 KiB)
});
```

### Multi-tenant apps

`resolveFilter` confines every request to what the authenticated user may see. Set the user in your own middleware, then derive the filter from it, never from the request body:

```ts
app.use('/rag/*', requireUser); // your middleware: calls c.set('user', ...)
app.route('/rag', ragRoutes(rag, { resolveFilter: (c) => ({ must: { tenantId: c.get('user').tenantId } }) }));
```

- **Search and ask**: combined with the client's `filter`, which can only narrow the result.
- **Ingest**: single `must` values are written into the document's metadata, replacing what the client sent. Using a `docId` that belongs to another tenant returns `403 FORBIDDEN`.
- **Delete**: another tenant's document is left alone and the response is `204`, the same as for a document that does not exist.

Return `{}` for users without restrictions, such as administrators. Returning nothing, or a filter with an `undefined` value, is an error, so a missing user never sees everything.

Without Hono, pass the same filter yourself: `rag.retrieve(query, { filter })`, `rag.ingest(docs, { scope: filter })` and `rag.remove(docId, { scope: filter })`.

### Document permissions

`resolveAccess` tells search and ask who is asking, so they only use documents that person may read (see [Access control](#access-control)):

```ts
ragRoutes(rag, {
  resolveAccess: (c) => ({ userId: c.get('user').id, groups: c.get('user').groups }),
});
```

Returning nothing means an anonymous visitor, who sees public documents only. It does not limit who may ingest, delete or change access; protect those routes with `auth`. ACLs are never included in responses.

### Error responses

All errors share one shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request body is invalid",
    "issues": [{ "path": ["topK"], "message": "..." }]
  }
}
```

| Status | Codes                                                             |
| ------ | ----------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_INPUT`               |
| 401    | from your `auth` middleware                                       |
| 403    | `FORBIDDEN`                                                       |
| 404    | `NOT_FOUND`                                                       |
| 413    | `PAYLOAD_TOO_LARGE`                                               |
| 415    | `NO_PARSER`                                                       |
| 501    | `NO_MODEL`, `UNSUPPORTED`                                         |
| 500    | `INTERNAL_ERROR` (details are logged server-side, never returned) |

### Middleware for your own routes

```ts
import { ragMiddleware, type RagVariables } from '@aliusmn/hono-rag';

const app = new Hono<{ Variables: RagVariables }>();
app.use('/chat/*', ragMiddleware(rag));

app.post('/chat/support', async (c) => {
  const { message } = await c.req.json<{ message: string }>();
  const hits = await c.var.rag.retrieve(message, { topK: 4 });
  // combine with your own agent, tools or prompt
});
```

## Vector stores

Install one adapter and pass it to `createRag({ store })`. Nothing else changes when you switch. `rag.init()` creates the collection or table.

### Qdrant (`@aliusmn/rag-store-qdrant`)

```bash
pnpm add @aliusmn/rag-store-qdrant
```

```ts
import { QdrantStore } from '@aliusmn/rag-store-qdrant';

const store = new QdrantStore({
  url: process.env.QDRANT_URL!,
  apiKey: process.env.QDRANT_API_KEY,
  collection: 'docs',
  payloadIndexes: { tenantId: 'keyword' }, // metadata keys you filter on
});
```

Other options: `client` (reuse a `QdrantClient`), `distance` (`'Cosine'` by default, or `'Dot'`) and `name`.

The embedding model check needs Qdrant 1.16 or newer.

### PostgreSQL (`@aliusmn/rag-store-pgvector`)

```bash
pnpm add @aliusmn/rag-store-pgvector pg
pnpm add -D @types/pg
```

```ts
import { Pool } from 'pg';
import { PgVectorStore } from '@aliusmn/rag-store-pgvector';

const store = new PgVectorStore({
  pool: new Pool({ connectionString: process.env.DATABASE_URL }), // or share your ORM's pool
  table: 'rag_chunks', // or 'schema.table'
  index: 'hnsw', // 'hnsw' | 'ivfflat' | 'none'
});

// Or let the store manage its own pool; rag.close() then ends it:
PgVectorStore.fromUrl(process.env.DATABASE_URL!, { table: 'rag_chunks' });
```

- Needs pgvector 0.7 or newer. Use 0.8 or newer if you search with filters: older versions can return fewer than `topK` results.
- `init()` runs `CREATE EXTENSION IF NOT EXISTS vector`. If your database user may not create extensions, have an administrator create it first.
- Embeddings above 2,000 dimensions are indexed in half precision; above 4,000, use `index: 'none'`.

### Memory (`@aliusmn/rag-store-memory`)

`new MemoryStore()` keeps everything in memory. Use it for development and tests: data is lost on restart and every search scans all chunks.

## Writing a vector store adapter

Implement `VectorStore` (`init`, `upsert`, `search`, `deleteByDocId`; optionally `fetchByFilter`, `deleteByFilter`, `updateMetadata`, `scan`, `getIndexInfo`, `setIndexInfo`, `ping`, `close`) and run the shared contract suite with Vitest:

```ts
import { runVectorStoreContract } from '@aliusmn/rag-core/testing';

runVectorStoreContract(() => new MyWeaviateStore({/* ... */}), {
  timeoutMs: 10_000,
  cleanup: async (store) => {
    /* drop the test collection */
  },
});
```

The suite checks idempotent `init`, metadata round-trips, ranking, `topK`/`minScore`, upsert-overwrite, all filter rules, deletes and the optional methods. `MemoryStore` passes it and is a good reference implementation.

## Development

Requirements: Node.js 22+, pnpm 11.

```bash
pnpm install
pnpm build        # tsup → ESM + .d.ts for every package
pnpm test         # Vitest, all packages
pnpm typecheck
pnpm lint         # ESLint with type-aware rules (e.g. no un-awaited promises)
pnpm lint:fix
pnpm format       # Prettier; `pnpm format:check` only checks
```

Before opening a pull request, run `pnpm lint && pnpm format:check && pnpm typecheck && pnpm test`.

The database adapter tests are skipped unless a server is configured:

```bash
docker compose up -d
TEST_QDRANT_URL=http://localhost:56333 \
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
```

```
packages/
  core/           @aliusmn/rag-core
  store-memory/   @aliusmn/rag-store-memory
  store-qdrant/   @aliusmn/rag-store-qdrant
  store-pgvector/ @aliusmn/rag-store-pgvector
  hono/           @aliusmn/hono-rag
examples/         Runnable example apps
.changeset/       Changesets config
```

Notes:

- **TypeScript is pinned to 6.x.** TypeScript 7 does not ship the compiler API that tsup needs to generate `.d.ts` files.
- `rag-core` and `hono-rag` avoid Node-only APIs (hashing uses Web Crypto), so they run on Node, Bun, Deno and Cloudflare Workers.
- `hono`, `ai` and DB drivers are peer dependencies, so your project uses one version of each.

### Releasing

```bash
pnpm changeset            # record the change and bump type
pnpm version-packages     # bump versions, write CHANGELOGs
pnpm release              # build and publish changed packages
```

While on `0.x`, changes to the `VectorStore` interface are minor bumps; from `1.0` they are major.
