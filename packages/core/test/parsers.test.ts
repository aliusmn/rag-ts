import { describe, expect, it } from 'vitest';
import { htmlToText, normalizeText, textParser } from '../src/index.js';

const enc = new TextEncoder();

describe('textParser', () => {
  const p = textParser();

  it('supports inline text and text-like files only', () => {
    expect(p.supports({ kind: 'text', text: 'x' })).toBe(true);
    expect(p.supports({ kind: 'file', data: enc.encode('x'), filename: 'a.md' })).toBe(true);
    expect(p.supports({ kind: 'file', data: enc.encode('x'), filename: 'a.bin', mimeType: 'text/html' })).toBe(true);
    expect(p.supports({ kind: 'file', data: enc.encode('x'), filename: 'a.pdf' })).toBe(false);
    expect(p.supports({ kind: 'url', url: 'https://x' })).toBe(false);
  });

  it('decodes files and strips a BOM', async () => {
    const [s] = await p.parse({ kind: 'file', data: enc.encode('\uFEFF# Hi'), filename: 'a.md' });
    expect(s).toEqual({ text: '# Hi', metadata: { filename: 'a.md', format: 'markdown' } });
  });

  it('converts HTML to markdown-style text', async () => {
    const html =
      '<html><head><title>T &amp; C</title><style>x{}</style></head><body><h2>Terms</h2><p>One&nbsp;two</p><script>evil()</script><ul><li>a</li><li>b</li></ul></body></html>';
    const [s] = await p.parse({ kind: 'text', text: html, format: 'html' });
    expect(s!.metadata).toEqual({ title: 'T & C', format: 'markdown' });
    expect(normalizeText(s!.text)).toBe('## Terms\n\nOne two\n\n- a\n- b');
  });
});

describe('htmlToText', () => {
  it('decodes numeric entities', () => {
    expect(htmlToText('&#65;&#x42;').text).toBe('AB');
  });
});

describe('normalizeText', () => {
  it('cleans whitespace and control characters', () => {
    expect(normalizeText('a\r\nb\u0007  c   \n\n\n\nd  ')).toBe('a\nb c\n\nd');
  });
});
