import {
  expect,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  countCsvFile,
  csv,
  type CsvRow,
  parseCsvBuffer,
  parseCsvFile,
  parseCsvFileProjected,
} from '../src/index.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from './fixtures.ts';

const inputs = [
  {
    encoding: 'windows-1252',
    names: ['€', '“quoted”'],
  },
  {
    encoding: 'utf-16le',
    // The BOM, surrogate pair, and quoted newline cross one-byte reads.
    // The low byte of 主 is 0x3b, which would resemble a semicolon in a raw-byte probe.
    names: ['東京;😀\n', '漢主'],
  },
  {
    encoding: 'shift_jis',
    names: ['あ', '日本'],
  },
  {
    encoding: 'cp949',
    // 0x81 0x41 uses the extended Korean code page.
    names: ['갂', '가'],
  },
] as const;

async function collectRows(batches: AsyncIterable<CsvRow[]>): Promise<CsvRow[]> {
  return (await Array.fromAsync(batches)).flat();
}

for (const { encoding, names } of inputs) {
  const fixture = `encoding/${encoding}.csv`;
  const rows = [['id', 'name'], ['1', names[0]], ['2', names[1]]];

  test(`${encoding} buffer APIs honor the byte range of a view`, async () => {
    const bytes = readCsvFixture(fixture);
    const padded = Buffer.concat([Buffer.from('bad prefix'), bytes, Buffer.from('bad suffix')]);
    const view = new DataView(padded.buffer, padded.byteOffset + 'bad prefix'.length, bytes.length);
    const options = { delimiter: ';', encoding };
    expect(await csv.parse(view, options)).toEqual(rows);
    expect(parseCsvBuffer(view, options)).toEqual(rows);
  });

  test(`${encoding} file APIs parse one-byte reads and filter decoded fields`, async () => {
    const path = csvFixturePath(fixture);
    const options = { chunkSize: 1, delimiter: 'auto', encoding } as const;
    expect(await collectRows(csv.rows(path, options))).toEqual(rows);
    expect(await collectRows(parseCsvFile(path, options))).toEqual(rows);
    expect(await collectRows(parseCsvFileProjected(path, { ...options, columns: [1] }))).toEqual([
      ['name'],
      [names[0]],
      [names[1]],
    ]);
    expect(await csv.count(path, { ...options, where: csv.column(1).equals(names[0]) })).toBe(1);
    expect(await countCsvFile(path, options)).toBe(3);

    const gzip = csvFixturePath(`${fixture}.gz`);
    expect(await collectRows(csv.rows(gzip, { ...options, compression: 'gzip' }))).toEqual(rows);
  });
}

test('CP949 alias accepts mixed-case labels', () => {
  const bytes = Uint8Array.of(0x81, 0x41);
  for (const encoding of ['CP949', 'Cp949', 'cP949'] as const) {
    expect(parseCsvBuffer(bytes, { encoding })).toEqual([['갂']]);
  }
});

test('flushes an incomplete UTF-16LE code unit at end of input', async () => {
  const fixture = 'encoding/truncated-utf-16le.csv';
  const options = { encoding: 'utf-16le', chunkSize: 1 } as const;
  expect(await csv.parse(readCsvFixture(fixture), options)).toEqual([['a', '�']]);
  expect(await collectRows(csv.rows(csvFixturePath(fixture), options))).toEqual([['a', '�']]);
});

test('transcoded inputs require an ASCII delimiter and cannot be sharded', async () => {
  const options = { encoding: 'utf-16le', delimiter: 'é' } as const;
  const fixture = 'encoding/non-ascii-delimiter-utf-16le.csv';
  const path = csvFixturePath(fixture);
  const bytes = readCsvFixture(fixture);
  expect(() => parseCsvBuffer(bytes, options)).toThrow('ASCII delimiter');
  await rejects(csv.parse(bytes, options), /ASCII delimiter/);
  await rejects(collectRows(csv.rows(path, options)), /ASCII delimiter/);
  // @ts-expect-error Source byte offsets require a native encoding.
  expect(() => csv.findCsvSafeSplitOffsets(path, 2, options)).toThrow(/encoding/);
  // @ts-expect-error Shards refer to the original file bytes.
  expect(() => csv.findCsvSafeShards(path, 2, options)).toThrow(/encoding/);
});

test('the three native Latin-1 labels preserve the byte 0x80', () => {
  const bytes = Uint8Array.of(0x80);
  for (const encoding of ['latin1', 'iso88591', 'iso-8859-1'] as const) {
    expect(parseCsvBuffer(bytes, { encoding })).toEqual([[String.fromCharCode(0x80)]]);
  }
  expect(parseCsvBuffer(bytes, { encoding: 'windows-1252' })).toEqual([['€']]);
});
