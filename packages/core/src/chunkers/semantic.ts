import type { ChunkPiece, Chunker, Embedder, Metadata } from '../types.js';
import { chunkArray, mapWithConcurrency, withRetry } from '../util/async.js';
import { cosineSimilarity } from '../util/vector.js';
import { approxTokenLength, type LengthFunction } from './length.js';
import { RecursiveChunker } from './recursive.js';

export interface SemanticChunkerOptions {
  /** Used to compare sentences. Can be a cheaper model than the one used for search. */
  embedder: Embedder;
  /** Max chunk size, measured by `lengthFunction`. Default 800. */
  size?: number;
  /** Chunks smaller than this are merged with a neighbour when the result fits `size`. Default 100. */
  minSize?: number;
  /**
   * Splits where the change in meaning is larger than this share of all changes in the text:
   * 95 (default) keeps only the sharpest 5%. Lower values give more, smaller chunks.
   */
  breakpointPercentile?: number;
  /** Neighbouring sentences embedded together with each sentence, to smooth out noise. Default 1. */
  bufferSize?: number;
  /** Language for sentence detection, e.g. `id`. Default: the runtime's locale. */
  locale?: string;
  /** Sentences per embedding call. Default 64. */
  batchSize?: number;
  /** Embedding calls in flight at once. Default 2. */
  concurrency?: number;
  /** Retries per failed embedding call (exponential backoff). Default 3. */
  retries?: number;
  /** Delay before the first retry. Default 500 ms. */
  retryDelayMs?: number;
  lengthFunction?: LengthFunction;
}

/**
 * Splits where the topic changes, found by embedding every sentence and comparing neighbours.
 * Suits long text without headings, such as transcripts. Costs roughly
 * `1 + 2 * bufferSize` times the document's tokens in extra embeddings at ingest.
 */
export class SemanticChunker implements Chunker {
  private readonly embedder: Embedder;
  private readonly size: number;
  private readonly minSize: number;
  private readonly percentile: number;
  private readonly buffer: number;
  private readonly len: LengthFunction;
  private readonly segmenter: Intl.Segmenter;
  private readonly fallback: RecursiveChunker;
  private readonly calls: { batchSize: number; concurrency: number; retries: number; baseDelayMs: number };

  constructor(opts: SemanticChunkerOptions) {
    this.embedder = opts.embedder;
    this.size = opts.size ?? 800;
    this.minSize = opts.minSize ?? Math.min(100, Math.floor(this.size / 8));
    this.percentile = opts.breakpointPercentile ?? 95;
    this.buffer = opts.bufferSize ?? 1;
    this.len = opts.lengthFunction ?? approxTokenLength;
    if (this.minSize < 0 || this.minSize > this.size) throw new Error('minSize must be between 0 and size');
    if (this.percentile < 0 || this.percentile > 100) throw new Error('breakpointPercentile must be between 0 and 100');
    if (!Number.isInteger(this.buffer) || this.buffer < 0) throw new Error('bufferSize must be an integer >= 0');
    this.segmenter = new Intl.Segmenter(opts.locale, { granularity: 'sentence' });
    this.fallback = new RecursiveChunker({ size: this.size, overlap: 0, lengthFunction: this.len });
    this.calls = {
      batchSize: opts.batchSize ?? 64,
      concurrency: opts.concurrency ?? 2,
      retries: opts.retries ?? 3,
      baseDelayMs: opts.retryDelayMs ?? 500,
    };
  }

  async split(text: string, meta: Metadata): Promise<ChunkPiece[]> {
    return (await this.splitText(text)).map((t) => ({ text: t, metadata: { ...meta } }));
  }

  async splitText(text: string): Promise<string[]> {
    if (!text.trim()) return [];
    if (this.len(text) <= this.minSize) return [text.trim()];
    const sentences = this.sentences(text);
    const distances = await this.distances(sentences);
    const threshold = percentile(distances, this.percentile);

    const groups: string[] = [];
    let current = sentences[0]!;
    for (let i = 1; i < sentences.length; i++) {
      if (distances[i - 1]! > threshold) {
        groups.push(current);
        current = '';
      }
      current += sentences[i]!;
    }
    groups.push(current);

    return this.mergeSmall(groups)
      .flatMap((g) => this.fallback.splitText(g))
      .filter(Boolean);
  }

  /** Sentences keep their trailing whitespace, so joining them restores the text. */
  private sentences(text: string): string[] {
    const out: string[] = [];
    for (const { segment } of this.segmenter.segment(text)) {
      if (!segment.trim() && out.length) out[out.length - 1] += segment;
      else if (this.len(segment) <= this.size) out.push(segment);
      // Unpunctuated text can be one endless "sentence"; cut it so it can be embedded.
      else for (const part of this.fallback.splitText(segment)) out.push(`${part} `);
    }
    return out;
  }

  /** Cosine distance between each sentence and the next. */
  private async distances(sentences: string[]): Promise<number[]> {
    if (sentences.length < 2) return [];
    const windows = sentences.map((_, i) =>
      sentences
        .slice(Math.max(0, i - this.buffer), i + this.buffer + 1)
        .join('')
        .trim(),
    );
    const { batchSize, concurrency, ...retry } = this.calls;
    const vectors = (
      await mapWithConcurrency(chunkArray(windows, batchSize), concurrency, (batch) =>
        withRetry(() => this.embedder.embedMany(batch), retry),
      )
    ).flat();
    if (vectors.length !== windows.length) {
      throw new Error(`Embedder returned ${vectors.length} vectors for ${windows.length} texts`);
    }
    return vectors.slice(1).map((v, i) => 1 - cosineSimilarity(vectors[i]!, v));
  }

  private mergeSmall(groups: string[]): string[] {
    const out: string[] = [];
    for (const g of groups) {
      const prev = out[out.length - 1];
      const small = prev !== undefined && (this.len(g) < this.minSize || this.len(prev) < this.minSize);
      if (small && this.len(prev + g) <= this.size) out[out.length - 1] = prev + g;
      else out.push(g);
    }
    return out;
  }
}

/** Linear-interpolated percentile. */
function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}
