import {
  afterAll,
  beforeAll,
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
  countCsvFile,
  csv,
  NativeCsvParser,
  parseCsvBuffer,
  parseCsvFile,
  parseCsvFileProjected,
} from '../src/index.ts';
import { csvFixturePath } from './fixtures.ts';

const tabSource = Buffer.from('id\tname\tstate\n1\t"Ana, Maria"\tbr\n2\t"Bia\nSilva"\tus\n');
const tabRows = [
  ['id', 'name', 'state'],
  ['1', 'Ana, Maria', 'br'],
  ['2', 'Bia\nSilva', 'us'],
];
const semicolonSource = Buffer.from('id;name;state\n1;"Ana, Maria";br\n2;Bia;us\n');
const detectedDelimiters = [',', '\t', ';', '|', ':', '^', '~', '@'] as const;

let temporaryDirectory: string;
let tabPath: string;
let semicolonPath: string;

beforeAll(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'csv-parser-delimiter-auto-'));
  tabPath = join(temporaryDirectory, 'input.tsv');
  semicolonPath = join(temporaryDirectory, 'input.txt');
  await Promise.all([
    Bun.write(tabPath, tabSource),
    Bun.write(semicolonPath, semicolonSource),
    Bun.write(join(temporaryDirectory, 'input.tsv.gz'), Bun.gzipSync(tabSource)),
    Bun.write(join(temporaryDirectory, 'tie.csv'), 'left,right;value\n1,2;3\n'),
    Bun.write(join(temporaryDirectory, 'tie.txt'), 'left,right;value\n1,2;3\n'),
    Bun.write(
      join(temporaryDirectory, 'large.tsv'),
      `id\tvalue\n${Array.from({ length: 10_000 }, (_, index) => `${String(index)}\tvalue-${String(index)}\n`).join('')}`,
    ),
    ...detectedDelimiters.map((delimiter, index) =>
      Bun.write(join(temporaryDirectory, `delimiter-${String(index)}.txt`), `left${delimiter}right\n1${delimiter}"user@example.org"\n`)
    ),
  ]);
});

afterAll(async () => {
  await rm(temporaryDirectory, { force: true, recursive: true });
});

describe('automatic delimiter detection', () => {
  test('detects every supported delimiter candidate', async () => {
    for (let index = 0; index < detectedDelimiters.length; ++index) {
      const rows: string[][] = [];
      for await (
        const batch of csv.rows(join(temporaryDirectory, `delimiter-${String(index)}.txt`), { delimiter: 'auto' })
      ) {
        rows.push(...batch);
      }
      expect(rows).toEqual([
        ['left', 'right'],
        ['1', 'user@example.org'],
      ]);
    }
  });

  test('prefers a stable semicolon delimiter over at signs in email addresses', async () => {
    const path = join(temporaryDirectory, 'contacts.csv');
    await Bun.write(path, '1;ana@example.com bia@example.com\n2;dani@example.com eli@example.com\n');

    const rows: string[][] = [];
    for await (const batch of csv.rows(path, { delimiter: 'auto' })) {
      rows.push(...batch);
    }

    expect(rows).toEqual([
      ['1', 'ana@example.com bia@example.com'],
      ['2', 'dani@example.com eli@example.com'],
    ]);
  });

  test('detects a quoted TSV and replays all probe bytes', async () => {
    const rows: string[][] = [];
    for await (const batch of csv.rows(tabPath, { chunkSize: 3, delimiter: 'auto' })) {
      rows.push(...batch);
    }

    expect(rows).toEqual(tabRows);
    expect(await csv.count(tabPath, { delimiter: 'auto', where: csv.column(2).equals('br') })).toBe(1);
    expect(await csv.count(join(temporaryDirectory, 'large.tsv'), { chunkSize: 1024, delimiter: 'auto' })).toBe(10_001);
  });

  test('rows detects the delimiter by default for indexed and named output', async () => {
    expect((await Array.fromAsync(csv.rows(tabPath))).flat()).toEqual(tabRows);
    expect((await Array.fromAsync(csv.rows(tabPath, { headers: true, columns: ['name'] }))).flat())
      .toEqual([['Ana, Maria'], ['Bia\nSilva']]);
  });

  test('probes decompressed data after removing the compression extension', async () => {
    expect(
      await csv.count(join(temporaryDirectory, 'input.tsv.gz'), {
        compression: 'auto',
        delimiter: 'auto',
      }),
    ).toBe(3);
  });

  test('replays ordered rows across the probe and reused read-ahead buffers', async () => {
    const path = join(temporaryDirectory, 'large.tsv');
    let index = 0;
    for await (const batch of csv.rows(path, { chunkSize: 997, delimiter: 'auto', reuseArrays: true })) {
      for (const row of batch) {
        expect(row).toEqual(index === 0 ? ['id', 'value'] : [String(index - 1), `value-${index - 1}`]);
        ++index;
      }
    }
    expect(index).toBe(10_001);
  });

  test('detects the delimiter by default in batches, counts, and direct file helpers', async () => {
    const batchRows: string[][] = [];
    for await (using batch of csv.batches(semicolonPath)) {
      batchRows.push(...batch.rows());
    }

    const projected: string[] = [];
    for await (using batch of csv.batches(semicolonPath, { columns: [0, 2] })) {
      for (let rowIndex = 0; rowIndex < batch.rowCount; ++rowIndex) {
        projected.push(`${batch.fieldBuffer(rowIndex, 0)?.toString()}|${batch.fieldBuffer(rowIndex, 1)?.toString()}`);
      }
    }

    const directRows: string[][] = [];
    for await (const batch of parseCsvFile(semicolonPath)) {
      directRows.push(...batch);
    }
    const directProjected: string[][] = [];
    for await (
      const batch of parseCsvFileProjected(semicolonPath, {
        columns: [0, 2],
      })
    ) {
      directProjected.push(...batch);
    }

    expect(batchRows).toEqual([
      ['id', 'name', 'state'],
      ['1', 'Ana, Maria', 'br'],
      ['2', 'Bia', 'us'],
    ]);
    expect(projected).toEqual(['id|state', '1|br', '2|us']);
    expect(directRows).toEqual(batchRows);
    expect(directProjected).toEqual([
      ['id', 'state'],
      ['1', 'br'],
      ['2', 'us'],
    ]);
    expect(await countCsvFile(tabPath)).toBe(3);
    expect(await csv.count(semicolonPath, { where: csv.column(2).equals('br') })).toBe(1);
    expect(await csv.count(semicolonPath, { delimiter: 'auto', where: csv.column(2).isOneOf(['br', 'us']) })).toBe(2);
    expect(await csv.count(semicolonPath, { delimiter: 'auto', where: csv.column(1).startsWith('A') })).toBe(1);
  });

  test('uses a confirmed extension hint to resolve a probe tie', async () => {
    const rows: string[][] = [];
    for await (const batch of csv.rows(join(temporaryDirectory, 'tie.csv'), { delimiter: 'auto' })) {
      rows.push(...batch);
    }
    expect(rows).toEqual([
      ['left', 'right;value'],
      ['1', '2;3'],
    ]);
  });

  test('rejects a stable filename hint that conflicts with quoted fields', async () => {
    const path = csvFixturePath('detection/conflicting-hint.csv');
    for (const encoding of ['auto', 'utf8'] as const) {
      const error = await rejectedError(csv.rows(path, { encoding, delimiter: 'auto' }).next());
      expect(error.message).toContain('ambiguous between ",", ":"');
    }
    expect((await Array.fromAsync(csv.rows(path, { delimiter: ',' }))).flat()).toEqual([['a:"x', 'b'], ['y":z', 'c']]);
    expect((await Array.fromAsync(csv.rows(path, { delimiter: ':' }))).flat()).toEqual([['a', 'x,b\ny', 'z,c']]);
  });

  test('rejects ambiguous probes', async () => {
    expect((await rejectedError(csv.count(join(temporaryDirectory, 'tie.txt'), { delimiter: 'auto' }))).message)
      .toContain('delimiter auto-detection is ambiguous');
  });

  test('uses comma for empty and separator-free payloads covered by the sample', async () => {
    const path = join(temporaryDirectory, 'single-column.txt');
    await Bun.write(path, 'alpha\n"beta, gamma"\n"delta\nepsilon"');
    for (const encoding of ['auto', 'utf8'] as const) {
      expect(await csv.count(csvFixturePath('empty.csv'), { delimiter: 'auto', encoding })).toBe(0);
      expect((await Array.fromAsync(csv.rows(path, { delimiter: 'auto', encoding }))).flat()).toEqual([
        ['alpha'],
        ['beta, gamma'],
        ['delta\nepsilon'],
      ]);
    }
  });

  test('does not fall back to comma when delimiter evidence follows the ranking limit', async () => {
    const path = join(temporaryDirectory, 'late-separator.txt');
    await Bun.write(path, `${'one\n'.repeat(128)}left;right\n`);
    expect((await rejectedError(csv.count(path, { delimiter: 'auto' }))).message).toContain('specify delimiter explicitly');
  });

  test('detects the delimiter in buffer views without including bytes outside the view', async () => {
    const bytes = Buffer.concat([Buffer.from('unused'), tabSource, Buffer.from('unused')]);
    const view = new DataView(bytes.buffer, bytes.byteOffset + 6, tabSource.length);

    expect(await csv.parse(view)).toEqual(tabRows);
    expect(parseCsvBuffer(view, { delimiter: 'auto' })).toEqual(tabRows);
    expect(parseCsvBuffer(view)).toEqual(tabRows);
    expect(await csv.parse(tabSource, { delimiter: '\t' })).toEqual(tabRows);
    expect((await rejectedError(csv.parse(Buffer.from('a,b;c\n1,2;3\n')))).message)
      .toContain('delimiter auto-detection is ambiguous');
    expect(parseCsvBuffer(Buffer.from('a,b;c\n1,2;3\n'), { delimiter: ';' })).toEqual([['a,b', 'c'], ['1,2', '3']]);
  });

  test('detects delimiters for filtered raw record batches', async () => {
    const rows: string[] = [];
    for await (
      using batch of csv.batches(semicolonPath, {
        output: 'raw-records',
        quote: false,
        recordDelimiter: '\n',
        where: csv.column(2).equals('us'),
      })
    ) {
      for (let i = 0; i < batch.rowCount; ++i) {
        rows.push(Buffer.from(batch.rowBytes(i)).toString());
      }
    }
    expect(rows).toEqual(['2;Bia;us\n']);
  });

  test('buffers borrowed chunks and redetects the delimiter after a manual parser reset', () => {
    using parser = new NativeCsvParser({ columns: [1] });
    expect(parser.write(Buffer.from('discard;me\n'))).toEqual([]);
    parser.reset();

    const first = Buffer.from(tabSource.subarray(0, 18));
    using pending = parser.writeBatch(first);
    expect(pending.rowCount).toBe(0);
    first.fill(0);
    expect(() => parser.writeCount(Buffer.from('ignored'))).toThrow('materialized record is pending');
    expect(parser.write(tabSource.subarray(18), true)).toEqual([['name'], ['Ana, Maria'], ['Bia\nSilva']]);
    expect(pending.rowCount).toBe(0);

    parser.reset();
    expect(parser.writeCount(semicolonSource.subarray(0, 20))).toBe(0);
    expect(parser.writeCount(semicolonSource.subarray(20), true)).toBe(3);
  });

  test('emits rows before EOF when the manual parser receives more than 64 KiB', () => {
    using parser = new NativeCsvParser({ delimiter: 'auto', equalsFilter: { column: 1, value: 'bbbb' } });
    const block = Buffer.from('aaa;bbbb\n'.repeat(8000));
    expect(parser.writeCount(block.subarray(0, 64 * 1024))).toBe(0);
    expect(parser.writeCount(block.subarray(64 * 1024))).toBe(8000);
    expect(parser.writeCount(Buffer.from('aaa;bbbb\naaa;other\n'))).toBe(1);
    expect(parser.endCount()).toBe(0);
  });

  test('detects delimiters before computing record-safe byte offsets', async () => {
    const offsets = csv.findCsvSafeSplitOffsets(tabPath, 4);
    expect(offsets).toEqual(csv.findCsvSafeSplitOffsets(tabPath, 4, { delimiter: '\t' }));
    expect(offsets.length).toBeGreaterThan(2);

    const rows: string[][] = [];
    for (const { start, end } of csv.findCsvSafeShards(tabPath, 4, { delimiter: 'auto' })) {
      rows.push(...await csv.parse(tabSource.subarray(start, end + 1), { delimiter: '\t' }));
    }
    expect(rows).toEqual(tabRows);

    const large = join(temporaryDirectory, 'large.tsv');
    expect(csv.findCsvSafeSplitOffsets(large, 4)).toEqual(csv.findCsvSafeSplitOffsets(large, 4, { delimiter: '\t' }));
    expect(() => csv.findCsvSafeSplitOffsets(temporaryDirectory, 2)).toThrow('native CSV split offset scan failed');
  });
});

async function rejectedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error('expected promise to reject');
}
