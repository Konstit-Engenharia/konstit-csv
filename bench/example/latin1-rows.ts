import assert from 'node:assert/strict';
import {
  csv,
  type CsvRowsOptions,
} from '../../src/index.ts';

export const latin1CorpusPath = 'corpus/large/example.csv';
export const latin1CorpusChunkSize = Number(Bun.env['CSV_BENCH_CHUNK_SIZE'] ?? 1024 * 1024);
const corpusOptions = {
  chunkSize: latin1CorpusChunkSize,
  delimiter: ';',
  encoding: 'latin1',
  fixedColumns: 30,
  reuseArrays: true,
} as const;

interface CorpusTotals {
  rows: number;
  fields: number;
  chars: number;
}

export async function scanLatin1Corpus(
  path: string,
  validation: Pick<CsvRowsOptions, 'strict' | 'maxRecordBytes' | 'limit'> = {},
): Promise<CorpusTotals> {
  let rows = 0;
  let fields = 0;
  let chars = 0;
  for await (const batch of csv.rows(path, { ...corpusOptions, ...validation })) {
    rows += batch.length;
    for (const row of batch) {
      fields += row.length;
      for (const value of row) {
        chars += value.length;
      }
    }
  }
  assert.equal(rows, validation.limit ?? 29_093_533);
  assert.equal(fields, rows * corpusOptions.fixedColumns);
  if (validation.limit === undefined) {
    assert.equal(chars, 4_162_040_956);
  }
  return { rows, fields, chars };
}
