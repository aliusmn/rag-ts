import { createRag, type Embedder, type IngestJob, type Rag } from '@aliusmn/rag-core';
import { MemoryStore } from '@aliusmn/rag-store-memory';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ragMiddleware, ragRoutes, type RagVariables } from '../src/index.js';

function embedder(): Embedder {
  const dim = 32;
  const vec = (t: string) => {
    const v = new Array<number>(dim).fill(0);
    for (const w of t.toLowerCase().match(/\p{L}+/gu) ?? [])
      v[[...w].reduce((h, ch) => (h * 31 + ch.codePointAt(0)!) >>> 0, 7) % dim]! += 1;
    return v;
  };
  return { dimension: dim, embedMany: async (ts) => ts.map(vec), embedQuery: async (t) => vec(t) };
}

function model(deltas: string[], fail = false) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        ...deltas.map((delta) => ({ type: 'text-delta' as const, id: '1', delta })),
        ...(fail ? [{ type: 'error' as const, error: new Error('provider exploded') }] : []),
        { type: 'text-end', id: '1' },
        {
          type: 'finish',
          finishReason: { unified: fail ? 'error' : 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        },
      ] as never),
    }),
  });
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

function parseSSE(text: string) {
  return text
    .trim()
    .split(/\n\n+/)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      return { event, data: data ? JSON.parse(data) : undefined };
    });
}

let rag: Rag;
let store: MemoryStore;
let app: Hono;

beforeEach(() => {
  store = new MemoryStore();
  rag = createRag({ store, embedder: embedder(), model: model(['Twelve ', 'days ', '[1].']) });
  app = new Hono().route('/rag', ragRoutes(rag));
});

describe('POST /ingest', () => {
  it('ingests a single document', async () => {
    const res = await app.request(
      '/rag/ingest',
      json({ docId: 'leave', text: 'Annual leave is twelve days.', metadata: { tag: 'hr' } }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toEqual([expect.objectContaining({ docId: 'leave', chunks: 1, skipped: false })]);
    expect(store.size).toBe(1);
  });

  it('ingests a list of documents, including markdown', async () => {
    const res = await app.request(
      '/rag/ingest',
      json({
        documents: [
          { docId: 'a', text: '# A\none\n# B\ntwo', format: 'markdown' },
          { docId: 'b', text: 'plain' },
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).results.map((r: { chunks: number }) => r.chunks)).toEqual([2, 1]);
  });

  it('reports unchanged documents as skipped', async () => {
    await app.request('/rag/ingest', json({ docId: 'a', text: 'same' }));
    const res = await app.request('/rag/ingest', json({ docId: 'a', text: 'same' }));
    expect((await res.json()).results[0].skipped).toBe(true);
  });

  it('returns 400 with issues for an invalid body', async () => {
    const res = await app.request('/rag/ingest', json({ docId: '', text: 1, extra: true }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.issues.length).toBeGreaterThan(0);
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await app.request('/rag/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{nope',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_JSON');
  });

  it('maps core INVALID_INPUT errors to 400', async () => {
    const res = await app.request(
      '/rag/ingest',
      json({
        documents: [
          { docId: 'a', text: 'x' },
          { docId: 'a', text: 'y' },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_INPUT');
  });

  it('rejects bodies over maxUploadBytes with 413', async () => {
    const small = new Hono().route('/rag', ragRoutes(rag, { maxUploadBytes: 100 }));
    const res = await small.request('/rag/ingest', json({ docId: 'a', text: 'x'.repeat(500) }));
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('hides internal errors behind a generic 500', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.upsert = async () => {
      throw new Error('secret connection string leaked');
    };
    const res = await app.request('/rag/ingest', json({ docId: 'a', text: 'x' }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret');
    expect(JSON.parse(text).error.code).toBe('INTERNAL_ERROR');
    spy.mockRestore();
  });
});

describe('DELETE /documents/:docId', () => {
  it('deletes a document and returns 204', async () => {
    await app.request(
      '/rag/ingest',
      json({
        documents: [
          { docId: 'a', text: 'one' },
          { docId: 'b', text: 'two' },
        ],
      }),
    );
    const res = await app.request('/rag/documents/a', { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect((await store.fetchByFilter({}, 10)).map((c) => c.docId)).toEqual(['b']);
  });

  it('decodes URL-encoded ids', async () => {
    await app.request('/rag/ingest', json({ docId: 'folder/file name.md', text: 'x' }));
    const res = await app.request(`/rag/documents/${encodeURIComponent('folder/file name.md')}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(store.size).toBe(0);
  });
});

describe('POST /search', () => {
  beforeEach(async () => {
    await app.request(
      '/rag/ingest',
      json({
        documents: [
          { docId: 'leave', text: 'Annual leave is twelve days per year.', metadata: { tenantId: 't1' } },
          { docId: 'pay', text: 'Salary is paid monthly.', metadata: { tenantId: 't2' } },
        ],
      }),
    );
  });

  it('returns hits with scores and metadata', async () => {
    const res = await app.request('/rag/search', json({ query: 'annual leave days', topK: 1 }));
    expect(res.status).toBe(200);
    const { hits } = await res.json();
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: 'leave::0', docId: 'leave', metadata: { tenantId: 't1' } });
    expect(typeof hits[0].score).toBe('number');
  });

  it('applies filters', async () => {
    const res = await app.request(
      '/rag/search',
      json({ query: 'annual leave days', filter: { must: { tenantId: 't2' } } }),
    );
    expect((await res.json()).hits.map((h: { docId: string }) => h.docId)).toEqual(['pay']);
  });

  it('validates topK and empty queries', async () => {
    expect((await app.request('/rag/search', json({ query: 'x', topK: 500 }))).status).toBe(400);
    expect((await app.request('/rag/search', json({ query: '   ' }))).status).toBe(400);
  });
});

describe('POST /ask', () => {
  beforeEach(async () => {
    await app.request('/rag/ingest', json({ docId: 'leave', text: 'Annual leave is twelve days per year.' }));
  });

  it('streams sources, deltas and done over SSE', async () => {
    const res = await app.request('/rag/ask', json({ question: 'How many leave days?' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSSE(await res.text());
    expect(events[0]!.event).toBe('sources');
    expect(events[0]!.data[0]).toMatchObject({ docId: 'leave' });
    expect(
      events
        .filter((e) => e.event === 'delta')
        .map((e) => e.data)
        .join(''),
    ).toBe('Twelve days [1].');
    expect(events.at(-1)).toEqual({ event: 'done', data: { text: 'Twelve days [1].' } });
  });

  it('returns plain JSON when stream is false', async () => {
    const res = await app.request('/rag/ask', json({ question: 'How many leave days?', stream: false }));
    expect(await res.json()).toMatchObject({ answer: 'Twelve days [1].', sources: [{ docId: 'leave' }] });
  });

  it('sends an error event if the model fails mid-stream', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = createRag({ store, embedder: embedder(), model: model(['Twel'], true) });
    const a = new Hono().route('/rag', ragRoutes(failing));
    const events = parseSSE(await (await a.request('/rag/ask', json({ question: 'leave?' }))).text());
    expect(events.at(-1)).toEqual({
      event: 'error',
      data: { code: 'STREAM_ERROR', message: 'Answer generation failed' },
    });
    expect(JSON.stringify(events)).not.toContain('provider exploded');
    spy.mockRestore();
  });

  it('returns 501 when no model is configured', async () => {
    const noModel = new Hono().route('/rag', ragRoutes(createRag({ store, embedder: embedder() })));
    const res = await noModel.request('/rag/ask', json({ question: 'x' }));
    expect(res.status).toBe(501);
    expect((await res.json()).error.code).toBe('NO_MODEL');
  });
});

describe('GET /health', () => {
  it('returns 200 when the store is reachable', async () => {
    const res = await app.request('/rag/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, store: 'memory' });
  });

  it('returns 503 without leaking the error', async () => {
    store.ping = async () => {
      throw new Error('ECONNREFUSED 10.0.0.5');
    };
    const res = await app.request('/rag/health');
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('10.0.0.5');
  });
});

describe('options', () => {
  it('protects routes listed in authFor and leaves others open', async () => {
    const a = new Hono().route(
      '/rag',
      ragRoutes(rag, { auth: bearerAuth({ token: 's3cret' }), authFor: ['ingest', 'delete'] }),
    );
    expect((await a.request('/rag/ingest', json({ docId: 'a', text: 'x' }))).status).toBe(401);
    expect(
      (await a.request('/rag/ingest', json({ docId: 'a', text: 'x' }, { authorization: 'Bearer s3cret' }))).status,
    ).toBe(200);
    expect((await a.request('/rag/documents/a', { method: 'DELETE' })).status).toBe(401);
    expect((await a.request('/rag/search', json({ query: 'x' }))).status).toBe(200);
  });

  it('protects everything except health by default when auth is set', async () => {
    const a = new Hono().route('/rag', ragRoutes(rag, { auth: bearerAuth({ token: 's3cret' }) }));
    expect((await a.request('/rag/search', json({ query: 'x' }))).status).toBe(401);
    expect((await a.request('/rag/ask', json({ question: 'x' }))).status).toBe(401);
    expect((await a.request('/rag/health')).status).toBe(200);
  });

  it('can turn routes off', async () => {
    const a = new Hono().route('/rag', ragRoutes(rag, { routes: { delete: false, ask: false } }));
    expect((await a.request('/rag/documents/a', { method: 'DELETE' })).status).toBe(404);
    expect((await a.request('/rag/ask', json({ question: 'x' }))).status).toBe(404);
    expect((await a.request('/rag/health')).status).toBe(200);
  });
});

describe('resolveFilter (multi-tenant)', () => {
  let tenants: Hono;
  const as = (tenant: string) => ({ 'x-tenant': tenant });
  beforeEach(() => {
    tenants = new Hono().route(
      '/rag',
      ragRoutes(rag, { resolveFilter: (c) => ({ must: { tenantId: c.req.header('x-tenant')! } }) }),
    );
  });
  const search = async (tenant: string, filter?: object) => {
    const res = await tenants.request('/rag/search', json({ query: 'leave days', filter }, as(tenant)));
    return (await res.json()).hits.map((h: { docId: string }) => h.docId);
  };

  it('tags ingested documents and keeps tenants apart, whatever the client sends', async () => {
    const body = { docId: 'a', text: 'Annual leave is twelve days.', metadata: { tenantId: 't2' } };
    expect((await tenants.request('/rag/ingest', json(body, as('t1')))).status).toBe(200);
    expect(await search('t1')).toEqual(['a']);
    expect(await search('t2')).toEqual([]);
    expect(await search('t2', { must: { tenantId: 't1' } })).toEqual([]);
    expect(await search('t2', { must: { tenantId: ['t1', 't2'] } })).toEqual([]);

    const ask = await tenants.request('/rag/ask', json({ question: 'leave days?', stream: false }, as('t2')));
    expect((await ask.json()).sources).toEqual([]);
  });

  it("does not let a tenant overwrite or delete another tenant's document", async () => {
    await tenants.request('/rag/ingest', json({ docId: 'a', text: 'original' }, as('t1')));
    const res = await tenants.request(
      '/rag/ingest',
      json(
        {
          documents: [
            { docId: 'b', text: 'mine' },
            { docId: 'a', text: 'hijacked' },
          ],
        },
        as('t2'),
      ),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
    // Same answer as for a missing document, and nothing was written or deleted.
    expect((await tenants.request('/rag/documents/a', { method: 'DELETE', headers: as('t2') })).status).toBe(204);
    expect((await store.fetchByFilter({}, 10)).map((c) => c.text)).toEqual(['original']);
    await tenants.request('/rag/documents/a', { method: 'DELETE', headers: as('t1') });
    expect(store.size).toBe(0);
  });

  it('fails closed when the resolver returns nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const result of [undefined, { must: { tenantId: undefined } }]) {
      const a = new Hono().route('/rag', ragRoutes(rag, { resolveFilter: () => result as never }));
      expect((await a.request('/rag/search', json({ query: 'x' }))).status).toBe(500);
      expect((await a.request('/rag/ingest', json({ docId: 'a', text: 'x' }))).status).toBe(500);
      expect((await a.request('/rag/documents/a', { method: 'DELETE' })).status).toBe(500);
    }
    spy.mockRestore();
  });
});

describe('resolveAccess (document ACL)', () => {
  let secured: Hono;
  beforeEach(async () => {
    secured = new Hono().route(
      '/rag',
      ragRoutes(rag, {
        resolveAccess: (c) => {
          const userId = c.req.header('x-user');
          return userId ? { userId, groups: c.req.header('x-groups')?.split(',') ?? [] } : undefined;
        },
      }),
    );
    const res = await secured.request(
      '/rag/ingest',
      json({
        documents: [
          { docId: 'open', text: 'leave open', acl: 'public' },
          { docId: 'hr', text: 'leave hr', acl: { groups: ['hr'] } },
          { docId: 'bob', text: 'leave bob', acl: { users: ['bob'] } },
          { docId: 'unset', text: 'leave unset' },
        ],
      }),
    );
    expect(res.status).toBe(200);
  });
  const visible = async (headers: Record<string, string>) => {
    const res = await secured.request('/rag/search', json({ query: 'leave', topK: 10 }, headers));
    return (await res.json()).hits.map((h: { docId: string }) => h.docId).sort();
  };

  it('returns only documents the caller may read', async () => {
    expect(await visible({})).toEqual(['open']);
    expect(await visible({ 'x-user': 'bob' })).toEqual(['bob', 'open']);
    expect(await visible({ 'x-user': 'ann', 'x-groups': 'hr,it' })).toEqual(['hr', 'open']);
    const ask = await secured.request('/rag/ask', json({ question: 'leave?', stream: false }));
    expect((await ask.json()).sources.map((s: { docId: string }) => s.docId)).toEqual(['open']);
  });

  it('changes access through PUT /documents/:docId/access', async () => {
    const put = (id: string, body: unknown) =>
      secured.request(`/rag/documents/${id}/access`, { ...json(body), method: 'PUT' });
    expect((await put('bob', { users: ['ann'] })).status).toBe(204);
    expect(await visible({ 'x-user': 'bob' })).toEqual(['open']);
    expect(await visible({ 'x-user': 'ann' })).toEqual(['bob', 'open']);
    expect((await put('missing', 'public')).status).toBe(404);
    expect((await put('bob', { user: 'typo' })).status).toBe(400);
  });

  it('does not reveal ACLs in results or through filters', async () => {
    const res = await secured.request('/rag/search', json({ query: 'leave' }, { 'x-user': 'bob' }));
    expect(await res.text()).not.toContain('user:bob');
    const probe = json({ query: 'leave', filter: { mustNot: { acl: 'user:bob' } } });
    expect((await secured.request('/rag/search', probe)).status).toBe(400);
  });

  it('keeps access changes inside the tenant', async () => {
    const a = new Hono().route('/rag', ragRoutes(rag, { resolveFilter: () => ({ must: { tenantId: 'other' } }) }));
    expect((await a.request('/rag/documents/bob/access', { ...json('public'), method: 'PUT' })).status).toBe(404);
    expect(await visible({})).toEqual(['open']);
  });
});

describe('async ingest', () => {
  const setup = (opts: Parameters<typeof ragRoutes>[1] = {}) => {
    const jobs: IngestJob[] = [];
    const queued = createRag({
      store,
      embedder: embedder(),
      ingest: { enqueue: (job) => jobs.push(job), jobRetries: 0, retries: 0 },
    });
    return { jobs, queued, a: new Hono().route('/rag', ragRoutes(queued, opts)) };
  };

  it('answers 202 and reports progress under GET /ingest/:jobId', async () => {
    const { jobs, queued, a } = setup();
    const res = await a.request('/rag/ingest', json({ docId: 'a', text: 'hello' }));
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    expect(store.size).toBe(0);
    const status = async () => (await a.request(`/rag/ingest/${jobId}`)).json();
    expect(await status()).toMatchObject({ jobId, status: 'queued', documents: [{ docId: 'a', status: 'queued' }] });
    await queued.runJob(structuredClone(jobs[0]!));
    expect(await status()).toMatchObject({ status: 'completed', documents: [{ status: 'done', chunks: 1 }] });
    expect((await a.request('/rag/ingest/unknown')).status).toBe(404);
  });

  it('hides internal error details', async () => {
    const { jobs, queued, a } = setup();
    store.upsert = async () => {
      throw new Error('secret connection string');
    };
    const { jobId } = await (await a.request('/rag/ingest', json({ docId: 'a', text: 'x' }))).json();
    await queued.runJob(jobs[0]!);
    const text = await (await a.request(`/rag/ingest/${jobId}`)).text();
    expect(JSON.parse(text)).toMatchObject({ status: 'failed' });
    expect(text).not.toContain('secret');
  });

  it("does not show another tenant's jobs", async () => {
    const { jobs, queued, a } = setup({ resolveFilter: (c) => ({ must: { tenantId: c.req.header('x-tenant')! } }) });
    const { jobId } = await (
      await a.request('/rag/ingest', json({ docId: 'a', text: 'x' }, { 'x-tenant': 't1' }))
    ).json();
    const get = (t: string) => a.request(`/rag/ingest/${jobId}`, { headers: { 'x-tenant': t } });
    expect((await get('t2')).status).toBe(404);
    const own = await get('t1');
    expect(own.status).toBe(200);
    expect(await own.json()).not.toHaveProperty('scope');
    await queued.runJob(jobs[0]!);
    expect((await store.fetchByFilter({}, 1))[0]!.metadata.tenantId).toBe('t1');
  });

  it('protects the status route like ingest', async () => {
    const { a } = setup({ auth: bearerAuth({ token: 's3cret' }), authFor: ['ingest'] });
    expect((await a.request('/rag/ingest/x')).status).toBe(401);
  });
});

describe('ragMiddleware', () => {
  it('exposes the instance as c.var.rag for custom routes', async () => {
    await rag.ingest({ docId: 'leave', input: { kind: 'text', text: 'Annual leave is twelve days.' } });
    const a = new Hono<{ Variables: RagVariables }>();
    a.use('/chat/*', ragMiddleware(rag));
    a.post('/chat/support', async (c) => {
      const { message } = await c.req.json<{ message: string }>();
      const hits = await c.var.rag.retrieve(message, { topK: 4 });
      return c.json({ docs: hits.map((h) => h.docId) });
    });
    const res = await a.request('/chat/support', json({ message: 'leave days' }));
    expect(await res.json()).toEqual({ docs: ['leave'] });
  });
});
