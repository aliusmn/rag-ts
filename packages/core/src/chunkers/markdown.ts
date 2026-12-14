import type { ChunkPiece, Chunker, Metadata } from '../types.js';
import { approxTokenLength, type LengthFunction } from './length.js';
import { RecursiveChunker } from './recursive.js';

export interface MarkdownChunkerOptions {
  size?: number;
  overlap?: number;
  lengthFunction?: LengthFunction;
  /** Prefix each chunk with its heading path, e.g. `[Handbook > Leave > Annual leave]`. Default true. */
  breadcrumb?: boolean;
  /** Headings deeper than this do not start a new section. Default 6. */
  maxHeadingDepth?: number;
}

interface Section {
  path: string[];
  lines: string[];
  hasBody: boolean;
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]*(```|~~~)/;

/**
 * Splits Markdown at headings so a chunk never mixes two sections, and carries the
 * heading trail so a chunk keeps its context. Oversized sections are split further
 * with `RecursiveChunker`.
 */
export class MarkdownChunker implements Chunker {
  private readonly inner: RecursiveChunker;
  private readonly breadcrumb: boolean;
  private readonly maxDepth: number;
  private readonly len: LengthFunction;
  private readonly size: number;
  private readonly overlap: number;

  constructor(opts: MarkdownChunkerOptions = {}) {
    this.size = opts.size ?? 800;
    this.overlap = opts.overlap ?? 100;
    this.len = opts.lengthFunction ?? approxTokenLength;
    this.breadcrumb = opts.breadcrumb ?? true;
    this.maxDepth = opts.maxHeadingDepth ?? 6;
    this.inner = new RecursiveChunker({ size: this.size, overlap: this.overlap, lengthFunction: this.len });
  }

  split(text: string, meta: Metadata): ChunkPiece[] {
    const out: ChunkPiece[] = [];
    for (const section of this.sections(text)) {
      if (!section.hasBody) continue;
      const body = section.lines.join('\n').trim();
      const crumb = this.breadcrumb && section.path.length ? `[${section.path.join(' > ')}]\n` : '';
      const metadata: Metadata = { ...meta };
      if (section.path.length) {
        metadata.headingPath = [...section.path];
        metadata.heading = section.path[section.path.length - 1]!;
      }

      const budget = this.size - this.len(crumb);
      const pieces =
        this.len(body) <= this.size - this.len(crumb)
          ? [body]
          : budget > this.overlap
            ? new RecursiveChunker({ size: budget, overlap: this.overlap, lengthFunction: this.len }).splitText(body)
            : this.inner.splitText(body);
      for (const p of pieces) out.push({ text: crumb + p, metadata: { ...metadata } });
    }
    return out;
  }

  private sections(text: string): Section[] {
    const sections: Section[] = [];
    const stack: { level: number; title: string }[] = [];
    let current: Section = { path: [], lines: [], hasBody: false };
    let inFence = false;

    for (const line of text.split('\n')) {
      if (FENCE.test(line)) inFence = !inFence;
      const m = !inFence ? HEADING.exec(line) : null;
      if (m && m[1]!.length <= this.maxDepth) {
        sections.push(current);
        const level = m[1]!.length;
        while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
        stack.push({ level, title: m[2]!.trim() });
        current = { path: stack.map((s) => s.title), lines: [line], hasBody: false };
        continue;
      }
      current.lines.push(line);
      if (line.trim()) current.hasBody = true;
    }
    sections.push(current);
    return sections;
  }
}
