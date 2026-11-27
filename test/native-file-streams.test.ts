import {
  describe,
  expect,
  test,
} from 'bun:test';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  csv,
  NativeCsvParser,
  parseCsvBuffer,
} from '../src/index.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from './fixtures.ts';

describe('NativeCsvParser file streams', () => {
  test('returns record boundaries and inclusive shard ranges', () => {
    const path = csvFixturePath('native/safe-split-multiline.csv');
    const offsets = csv.findCsvSafeSplitOffsets(path, 3, { delimiter: ';' });
    const shards = csv.findCsvSafeShards(path, 3, { delimiter: ';' });

    expect(offsets).toEqual([0, 30, 52, 71]);
    expect(shards).toEqual([{ start: 0, end: 29 }, { start: 30, end: 51 }, { start: 52, end: 70 }]);
  });

  test('keeps CRLF and quoted newlines intact at exact split offsets', () => {
    const crlfPath = csvFixturePath('native/safe-split-crlf.csv');
    const escapedPath = csvFixturePath('native/safe-split-escaped-quote.csv');
    expect(csv.findCsvSafeSplitOffsets(crlfPath, 2, { delimiter: ';' })).toEqual([0, 15, 20]);
    expect(csv.findCsvSafeSplitOffsets(crlfPath, 4, { delimiter: ';' })).toEqual([0, 5, 15, 20]);
    expect(csv.findCsvSafeSplitOffsets(escapedPath, 2, { delimiter: ';' })).toEqual([0, 12, 18]);
  });

  test.each(['utf8', 'latin1'] as const)('parsing, counting, and sharding agree on %s record boundaries', async (encoding) => {
    const records = [
      { bytes: 'alpha;"one\r\ntwo"\r\n', fields: ['alpha', 'one\r\ntwo'] },
      { bytes: '"a""b";"café"\r', fields: ['a"b', 'café'] },
      { bytes: '"after";"cr"\n', fields: ['after', 'cr'] },
      { bytes: '\r\n', fields: [''] },
      { bytes: 'bare"quote;"prefix"suffix\n', fields: ['bare"quote', 'prefixsuffix'] },
      { bytes: ';"end"', fields: ['', 'end'] },
    ];
    const chunks = records.map(({ bytes }) => Buffer.from(bytes, encoding));
    const input = Buffer.concat(chunks);
    const expected = records.map(({ fields }) => fields);
    const options = { delimiter: ';', encoding } as const;
    for (let split = 0; split <= input.length; ++split) {
      const first = input.subarray(0, split);
      const second = input.subarray(split);
      using parser = new NativeCsvParser(options);
      using counter = new NativeCsvParser(options);
      expect([...parser.write(first), ...parser.write(second), ...parser.end()]).toEqual(expected);
      expect(counter.writeCount(first) + counter.writeCount(second) + counter.endCount()).toBe(expected.length);
    }

    const directory = await mkdtemp(join(tmpdir(), 'csv-record-boundaries-'));
    try {
      const path = join(directory, 'records.csv');
      await Bun.write(path, input);
      const boundaries = [0];
      let offset = 0;
      for (const chunk of chunks) {
        offset += chunk.length;
        boundaries.push(offset);
      }
      const offsets = csv.findCsvSafeSplitOffsets(path, Number.MAX_SAFE_INTEGER, options);
      expect(offsets).toEqual(boundaries);
      const shards = csv.findCsvSafeShards(path, 3, options);
      expect(shards.flatMap(({ start, end }) => parseCsvBuffer(input.subarray(start, end + 1), options))).toEqual(expected);
      expect(await csv.count(path, options)).toBe(expected.length);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('keeps a CRLF together across the native shard scanner read boundary', async () => {
    const readSize = 8 * 1024 * 1024;
    const field = 'a'.repeat(readSize - 1);
    const input = Buffer.from(`${field}\r\nnext\rlast\n`);
    const options = { delimiter: ';' } as const;
    const directory = await mkdtemp(join(tmpdir(), 'csv-record-boundaries-'));
    try {
      const path = join(directory, 'records.csv');
      await Bun.write(path, input);
      expect(csv.findCsvSafeSplitOffsets(path, Number.MAX_SAFE_INTEGER, options)).toEqual([
        0,
        readSize + 1,
        readSize + 6,
        input.length,
      ]);

      const first = input.subarray(0, readSize);
      const second = input.subarray(readSize);
      using parser = new NativeCsvParser(options);
      using counter = new NativeCsvParser(options);
      expect(parser.write(first)).toEqual([[field]]);
      expect(parser.write(second, true)).toEqual([['next'], ['last']]);
      expect(counter.writeCount(first)).toBe(1);
      expect(counter.writeCount(second, true)).toBe(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('shards BOM-prefixed UTF-8 without splitting the first record', async () => {
    const fixture = 'native/safe-split-utf8-bom.csv';
    const path = csvFixturePath(fixture);
    const input = readCsvFixture(fixture);
    expect(csv.findCsvSafeSplitOffsets(path, 4)).toEqual([0, 20, 27]);
    const shards = csv.findCsvSafeShards(path, Number.MAX_SAFE_INTEGER);
    expect(shards).toEqual([{ start: 0, end: 19 }, { start: 20, end: 26 }]);
    const pieces = shards.map(({ start, end }) => input.subarray(start, end + 1));
    const expected = [['first\nsecond', 'x'], ['next', 'y']];
    expect((await Promise.all(pieces.map((piece) => csv.parse(piece)))).flat()).toEqual(expected);
    expect(pieces.flatMap((piece) => parseCsvBuffer(new DataView(piece.buffer, piece.byteOffset, piece.byteLength)))).toEqual(expected);
    expect((await Array.fromAsync(csv.rows(path, { encoding: 'utf8', chunkSize: 1 }))).flat()).toEqual(expected);
    expect(csv.findCsvSafeSplitOffsets(path, 4, { delimiter: ',', encoding: 'latin1' })).toEqual([0, 10, 20, 27]);
    expect(() => csv.findCsvSafeSplitOffsets(path, Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(() => csv.findCsvSafeShards(`${path}\0suffix`, 4)).toThrow('null byte');
  });
});
