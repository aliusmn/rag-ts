import { describe, expect, it } from 'vitest';
import { MarkdownChunker, RecursiveChunker, approxTokenLength } from '../src/index.js';

const words = (n: number, w = 'lorem') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');

describe('RecursiveChunker', () => {
  it('returns one chunk for short text', () => {
    const c = new RecursiveChunker({ size: 100, overlap: 10 });
    expect(c.split('Hello world.', { a: 1 })).toEqual([{ text: 'Hello world.', metadata: { a: 1 } }]);
  });

  it('returns nothing for blank text', () => {
    expect(new RecursiveChunker().split('  \n\n ', {})).toEqual([]);
  });

  it('keeps every chunk within size', () => {
    const c = new RecursiveChunker({ size: 50, overlap: 10 });
    const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}. ${words(20)}`).join('\n\n');
    const chunks = c.splitText(text);
    expect(chunks.length).toBeGreaterThan(5);
    for (const ch of chunks) expect(approxTokenLength(ch)).toBeLessThanOrEqual(50);
  });

  it('prefers paragraph boundaries', () => {
    const c = new RecursiveChunker({ size: 30, overlap: 0 });
    const p1 = 'a'.repeat(80);
    const p2 = 'b'.repeat(80);
    expect(c.splitText(`${p1}\n\n${p2}`)).toEqual([p1, p2]);
  });

  it('overlaps consecutive chunks', () => {
    const c = new RecursiveChunker({ size: 20, overlap: 8 });
    const chunks = c.splitText(words(100));
    for (let i = 1; i < chunks.length; i++) {
      const prevTail = chunks[i - 1]!.split(' ').slice(-2).join(' ');
      expect(chunks[i]!.startsWith(prevTail) || chunks[i]!.includes(prevTail)).toBe(true);
    }
  });

  it('hard-splits an unbreakable run', () => {
    const c = new RecursiveChunker({ size: 10, overlap: 0 });
    const chunks = c.splitText('x'.repeat(200));
    expect(chunks.join('')).toBe('x'.repeat(200));
    for (const ch of chunks) expect(approxTokenLength(ch)).toBeLessThanOrEqual(10);
  });

  it('accepts a custom length function', () => {
    const c = new RecursiveChunker({
      size: 5,
      overlap: 0,
      lengthFunction: (t) => t.split(/\s+/).filter(Boolean).length,
    });
    const chunks = c.splitText(words(12));
    expect(chunks.map((x) => x.split(' ').length)).toEqual([5, 5, 2]);
  });

  it('rejects overlap >= size', () => {
    expect(() => new RecursiveChunker({ size: 10, overlap: 10 })).toThrow();
  });
});

describe('MarkdownChunker', () => {
  const md = [
    'Intro text.',
    '# Handbook',
    '## Leave',
    '### Annual leave',
    'You get 12 days.',
    '### Sick leave',
    'Bring a note.',
    '```',
    '# not a heading',
    '```',
    '## Pay',
    'Paid monthly.',
  ].join('\n');

  it('splits at headings with breadcrumbs and heading metadata', () => {
    const chunks = new MarkdownChunker().split(md, { src: 'x' });
    expect(chunks.map((c) => c.text)).toEqual([
      'Intro text.',
      '[Handbook > Leave > Annual leave]\n### Annual leave\nYou get 12 days.',
      '[Handbook > Leave > Sick leave]\n### Sick leave\nBring a note.\n```\n# not a heading\n```',
      '[Handbook > Pay]\n## Pay\nPaid monthly.',
    ]);
    expect(chunks[1]!.metadata).toEqual({
      src: 'x',
      headingPath: ['Handbook', 'Leave', 'Annual leave'],
      heading: 'Annual leave',
    });
    expect(chunks[0]!.metadata).toEqual({ src: 'x' });
  });

  it('can disable breadcrumbs', () => {
    const chunks = new MarkdownChunker({ breadcrumb: false }).split('# A\ntext', {});
    expect(chunks[0]!.text).toBe('# A\ntext');
  });

  it('splits oversized sections, keeping the breadcrumb on each piece', () => {
    const chunks = new MarkdownChunker({ size: 40, overlap: 5 }).split(`# Big\n${words(200)}`, {});
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.text.startsWith('[Big]\n')).toBe(true);
      expect(approxTokenLength(c.text)).toBeLessThanOrEqual(40);
    }
  });
});
