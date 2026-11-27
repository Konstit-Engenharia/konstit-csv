import {
  describe,
  expect,
  test,
} from 'bun:test';
import {
  csv,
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
