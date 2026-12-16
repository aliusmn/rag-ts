import { openai } from '@ai-sdk/openai';
import { aiSdkEmbedder, createRag, type IngestJob } from '@aliusmn/rag-core';
import { PgVectorStore } from '@aliusmn/rag-store-pgvector';
import { Pool } from 'pg';

// Stand-in for a real queue: runs one job at a time in this process, and loses waiting jobs on
// restart. In production use BullMQ, Cloudflare Queues, etc. with a shared `jobStore`.
let queue: Promise<unknown> = Promise.resolve();
function enqueue(job: IngestJob): void {
  queue = queue
    .then(() => rag.runJob(job))
    .catch((err: unknown) => {
      console.error(`Job ${job.jobId} crashed`, err);
    });
}

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const rag = createRag({
  store: new PgVectorStore({ pool, table: 'example_chunks' }),
  embedder: aiSdkEmbedder(openai.embedding('text-embedding-3-small'), 1536),
  model: openai('gpt-4o-mini'),
  ingest: { enqueue },
});
