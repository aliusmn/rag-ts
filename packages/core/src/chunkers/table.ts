import type { ChunkPiece, Chunker, Metadata, MetadataValue, TableCell, TableData } from '../types.js';
import { cellToString, isEmptyCell } from '../util/table.js';
import { approxTokenLength, type LengthFunction } from './length.js';
import { RecursiveChunker } from './recursive.js';

export interface TableChunkerOptions {
  /**
   * - `row-group` (default): as many rows as fit in `size`, as a Markdown table with the header repeated.
   * - `row`: one chunk per row, written as `Column: value` lines. Best for looking up single records.
   */
  mode?: 'row-group' | 'row';
  /** Max chunk size, measured by `lengthFunction`. Default 800. */
  size?: number;
  /** Max rows per chunk in `row-group` mode. Default: as many as fit. */
  maxRows?: number;
  /**
   * Columns copied into chunk metadata so they can be used in filters. Pass an object to
   * rename them: `{ 'Kota Asal': 'city' }`. In `row` mode the value keeps its type; in
   * `row-group` mode it is the list of distinct values in the chunk, as strings.
   */
  metadataColumns?: string[] | Record<string, string>;
  lengthFunction?: LengthFunction;
}

/**
 * Splits tables between rows, never inside one, and repeats the header and table name in
 * every chunk so each one can be understood on its own. Sections without table data are
 * split with `RecursiveChunker`.
 */
export class TableChunker implements Chunker {
  private readonly mode: 'row-group' | 'row';
  private readonly size: number;
  private readonly maxRows: number;
  private readonly metadataColumns: [column: string, key: string][];
  private readonly len: LengthFunction;

  constructor(opts: TableChunkerOptions = {}) {
    this.mode = opts.mode ?? 'row-group';
    this.size = opts.size ?? 800;
    this.maxRows = opts.maxRows ?? Infinity;
    this.len = opts.lengthFunction ?? approxTokenLength;
    const cols = opts.metadataColumns ?? [];
    this.metadataColumns = Array.isArray(cols) ? cols.map((c) => [c, c]) : Object.entries(cols);
    if (this.size <= 0) throw new Error('size must be > 0');
    if (this.maxRows < 1) throw new Error('maxRows must be >= 1');
  }

  split(text: string, meta: Metadata): ChunkPiece[] {
    const overlap = Math.min(100, Math.floor(this.size / 8));
    return new RecursiveChunker({ size: this.size, overlap, lengthFunction: this.len }).split(text, meta);
  }

  splitTable(table: TableData, meta: Metadata): ChunkPiece[] {
    const columns = this.metadataColumns.map(([column, key]) => {
      const index = table.columns.indexOf(column);
      if (index < 0) throw new Error(`metadataColumns: the table has no column "${column}"`);
      return { index, key };
    });
    const out: ChunkPiece[] = [];
    const emit = (text: string, start: number, end: number) => {
      const metadata: Metadata = {};
      for (const { index, key } of columns) {
        const value = this.columnValue(table.rows.slice(start, end).map((r) => r[index]));
        if (value !== undefined) metadata[key] = value;
      }
      // The document's metadata wins, so a column can never replace e.g. its tenantId.
      Object.assign(metadata, meta, { rowStart: start + 1, rowEnd: end });
      if (table.title) metadata.tableTitle = table.title;
      if (table.sheet) metadata.sheet = table.sheet;
      out.push({ text, metadata });
    };

    const header = `${mdRow(table.columns)}\n${mdRow(table.columns.map(() => '---'))}\n`;
    // Measured with the widest possible row numbers, so the real label is never longer.
    const total = table.rows.length;
    const overhead = this.len(this.label(table, total, total) + header);

    let start = 0;
    let lines: string[] = [];
    let used = 0;
    const flush = (end: number) => {
      if (lines.length) emit(this.label(table, start + 1, end) + header + lines.join(''), start, end);
      lines = [];
      used = 0;
      start = end;
    };

    for (let i = 0; i < total; i++) {
      const row = table.rows[i]!;
      if (row.every(isEmptyCell)) {
        // Close the group so `rowStart`/`rowEnd` stay exact.
        flush(i);
        start = i + 1;
        continue;
      }
      if (this.mode === 'row') {
        for (const text of this.rowTexts(table, i)) emit(text, i, i + 1);
        continue;
      }
      const line = `${mdRow(table.columns.map((_, c) => cellToString(row[c])))}\n`;
      const cost = this.len(line);
      if (lines.length && (overhead + used + cost > this.size || lines.length >= this.maxRows)) flush(i);
      if (overhead + cost > this.size) {
        // A single row larger than a chunk: fall back to `Column: value` pieces.
        for (const text of this.rowTexts(table, i)) emit(text, i, i + 1);
        start = i + 1;
        continue;
      }
      lines.push(line);
      used += cost;
    }
    flush(total);
    return out.map((p) => ({ ...p, text: p.text.trimEnd() }));
  }

  private label(table: TableData, from: number, to: number): string {
    const parts: string[] = [];
    if (table.title) parts.push(`Table: ${table.title}`);
    if (table.sheet) parts.push(`Sheet: ${table.sheet}`);
    parts.push(from === to ? `Row ${from} of ${table.rows.length}` : `Rows ${from}-${to} of ${table.rows.length}`);
    return `[${parts.join(' | ')}]\n`;
  }

  /** One row as `Column: value` lines; more than one text only if the row exceeds `size`. */
  private rowTexts(table: TableData, i: number): string[] {
    const label = this.label(table, i + 1, i + 1);
    const row = table.rows[i]!;
    const body = table.columns
      .map((name, c) => (isEmptyCell(row[c]) ? '' : `${name}: ${cellToString(row[c])}`))
      .filter(Boolean)
      .join('\n');
    if (this.len(label + body) <= this.size) return [label + body];
    const budget = Math.max(1, this.size - this.len(label));
    return new RecursiveChunker({ size: budget, overlap: 0, lengthFunction: this.len })
      .splitText(body)
      .map((t) => label + t);
  }

  private columnValue(cells: (TableCell | undefined)[]): MetadataValue | undefined {
    const present = cells.filter((c) => !isEmptyCell(c));
    if (present.length === 0) return undefined;
    if (this.mode === 'row') {
      const v = present[0];
      return typeof v === 'number' || typeof v === 'boolean' ? v : cellToString(v);
    }
    return [...new Set(present.map(cellToString))];
  }
}

function mdRow(cells: string[]): string {
  return `| ${cells.map((c) => c.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n+/g, ' ')).join(' | ')} |`;
}
