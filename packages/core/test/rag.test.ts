import { MockEmbeddingModelV4, MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { RagError, aiSdkEmbedder, createRag, type Embedder } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const docs = [
  {
    docId: 'leave',
    input: { kind: 'text' as const, text: 'Employees get twelve days of annual leave per year.' },
    metadata: { tenantId: 't1' },
  },
  {
    docId: 'pay',
    input: { kind: 'text' as const, text: 'Salary is paid monthly on the 25th.' },
    metadata: { tenantId: 't2' },
  },
];

function mockModel(text: string) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        ...text.split(' ').map((w, i) => ({ type: 'text-delta' as const, id: '1', delta: (i ? ' ' : '') + w })),
        { type: 'text-end', id: '1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        },
      ] as never),
    }),
  });
}

describe('createRag: ingest', () => {
  it('chunks, embeds and stores with standard metadata', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    const results = await rag.ingest(docs);
    expect(results.map((r) => [r.docId, r.chunks, r.skipped])).toEqual([
      ['leave', 1, false],
      ['pay', 1, false],
    ]);
    const chunk = store.rows.get('leave::0')!;
    expect(chunk.docId).toBe('leave');
    expect(chunk.metadata).toMatchObject({
      docId: 'leave',
      chunkIndex: 0,
      tenantId: 't1',
      source: 'text',
      format: 'text',
    });
    expect(chunk.metadata.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof chunk.metadata.ingestedAt).toBe('string');
  });

  it('returns a single result for a single document', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    const r = await rag.ingest(docs[0]!);
    expect(r.docId).toBe('leave');
  });

  it('uses MarkdownChunker for markdown files', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({
      docId: 'hb',
      input: { kind: 'file', filename: 'hb.md', data: new TextEncoder().encode('# A\none\n# B\ntwo') },
    });
    expect([...store.rows.values()].map((r) => r.text)).toEqual(['[A]\n# A\none', '[B]\n# B\ntwo']);
    expect(store.rows.get('hb::0')!.metadata.source).toBe('hb.md');
  });

  it('does not let user metadata override reserved keys', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    await rag.ingest({
      docId: 'a',
      input: { kind: 'text', text: 'hello' },
      metadata: { docId: 'evil', chunkIndex: 99 },
    });
    expect(store.rows.get('a::0')!.metadata).toMatchObject({ docId: 'a', chunkIndex: 0 });
  });

  it('embeds in batches with limited concurrency', async () => {
    const embedder = fakeEmbedder();
    const rag = createRag({
      store: tinyStore(),
      embedder,
      chunker: { split: (t, m) => t.split('|').map((text) => ({ text, metadata: m })) },
      ingest: { batchSize: 3 },
    });
    const r = await rag.ingest({ docId: 'd', input: { kind: 'text', text: 'a|b|c|d|e|f|g' } });
    expect(r.chunks).toBe(7);
    expect(embedder.calls.map((c) => c.length)).toEqual([3, 3, 1]);
  });

  it('accepts an async chunker', async () => {
    const rag = createRag({
      store: tinyStore(),
      embedder: fakeEmbedder(),
      chunker: { split: async (t, m) => t.split('|').map((text) => ({ text, metadata: m })) },
    });
    expect((await rag.ingest({ docId: 'd', input: { kind: 'text', text: 'a|b' } })).chunks).toBe(2);
  });

  it('picks a chunker per section, falling back to the automatic choice', async () => {
    const store = tinyStore();
    const rag = createRag({
      store,
      embedder: fakeEmbedder(),
      chunker: (s) =>
        s.metadata.type === 'list'
          ? { split: (t, m) => t.split('|').map((text) => ({ text, metadata: m })) }
          : undefined,
    });
    await rag.ingest([
      { docId: 'l', input: { kind: 'text', text: 'a|b' }, metadata: { type: 'list' } },
      { docId: 'm', input: { kind: 'text', text: '# A\none|two', format: 'markdown' } },
    ]);
    expect([...store.rows.values()].map((r) => r.text)).toEqual(['a', 'b', '[A]\n# A\none|two']);
  });

  it('retries failed embedding batches', async () => {
    const inner = fakeEmbedder();
    let failures = 2;
    const flaky: Embedder = {
      dimension: inner.dimension,
      embedQuery: (t) => inner.embedQuery(t),
      async embedMany(t) {
        if (failures-- > 0) throw new Error('rate limited');
        return inner.embedMany(t);
      },
    };
    const rag = createRag({ store: tinyStore(), embedder: flaky, ingest: { retries: 3, retryDelayMs: 1 } });
    await expect(rag.ingest(docs[0]!)).resolves.toMatchObject({ chunks: 1 });
  });

  it('keeps the old version if embedding fails', async () => {
    const store = tinyStore();
    const good = fakeEmbedder();
    await createRag({ store, embedder: good }).ingest(docs[0]!);
    const broken: Embedder = {
      ...good,
      embedQuery: (t) => good.embedQuery(t),
      embedMany: async () => {
        throw new Error('down');
      },
    };
    const rag = createRag({ store, embedder: broken, ingest: { retries: 0 } });
    await expect(rag.ingest({ ...docs[0]!, input: { kind: 'text', text: 'new text' } })).rejects.toThrow('down');
    expect(store.rows.get('leave::0')!.text).toContain('twelve days');
  });

  it('rejects a wrong vector dimension', async () => {
    const e = fakeEmbedder(8);
    const rag = createRag({
      store: tinyStore(),
      embedder: { ...e, dimension: 16, embedQuery: (t) => e.embedQuery(t), embedMany: (t) => e.embedMany(t) },
    });
    await expect(rag.ingest(docs[0]!)).rejects.toThrow(/8-dimensional/);
  });

  it('throws NO_PARSER for unsupported files', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    const err = await rag
      .ingest({ docId: 'x', input: { kind: 'file', data: new Uint8Array([1]), filename: 'a.pdf' } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RagError);
    expect((err as RagError).code).toBe('NO_PARSER');
  });

  it('tries custom parsers before the built-in one', async () => {
    const store = tinyStore();
    const rag = createRag({
      store,
      embedder: fakeEmbedder(),
      parsers: [
        { supports: (i) => i.kind === 'file', parse: async () => [{ text: 'from pdf', metadata: { page: 1 } }] },
      ],
    });
    await rag.ingest({ docId: 'p', input: { kind: 'file', data: new Uint8Array([1]), filename: 'a.pdf' } });
    expect(store.rows.get('p::0')!.metadata).toMatchObject({ page: 1, source: 'a.pdf' });
  });

  it('rejects duplicate docIds in one call and an empty docId', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await expect(rag.ingest([docs[0]!, docs[0]!])).rejects.toThrow(/Duplicate/);
    await expect(rag.ingest({ docId: '', input: { kind: 'text', text: 'x' } })).rejects.toThrow(/docId/);
  });

  it('calls onIngested and init once', async () => {
    const store = tinyStore();
    const initSpy = vi.spyOn(store, 'init');
    const onIngested = vi.fn();
    const rag = createRag({ store, embedder: fakeEmbedder(), ingest: { onIngested } });
    await rag.ingest(docs);
    await rag.retrieve('leave');
    expect(onIngested).toHaveBeenCalledTimes(2);
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(initSpy).toHaveBeenCalledWith({ dimension: 64 });
  });
});

describe('createRag: retrieve', () => {
  it('ranks the relevant chunk first and respects filters', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await rag.ingest(docs);
    const hits = await rag.retrieve('how many days of annual leave');
    expect(hits[0]!.docId).toBe('leave');
    const filtered = await rag.retrieve('how many days of annual leave', { filter: { must: { tenantId: 't2' } } });
    expect(filtered.map((h) => h.docId)).toEqual(['pay']);
  });

  it('applies topK and minScore defaults from config', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder(), retrieval: { topK: 1, minScore: 0.99 } });
    await rag.ingest(docs);
    expect(await rag.retrieve('annual leave')).toEqual([]);
    expect((await rag.retrieve('annual leave', { minScore: 0 })).length).toBe(1);
  });

  it('fetches extra candidates for the reranker', async () => {
    const store = tinyStore();
    const searchSpy = vi.spyOn(store, 'search');
    const rerank = vi.fn(async (_q: string, hits: { docId: string }[], topN: number) =>
      [...hits].reverse().slice(0, topN),
    );
    const rag = createRag({ store, embedder: fakeEmbedder(), reranker: { rerank: rerank as never } });
    await rag.ingest(docs);
    const hits = await rag.retrieve('annual leave', { topK: 1 });
    expect(searchSpy.mock.calls[0]![1].topK).toBe(4);
    const searched = (await searchSpy.mock.results[0]!.value) as { docId: string }[];
    expect(rerank.mock.calls[0]![1]).toEqual(searched);
    expect(hits).toEqual([searched[searched.length - 1]]);
  });

  it('rejects an empty query', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await expect(rag.retrieve('  ')).rejects.toThrow(RagError);
  });
});

describe('createRag: answer', () => {
  it('streams the answer with sources and a numbered context', async () => {
    const model = mockModel('Twelve days [1].');
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder(), model, retrieval: { topK: 1 } });
    await rag.ingest(docs);
    const res = await rag.answer('How many days of annual leave?');
    let streamed = '';
    for await (const t of res.textStream) streamed += t;
    expect(streamed).toBe('Twelve days [1].');
    expect(await res.text).toBe('Twelve days [1].');
    expect(res.sources.map((s) => s.docId)).toEqual(['leave']);

    const call = model.doStreamCalls[0]!;
    const json = JSON.stringify(call.prompt);
    expect(json).toContain('[1] text');
    expect(json).toContain('twelve days of annual leave');
    expect(json).toContain('Answer in the same language as the question');
  });

  it('uses a custom prompt and no system prompt when system is null', async () => {
    const model = mockModel('ok');
    const rag = createRag({
      store: tinyStore(),
      embedder: fakeEmbedder(),
      model,
      system: null,
      prompt: ({ question, context }) => `Q=${question}\nC=${context}`,
    });
    await rag.ingest(docs);
    await (
      await rag.answer('salary')
    ).text;
    const prompt = model.doStreamCalls[0]!.prompt;
    expect(prompt.some((m) => m.role === 'system')).toBe(false);
    expect(JSON.stringify(prompt)).toContain('Q=salary');
  });

  it('re-raises provider errors instead of returning a truncated answer', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: 'Twel' },
          { type: 'error', error: new Error('provider exploded') },
        ] as never),
      }),
    });
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder(), model });
    await rag.ingest(docs);

    const res = await rag.answer('leave?');
    const seen: string[] = [];
    await expect(async () => {
      for await (const t of res.textStream) seen.push(t);
    }).rejects.toThrow('provider exploded');
    expect(seen).toEqual(['Twel']);
    await expect(res.text).rejects.toThrow('provider exploded');

    // Only awaiting `text` also surfaces the error.
    await expect((await rag.answer('leave?')).text).rejects.toThrow('provider exploded');
  });

  it('requires a model', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await expect(rag.answer('x')).rejects.toMatchObject({ code: 'NO_MODEL' });
  });
});

describe('aiSdkEmbedder', () => {
  it('wraps an AI SDK embedding model and checks dimensions', async () => {
    const model = new MockEmbeddingModelV4({
      modelId: 'mock-embed',
      doEmbed: async ({ values }) => ({ embeddings: values.map(() => [1, 0, 0]), warnings: [] }),
    });
    const e = aiSdkEmbedder(model, 3);
    expect(e.modelId).toBe('mock-embed');
    expect(await e.embedMany(['a', 'b'])).toEqual([
      [1, 0, 0],
      [1, 0, 0],
    ]);
    expect(await e.embedQuery('a')).toEqual([1, 0, 0]);
    await expect(aiSdkEmbedder(model, 4).embedQuery('a')).rejects.toThrow(/3 dimensions/);
  });
});

describe('createRag: health', () => {
  it('reports store failures', async () => {
    const store = tinyStore();
    store.ping = async () => {
      throw new Error('connection refused');
    };
    const rag = createRag({ store, embedder: fakeEmbedder() });
    expect(await rag.health()).toEqual({ ok: false, store: 'tiny', error: 'connection refused' });
  });
});
