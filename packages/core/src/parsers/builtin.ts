import type { ParsedSection, Parser, ParserInput } from '../types.js';
import { htmlToText } from './html.js';

type Format = 'text' | 'markdown' | 'html';

const EXT_FORMAT: Record<string, Format> = {
  txt: 'text',
  text: 'text',
  log: 'text',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
};

const MIME_FORMAT: Record<string, Format> = {
  'text/plain': 'text',
  'text/markdown': 'markdown',
  'text/x-markdown': 'markdown',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
};

function fileFormat(input: Extract<ParserInput, { kind: 'file' }>): Format | undefined {
  const mime = input.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (mime && MIME_FORMAT[mime]) return MIME_FORMAT[mime];
  const ext = input.filename.toLowerCase().split('.').pop() ?? '';
  return EXT_FORMAT[ext];
}

/**
 * Handles plain text, Markdown, simple HTML (inline or as a file) and inline tables. Always
 * registered last, so parsers passed in `createRag({ parsers })` take precedence.
 */
export function textParser(): Parser {
  return {
    name: 'text',
    supports(input) {
      if (input.kind === 'text' || input.kind === 'table') return true;
      if (input.kind === 'file') return fileFormat(input) !== undefined;
      return false;
    },
    async parse(input): Promise<ParsedSection[]> {
      if (input.kind === 'table') return [{ text: '', table: input.table, metadata: { format: 'table' } }];
      let raw: string;
      let format: Format;
      const metadata: ParsedSection['metadata'] = {};
      if (input.kind === 'text') {
        raw = input.text;
        format = input.format ?? 'text';
      } else if (input.kind === 'file') {
        format = fileFormat(input) ?? 'text';
        raw = new TextDecoder('utf-8', { fatal: false }).decode(input.data).replace(/^\uFEFF/, '');
        metadata.filename = input.filename;
      } else {
        throw new Error('textParser does not fetch URLs');
      }

      if (format === 'html') {
        const { text, title } = htmlToText(raw);
        if (title) metadata.title = title;
        // HTML is converted to Markdown-style headings, so it can be chunked like Markdown.
        return [{ text, metadata: { ...metadata, format: 'markdown' } }];
      }
      return [{ text: raw, metadata: { ...metadata, format } }];
    },
  };
}
