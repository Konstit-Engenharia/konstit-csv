import {
  describe,
  expect,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  countCsvFile,
  csv,
  NativeCsvParser,
  parseCsvFileProjected,
} from '../src/index.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from './fixtures.ts';

const validFixture = 'api/fixed-projection.csv';
const invalidFixture = 'api/fixed-projection-short-row.csv';
const validPath = csvFixturePath(validFixture);
const invalidPath = csvFixturePath(invalidFixture);
const mismatch = /fixed row column count mismatch/;

async function collect(stream: AsyncIterable<string[][]>): Promise<string[][]> {
  const rows: string[][] = [];
  for await (const batch of stream) {
    rows.push(...batch);
  }
  return rows;
}

describe('fixed columns with projection and filters', () => {
  test('validates physical rows before projection and filtering in both encodings', async () => {
    const valid = readCsvFixture(validFixture).toString('utf8');
    const invalid = readCsvFixture(invalidFixture).toString('utf8');
    for (const encoding of ['utf8', 'latin1'] as const) {
      const options = { columns: [2, 0] as const, delimiter: ';', encoding, fixedColumns: 3, where: csv.column(0).equals('keep') };
      const bytes = Buffer.from(valid, encoding);
      expect(await csv.parse(bytes, options)).toEqual([['1', 'keep'], ['3', 'keep']]);
      expect(await csv.parse(bytes, { ...options, where: undefined })).toHaveLength(3);
      for (const bad of ['keep;only', 'ignore;too;many;fields\n', invalid]) {
        await rejects(csv.parse(Buffer.from(bad, encoding), options), mismatch);
      }
    }
  });

  test('checks split and final rows across serial streaming surfaces and counts', async () => {
    const options = { chunkSize: 2, columns: [2, 0] as const, delimiter: ';', fixedColumns: 3, where: csv.column(0).equals('keep') };
    expect(await collect(csv.rows(validPath, options))).toEqual([['1', 'keep'], ['3', 'keep']]);
    await rejects(collect(csv.rows(invalidPath, options)), mismatch);
    await rejects(collect(csv.rows(invalidPath, { ...options, where: undefined })), mismatch);
    await rejects(
      (async () => {
        for await (using batch of csv.batches(invalidPath, options)) {
          expect(batch.rowCount).toBeGreaterThan(0);
        }
      })(),
      mismatch,
    );
    await rejects(
      collect(parseCsvFileProjected(invalidPath, {
        chunkSize: 2,
        delimiter: ';',
        fixedColumns: 3,
        columns: [2, 0],
        filters: [{ column: 0, value: 'keep' }],
      })),
      mismatch,
    );
    await rejects(csv.count(invalidPath, options), mismatch);
    await rejects(csv.count(invalidPath, { delimiter: ';', fixedColumns: 3 }), mismatch);
    await rejects(countCsvFile(invalidPath, { delimiter: ';', fixedColumns: 3 }), mismatch);
    expect(await csv.count(validPath, options)).toBe(2);
    expect(await csv.count(validPath, { delimiter: ';', fixedColumns: 3 })).toBe(3);
  });

  test('validates fixed columns when counting chunks directly', () => {
    using parser = new NativeCsvParser({ delimiter: ';', fixedColumns: 3 });
    expect(parser.writeCount(Buffer.from('a;b;c\nx;'))).toBe(1);
    expect(() => parser.writeCount(Buffer.from('y'), true)).toThrow(mismatch);
  });

  test('counts physical columns across quoted separators, split CRLFs and an unterminated final record', async () => {
    const path = csvFixturePath('api/fixed-count-mixed-endings.csv');
    for (const chunkSize of [1, 2, 15, 16, 17, 64]) {
      const options = { chunkSize, encoding: 'utf8', delimiter: ';', fixedColumns: 3, skipRows: 1 } as const;
      expect(await csv.count(path, options)).toBe(3);
      expect(await countCsvFile(path, options)).toBe(3);
    }
  });

  test('validates skipped widths and stops checking at the limit', async () => {
    const options = { delimiter: ';', fixedColumns: 2, skipRows: 1, limit: 1 };
    await rejects(csv.count(csvFixturePath('api/fixed-count-invalid-skipped-row.csv'), options), mismatch);
    const path = csvFixturePath('api/fixed-count-invalid-after-limit.csv');
    expect(await csv.count(path, options)).toBe(1);
    await rejects(csv.count(path, { ...options, limit: 2 }), mismatch);
  });

  test('counts empty records as one field and ignores empty input', async () => {
    expect(await csv.count(csvFixturePath('empty.csv'), { fixedColumns: 1 })).toBe(0);
    const path = csvFixturePath('api/fixed-count-empty-records.csv');
    expect(await csv.count(path, { fixedColumns: 1 })).toBe(3);
    await rejects(csv.count(path, { fixedColumns: 2 }), mismatch);
  });
});
