import {
  expect,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  csv,
  NativeCsvParser,
  parseCsvFileProjected,
} from '../src/index.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from './fixtures.ts';

async function* splitBytes(bytes: Uint8Array): AsyncGenerator<Uint8Array, void> {
  for (let index = 0; index < bytes.length; ++index) {
    yield bytes.subarray(index, index + 1);
  }
}

test('skips blank records and preserves empty fields across one-byte chunks', async () => {
  const input = Buffer.from('\r\n""\n,,\r \r\n\n"one\r\n\r\ntwo"\r\n\nlast');
  const expected = [[''], ['', '', ''], [' '], ['one\r\n\r\ntwo'], ['last']];
  const options = { delimiter: ',', skipEmptyLines: true } as const;
  expect(await csv.parse(input, options)).toEqual(expected);
  expect(await csv.parse(Buffer.from('\n'), { skipEmptyLines: false })).toEqual([['']]);
  for (const encoding of ['utf8', 'latin1'] as const) {
    const streamOptions = { ...options, encoding, compression: 'none' } as const;
    const rows = await Array.fromAsync(csv.rows(splitBytes(input), streamOptions));
    expect(rows.flat()).toEqual(expected);
    expect(await csv.count(splitBytes(input), streamOptions)).toBe(expected.length);
  }
});

test('uses nonblank records for strict schema and keeps input record positions', async () => {
  const input = Buffer.from('\r\n\r\nid,value\r\n\r\n1,keep\r\n\r\n2,drop\r\n');
  const options = {
    strict: true,
    skipEmptyLines: true,
    expectedHeaders: ['id', 'value'],
    skipRows: 3,
    limit: 1,
    minDataRows: 1,
  } as const;
  const rows = [['1', 'keep']];
  expect(await csv.parse(input, options)).toEqual(rows);
  expect(await csv.parse(input, { ...options, skipRows: 2, limit: 2 })).toEqual([['id', 'value'], ...rows]);
  const streamOptions = { ...options, encoding: 'utf8', compression: 'none' } as const;
  expect(await csv.count(splitBytes(input), { ...streamOptions, where: csv.column(1).equals('keep') })).toBe(1);
  await rejects(csv.count(splitBytes(input), { ...streamOptions, minDataRows: 2 }), /at least 2 data row\(s\), got 1/);
  await rejects(csv.parse(input, { ...options, expectedHeaders: ['other', 'value'] }), /header mismatch .* at record 3, field 1/);
  await rejects(
    csv.parse(Buffer.from('\nid,value\n\nshort\n'), { delimiter: ',', strict: true, skipEmptyLines: true }),
    /mismatch at record 4, field 1/,
  );
  await rejects(csv.parse(Buffer.from('\n\r\n'), options), /missing header row/);
});

test('accepts the Pollock trailing blank record with strict parsing and counting', async () => {
  const fixture = 'pollock/polluted_files/csv/file_double_trailing_newline.csv';
  const options = { skipEmptyLines: true, strict: true, chunkSize: 7 } as const;
  expect(await csv.parse(readCsvFixture(fixture), options)).toHaveLength(84);
  expect(await csv.count(csvFixturePath(fixture), options)).toBe(84);
  expect((await Array.fromAsync(parseCsvFileProjected(csvFixturePath(fixture), { ...options, columns: [0] }))).flat()).toHaveLength(84);
});

test('uses the configured record delimiter for raw output and fixed-width counts', async () => {
  const input = Buffer.from('\n\r\n\nlast');
  const options = { skipEmptyLines: true, quote: false, recordDelimiter: '\n', encoding: 'utf8', fixedColumns: 1 } as const;
  const records: string[] = [];
  for await (using batch of csv.batches(splitBytes(input), { ...options, output: 'raw-records' })) {
    for (let index = 0; index < batch.rowCount; ++index) {
      records.push(Buffer.from(batch.rowBytes(index)).toString());
    }
  }
  expect(records).toEqual(['\r\n', 'last']);
  expect(await csv.count(splitBytes(input), options)).toBe(2);
  expect(await csv.count(splitBytes(Buffer.from('\n\r\n')), { skipEmptyLines: true })).toBe(0);
});

test('validates the option and retains it after a manual parser reset', () => {
  // @ts-expect-error Invalid JavaScript callers must get a runtime error.
  expect(() => new NativeCsvParser({ skipEmptyLines: 'true' })).toThrow('skipEmptyLines must be a boolean');
  using parser = new NativeCsvParser({ skipEmptyLines: true, strict: true, expectedHeaders: ['id'] });
  expect(parser.write(Buffer.from('\nid\n\n'), true)).toEqual([['id']]);
  parser.reset();
  expect(parser.writeCount(Buffer.from('\n\nid\n\n'), true)).toBe(1);
});
