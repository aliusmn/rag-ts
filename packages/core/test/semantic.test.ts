import { describe, expect, it } from 'vitest';
import { SemanticChunker, approxTokenLength, createRag, type Embedder } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const cats = 'Cats purr softly. Cats chase mice. Cats nap all day. Cats climb trees. ';
const tax = 'Tax is due in April. Tax forms are online. Tax rates rose. Tax refunds take weeks.';

/** Counts topic words, so the two topics are orthogonal. */
function topicEmbedder(): Embedder & { calls: string[][] } {
  const vec = (t: string) => [(t.match(/Cats/g) ?? []).length, (t.match(/Tax/g) ?? []).length, 0.01];
  const calls: string[][] = [];
  return {
    dimension: 3,
    calls,
    embedQuery: async (t) => vec(t),
    embedMany: async (ts) => {
      calls.push(ts);
      return ts.map(vec);
    },
  };
}

describe('SemanticChunker', () => {
  it('splits where the topic changes', async () => {
    const c = new SemanticChunker({ embedder: topicEmbedder(), minSize: 5, bufferSize: 0, breakpointPercentile: 90 });
    expect(await c.splitText(cats + tax)).toEqual([cats.trim(), tax]);
  });

  it('does not split text with a single topic', async () => {
    const c = new SemanticChunker({ embedder: topicEmbedder(), minSize: 5, bufferSize: 0 });
    expect(await c.splitText(cats)).toEqual([cats.trim()]);
  });

  it('keeps every chunk within size, even without punctuation', async () => {
    const c = new SemanticChunker({ embedder: fakeEmbedder(), size: 50 });
    const text = Array.from({ length: 1000 }, (_, i) => `word${i}`).join(' ');
    const chunks = await c.splitText(text);
    expect(chunks.length).toBeGreaterThan(10);
    for (const ch of chunks) expect(approxTokenLength(ch)).toBeLessThanOrEqual(50);
    expect(chunks.join(' ').split(/\s+/)).toEqual(text.split(' '));
  });

  it('merges chunks below minSize', async () => {
    const c = new SemanticChunker({ embedder: topicEmbedder(), minSize: 400, bufferSize: 0 });
    expect(await c.splitText(`${cats}${tax} `.repeat(10))).toHaveLength(1);
  });

  it('makes no embedding call for blank or very short text', async () => {
    const embedder = topicEmbedder();
    const c = new SemanticChunker({ embedder });
    expect(await c.splitText('  ')).toEqual([]);
    expect(await c.splitText('Cats purr. Tax is due.')).toEqual(['Cats purr. Tax is due.']);
    expect(embedder.calls).toEqual([]);
  });

  it('batches and retries embedding calls', async () => {
    const inner = topicEmbedder();
    let failures = 1;
    const embedder: Embedder = {
      ...inner,
      embedQuery: (t) => inner.embedQuery(t),
      embedMany: async (ts) => {
        if (failures-- > 0) throw new Error('rate limited');
        return inner.embedMany(ts);
      },
    };
    const c = new SemanticChunker({ embedder, minSize: 5, batchSize: 3, retryDelayMs: 1 });
    await c.splitText(cats + tax);
    expect(inner.calls.map((b) => b.length).sort()).toEqual([2, 3, 3]);
  });

  it('works in createRag and costs nothing for unchanged documents', async () => {
    const embedder = topicEmbedder();
    const chunker = new SemanticChunker({ embedder, minSize: 5, bufferSize: 0, breakpointPercentile: 90 });
    const rag = createRag({ store: tinyStore(), embedder, chunker });
    const doc = { docId: 'a', input: { kind: 'text' as const, text: cats + tax } };
    expect((await rag.ingest(doc)).chunks).toBe(2);
    const calls = embedder.calls.length;
    expect((await rag.ingest(doc)).skipped).toBe(true);
    expect(embedder.calls.length).toBe(calls);
  });

  it('rejects invalid options', () => {
    const embedder = topicEmbedder();
    expect(() => new SemanticChunker({ embedder, breakpointPercentile: 120 })).toThrow();
    expect(() => new SemanticChunker({ embedder, size: 50, minSize: 60 })).toThrow();
  });
});
