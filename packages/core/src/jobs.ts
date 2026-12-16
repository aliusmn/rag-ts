import { isRagError, type RagErrorCode } from './errors.js';
import type { IngestDocument, IngestJob, IngestResult, JobStatus, JobStore, WriteOptions } from './types.js';

/**
 * Keeps job statuses in this process only. If jobs run in a separate worker, use a shared
 * `JobStore` (Redis, a DB table, ...) instead, so the web server can see the worker's progress.
 */
export class MemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobStatus>();

  /** The oldest jobs are forgotten beyond `maxJobs`. */
  constructor(private readonly maxJobs = 1000) {}

  async get(jobId: string): Promise<JobStatus | undefined> {
    const job = this.jobs.get(jobId);
    return job && structuredClone(job);
  }

  async set(job: JobStatus): Promise<void> {
    this.jobs.set(job.jobId, structuredClone(job));
    for (const id of this.jobs.keys()) {
      if (this.jobs.size <= this.maxJobs) break;
      this.jobs.delete(id);
    }
  }
}

export function queuedStatus(job: IngestJob): JobStatus {
  const now = new Date().toISOString();
  return {
    jobId: job.jobId,
    status: 'queued',
    documents: job.documents.map((d) => ({ docId: d.docId, status: 'queued' })),
    createdAt: now,
    updatedAt: now,
    ...(job.scope ? { scope: job.scope } : {}),
  };
}

/** These fail the same way every time, so trying again is pointless. */
const PERMANENT = new Set<RagErrorCode>([
  'INVALID_INPUT',
  'NO_PARSER',
  'FORBIDDEN',
  'UNSUPPORTED',
  'EMBEDDING_MISMATCH',
]);

export interface RunJobDeps {
  jobStore: JobStore;
  ingest: (doc: IngestDocument, opts: WriteOptions) => Promise<IngestResult>;
  retries: number;
  retryDelayMs: number;
}

/** Ingests every document, continuing past failures, and records progress after each one. */
export async function runIngestJob(job: IngestJob, deps: RunJobDeps): Promise<JobStatus> {
  const previous = await deps.jobStore.get(job.jobId);
  const status = queuedStatus(job);
  if (previous) status.createdAt = previous.createdAt;
  const save = async (state: JobStatus['status']) => {
    status.status = state;
    status.updatedAt = new Date().toISOString();
    await deps.jobStore.set(status);
  };

  await save('running');
  for (const [i, doc] of job.documents.entries()) {
    status.documents[i] = await ingestWithRetry(doc, job, deps);
    await save('running');
  }
  const failed = status.documents.filter((d) => d.status === 'failed').length;
  await save(failed === 0 ? 'completed' : failed === status.documents.length ? 'failed' : 'partial');
  return status;
}

async function ingestWithRetry(
  doc: IngestDocument,
  job: IngestJob,
  { ingest, retries, retryDelayMs }: RunJobDeps,
): Promise<JobStatus['documents'][number]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { chunks, skipped } = await ingest(doc, job.scope ? { scope: job.scope } : {});
      return { docId: doc.docId, status: skipped ? 'skipped' : 'done', chunks };
    } catch (err) {
      const code = isRagError(err) ? err.code : 'INTERNAL_ERROR';
      if (attempt >= retries || (isRagError(err) && PERMANENT.has(err.code))) {
        const message = err instanceof Error ? err.message : String(err);
        return { docId: doc.docId, status: 'failed', error: { code, message } };
      }
      await new Promise((r) => setTimeout(r, retryDelayMs * 2 ** attempt));
    }
  }
}
