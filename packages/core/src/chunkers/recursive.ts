import type { ChunkPiece, Chunker, Metadata } from '../types.js';
import { approxTokenLength, type LengthFunction } from './length.js';

export interface RecursiveChunkerOptions {
  /** Max chunk size, measured by `lengthFunction` (tokens by default). Default 800. */
  size?: number;
  /** Overlap between consecutive chunks, same unit as `size`. Default 100. */
  overlap?: number;
  /** Tried in order; the first one present in the text is used. */
  separators?: string[];
  lengthFunction?: LengthFunction;
}

export const DEFAULT_SEPARATORS = ['\n\n', '\n', '. ', '? ', '! ', '; ', ', ', ' ', ''];

/**
 * Splits on the coarsest separator first (paragraphs, then lines, sentences, words)
 * and only falls back to finer ones for pieces that are still too large. Adjacent
 * pieces are then merged up to `size` with `overlap` carried into the next chunk.
 */
export class RecursiveChunker implements Chunker {
  readonly size: number;
  readonly overlap: number;
  private readonly separators: string[];
  private readonly len: LengthFunction;

  constructor(opts: RecursiveChunkerOptions = {}) {
    this.size = opts.size ?? 800;
    this.overlap = opts.overlap ?? 100;
    this.separators = opts.separators ?? DEFAULT_SEPARATORS;
    this.len = opts.lengthFunction ?? approxTokenLength;
    if (this.size <= 0) throw new Error('size must be > 0');
    if (this.overlap < 0 || this.overlap >= this.size) throw new Error('overlap must be >= 0 and < size');
  }

  split(text: string, meta: Metadata): ChunkPiece[] {
    return this.splitText(text).map((t) => ({ text: t, metadata: { ...meta } }));
  }

  /** Splits into strings, each at most `size` long. */
  splitText(text: string): string[] {
    if (!text.trim()) return [];
    return this.splitRecursive(text, this.separators)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private splitRecursive(text: string, separators: string[]): string[] {
    let sep = '';
    let rest: string[] = [];
    for (let i = 0; i < separators.length; i++) {
      const s = separators[i]!;
      if (s === '' || text.includes(s)) {
        sep = s;
        rest = separators.slice(i + 1);
        break;
      }
    }
    if (sep === '') return this.hardSplit(text);

    // Keep the separator attached to the preceding piece so joins are lossless.
    const parts = text
      .split(sep)
      .map((p, i, all) => (i < all.length - 1 ? p + sep : p))
      .filter((p) => p !== '');

    const out: string[] = [];
    let good: string[] = [];
    for (const part of parts) {
      if (this.len(part) <= this.size) {
        good.push(part);
        continue;
      }
      if (good.length) {
        out.push(...this.merge(good));
        good = [];
      }
      out.push(...(rest.length ? this.splitRecursive(part, rest) : this.hardSplit(part)));
    }
    if (good.length) out.push(...this.merge(good));
    return out;
  }

  private merge(parts: string[]): string[] {
    const docs: string[] = [];
    const current: string[] = [];
    let total = 0;
    for (const part of parts) {
      const l = this.len(part);
      if (total + l > this.size && current.length) {
        docs.push(current.join(''));
        // Drop pieces from the front until only `overlap` remains (and the next piece fits).
        while (current.length && (total > this.overlap || total + l > this.size)) {
          total -= this.len(current.shift()!);
        }
      }
      current.push(part);
      total += l;
    }
    if (current.length) docs.push(current.join(''));
    return docs;
  }

  /** Last resort for a single unbreakable run (e.g. a huge token): cut at the size limit. */
  private hardSplit(text: string): string[] {
    const out: string[] = [];
    let start = 0;
    while (start < text.length) {
      // Binary search the longest slice that fits.
      let lo = start + 1;
      let hi = text.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (this.len(text.slice(start, mid)) <= this.size) lo = mid;
        else hi = mid - 1;
      }
      out.push(text.slice(start, lo));
      start = lo;
    }
    return out;
  }
}
