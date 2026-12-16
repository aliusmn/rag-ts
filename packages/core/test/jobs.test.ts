import { describe, expect, it } from 'vitest';
import { MemoryJobStore, createRag, type IngestConfig, type IngestJob, type JobStatus } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const doc = (docId: string, text = `text ${docId}`) => ({ docId, input: { kind: 'text' as const, text } });
const file = (docId: string) => ({
  docId,
  input: { kind: 'file' as const, data: new Uint8Array([1]), filename: 'a.pdf' },
});

function setup(ingest: IngestConfig = {}) {
  const jobs: IngestJob[] = [];
  const store = tinyStore();
  const embedder = fakeEmbedder();
  const rag = createRag({
    store,
    embedder,
    ingest: { enqueue: (job) => jobs.push(job), retries: 0, retryDelayMs: 1, ...ingest },
  });
  return { jobs, store, embedder, rag };
}

describe('background ingest', () => {
  it('queues without ingesting, then runs the job after a JSON round-trip', async () => {
    const { rag, jobs, store } = setup();
    const { jobId } = await rag.enqueue([doc('a'), doc('b')]);
    expect(store.rows.size).toBe(0);
    expect((await rag.getJob(jobId))!.status).toBe('queued');
    const result = await rag.runJob(JSON.parse(JSON.stringify(jobs[0])) as IngestJob);
    expect(result).toMatchObject({ jobId, status: 'completed' });
    expect(await rag.getJob(jobId)).toEqual(result);
    // Redelivered by the queue: nothing is embedded twice.
    expect((await rag.runJob(jobs[0]!)).documents.map((d) => d.status)).toEqual(['skipped', 'skipped']);
  });

  it('continues past a failed document and reports it', async () => {
    const { rag, jobs, store } = setup();
    await rag.enqueue([file('bad'), doc('good')]);
    const result = await rag.runJob(jobs[0]!);
    expect(result.status).toBe('partial');
    expect(result.documents).toMatchObject([
      { docId: 'bad', status: 'failed', error: { code: 'NO_PARSER' } },
      { docId: 'good', status: 'done', chunks: 1 },
    ]);
    expect([...store.rows.keys()]).toEqual(['good::0']);
  });

  it('retries temporary failures per document, but not permanent ones', async () => {
    const { rag, jobs, store } = setup({ jobRetries: 2 });
    let attempts = 0;
    const upsert = store.upsert.bind(store);
    store.upsert = async (c) => {
      if (++attempts < 3) throw new Error('db down');
      return upsert(c);
    };
    await rag.enqueue(doc('a'));
    expect((await rag.runJob(jobs[0]!)).status).toBe('completed');
    expect(attempts).toBe(3);
    attempts = -100;
    await rag.enqueue(doc('b'));
    expect(await rag.runJob(jobs[1]!)).toMatchObject({
      status: 'failed',
      documents: [{ error: { code: 'INTERNAL_ERROR', message: 'db down' } }],
    });
    expect(attempts).toBe(-97);
  });

  it('can run inside enqueue, and marks the job failed if the queue is down', async () => {
    const seen: JobStatus[] = [];
    const jobStore = new MemoryJobStore();
    const { rag } = setup({
      jobStore: {
        get: (id) => jobStore.get(id),
        set: async (j) => {
          seen.push(structuredClone(j));
          await jobStore.set(j);
        },
      },
      enqueue: () => {
        throw new Error('queue down');
      },
    });
    await expect(rag.enqueue(doc('a'))).rejects.toThrow('queue down');
    expect(seen.map((s) => s.status)).toEqual(['queued', 'failed']);

    const inline = setup({ enqueue: (job) => inline.rag.runJob(job) });
    const { jobId } = await inline.rag.enqueue(doc('a'));
    expect((await inline.rag.getJob(jobId))!.status).toBe('completed');
  });

  it('checks the scope when queueing and hides the job from other scopes', async () => {
    const { rag, jobs } = setup();
    const t1 = { scope: { must: { tenantId: 't1' } } };
    const t2 = { scope: { must: { tenantId: 't2' } } };
    await rag.ingest(doc('a'), t1);
    await expect(rag.enqueue(doc('a', 'stolen'), t2)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(jobs).toHaveLength(0);
    const { jobId } = await rag.enqueue(doc('b'), t1);
    expect(await rag.getJob(jobId, t2)).toBeUndefined();
    expect(await rag.getJob(jobId, t1)).toBeDefined();
    expect(await rag.getJob(jobId, { scope: {} })).toBeDefined();
  });

  it('rejects duplicates, and reports a missing queue', async () => {
    const { rag } = setup();
    await expect(rag.enqueue([doc('a'), doc('a')])).rejects.toThrow(/Duplicate/);
    const plain = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    expect(plain.canEnqueue).toBe(false);
    await expect(plain.enqueue(doc('a'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('MemoryJobStore forgets the oldest jobs', async () => {
    const s = new MemoryJobStore(2);
    for (const jobId of ['1', '2', '3']) {
      await s.set({ jobId, status: 'queued', documents: [], createdAt: '', updatedAt: '' });
    }
    expect(await s.get('1')).toBeUndefined();
    expect(await s.get('3')).toBeDefined();
  });
});
