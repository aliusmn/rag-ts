import { describe, expect, it } from 'vitest';
import { TableChunker, approxTokenLength, createRag, tableFromRecords, type TableData } from '../src/index.js';
import { fakeEmbedder, tinyStore } from './helpers.js';

const sales = (n: number): TableData => ({
  title: 'Sales',
  sheet: 'March',
  columns: ['SKU', 'City', 'Total'],
  rows: Array.from({ length: n }, (_, i) => [`A-${i + 1}`, i % 2 ? 'Bandung' : 'Jakarta', (i + 1) * 1000]),
});

describe('TableChunker', () => {
  it('repeats the header and table name in every chunk and covers every row once', () => {
    const table = sales(500);
    const chunks = new TableChunker({ size: 100 }).splitTable(table, { tenantId: 't1' });
    expect(chunks.length).toBeGreaterThan(10);
    let next = 1;
    for (const c of chunks) {
      expect(approxTokenLength(c.text)).toBeLessThanOrEqual(100);
      expect(c.text).toContain('| SKU | City | Total |\n| --- | --- | --- |');
      expect(c.metadata).toMatchObject({ tenantId: 't1', tableTitle: 'Sales', sheet: 'March', rowStart: next });
      next = (c.metadata.rowEnd as number) + 1;
    }
    expect(next).toBe(501);
    expect(chunks[0]!.text.startsWith('[Table: Sales | Sheet: March | Rows 1-')).toBe(true);
  });

  it('honours maxRows', () => {
    const chunks = new TableChunker({ maxRows: 2 }).splitTable(sales(5), {});
    expect(chunks.map((c) => [c.metadata.rowStart, c.metadata.rowEnd])).toEqual([
      [1, 2],
      [3, 4],
      [5, 5],
    ]);
  });

  it('row mode writes one self-describing chunk per row', () => {
    const chunks = new TableChunker({ mode: 'row', metadataColumns: { City: 'city', Total: 'total' } }).splitTable(
      sales(2),
      {},
    );
    expect(chunks[1]!.text).toBe('[Table: Sales | Sheet: March | Row 2 of 2]\nSKU: A-2\nCity: Bandung\nTotal: 2000');
    expect(chunks[1]!.metadata).toMatchObject({ city: 'Bandung', total: 2000 });
  });

  it('row-group mode lists the distinct values of metadata columns', () => {
    const [c] = new TableChunker({ metadataColumns: ['City'] }).splitTable(sales(4), {});
    expect(c!.metadata.City).toEqual(['Jakarta', 'Bandung']);
  });

  it('never lets a column override document metadata, and rejects unknown columns', () => {
    const table: TableData = { columns: ['tenantId'], rows: [['evil']] };
    const [c] = new TableChunker({ metadataColumns: ['tenantId'] }).splitTable(table, { tenantId: 't1' });
    expect(c!.metadata.tenantId).toBe('t1');
    expect(() => new TableChunker({ metadataColumns: ['nope'] }).splitTable(table, {})).toThrow(/no column "nope"/);
  });

  it('skips empty rows, escapes pipes and splits a row that is too large', () => {
    const table: TableData = {
      columns: ['A', 'B'],
      rows: [
        ['x|y', 'l1\nl2'],
        [null, ''],
        ['big', 'word '.repeat(300)],
      ],
    };
    const chunks = new TableChunker({ size: 60 }).splitTable(table, {});
    expect(chunks[0]!.text).toContain('| x\\|y | l1 l2 |');
    expect(chunks[0]!.metadata).toMatchObject({ rowStart: 1, rowEnd: 1 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks.slice(1)) {
      expect(c.metadata).toMatchObject({ rowStart: 3, rowEnd: 3 });
      expect(approxTokenLength(c.text)).toBeLessThanOrEqual(61);
    }
  });
});

describe('table ingest', () => {
  it('uses TableChunker automatically and detects changes', async () => {
    const store = tinyStore();
    const rag = createRag({ store, embedder: fakeEmbedder() });
    const doc = (day: number) => ({
      docId: 's',
      input: {
        kind: 'table' as const,
        table: tableFromRecords([
          { Name: 'Budi', Date: new Date(Date.UTC(2026, 2, day)) },
          { Name: 'Ani', Note: 'x' },
        ]),
      },
    });
    expect(await rag.ingest(doc(1))).toMatchObject({ chunks: 1, skipped: false });
    expect(store.rows.get('s::0')!.text).toBe(
      '[Rows 1-2 of 2]\n| Name | Date | Note |\n| --- | --- | --- |\n| Budi | 2026-03-01 |  |\n| Ani |  | x |',
    );
    expect((await rag.ingest(doc(1))).skipped).toBe(true);
    expect((await rag.ingest(doc(2))).skipped).toBe(false);
  });

  it('keeps using TableChunker when the configured chunker has no table support', async () => {
    const store = tinyStore();
    const rag = createRag({
      store,
      embedder: fakeEmbedder(),
      chunker: { split: () => [] },
    });
    await rag.ingest({ docId: 's', input: { kind: 'table', table: sales(3) } });
    expect(store.rows.get('s::0')!.text).toContain('| A-3 | Jakarta | 3000 |');
  });

  it('rejects rows with more cells than columns', async () => {
    const rag = createRag({ store: tinyStore(), embedder: fakeEmbedder() });
    await expect(
      rag.ingest({ docId: 's', input: { kind: 'table', table: { columns: ['A'], rows: [['1', '2']] } } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
