import { RagError } from '../errors.js';
import type { TableCell, TableData } from '../types.js';
import { normalizeText } from './normalize.js';

export function isEmptyCell(cell: TableCell | undefined): boolean {
  return cell === null || cell === undefined || cell === '';
}

export function cellToString(cell: TableCell | undefined): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return '';
    const iso = cell.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  return String(cell);
}

/** Cleans cells and turns dates into strings, so equal tables always hash equally. */
export function normalizeTable(table: TableData): TableData {
  const columns = table.columns.map((c, i) => normalizeText(c) || `Column ${i + 1}`);
  if (columns.length === 0) throw new RagError('INVALID_INPUT', 'A table needs at least one column');
  const rows = table.rows.map((row, i) => {
    if (row.length > columns.length) {
      throw new RagError('INVALID_INPUT', `Table row ${i + 1} has ${row.length} cells for ${columns.length} columns`);
    }
    return row.map((cell) => {
      if (typeof cell === 'string') return normalizeText(cell);
      if (cell instanceof Date) return cellToString(cell);
      return cell ?? null;
    });
  });
  return {
    columns,
    rows,
    ...(table.title ? { title: normalizeText(table.title) } : {}),
    ...(table.sheet ? { sheet: normalizeText(table.sheet) } : {}),
  };
}

/** Builds table data from objects; columns are the union of all keys, in order of appearance. */
export function tableFromRecords(
  records: Record<string, TableCell | undefined>[],
  opts: { title?: string; sheet?: string } = {},
): TableData {
  const index = new Map<string, number>();
  for (const r of records) for (const k of Object.keys(r)) if (!index.has(k)) index.set(k, index.size);
  const columns = [...index.keys()];
  return { ...opts, columns, rows: records.map((r) => columns.map((c) => r[c] ?? null)) };
}
