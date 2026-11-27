import {
  afterAll,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import {
  mkdtemp,
  open,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCsvFileChunks } from '../src/file-stream.ts';
import { readGzipFileChunks } from '../src/gzip-reader.ts';
import {
  countCsvFile,
  csv,
  type CsvShardingOptions,
  parseCsvFile,
  parseCsvFileProjected,
} from '../src/index.ts';
import {
  native,
  requirePtr,
} from '../src/native.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from './fixtures.ts';
import { createZip } from './zip-fixture.ts';

const source = readCsvFixture('compression/input.csv');
const deflatedZipPath = csvFixturePath('compression/deflated-with-data-descriptor.zip');
const storedZipPath = csvFixturePath('compression/stored.zip');
const singleFileZipPath = csvFixturePath('compression/single-file.zip');
const emptyZipPath = csvFixturePath('compression/empty.zip');
const expectedRows = [
  ['id', 'name', 'state'],
  ['1', 'Ana\nMaria', 'SP'],
  ['2', 'Bia', 'RJ'],
  ['3', 'Caio', 'SP'],
];
const formats = ['gzip', 'deflate', 'deflate-raw', 'brotli', 'zstd'] as const satisfies readonly Bun.CompressionFormat[];
const metadataEntries = [
  '__MACOSX/._input.tsv',
  'nested/__MACOSX/metadata',
  '.AppleDouble/input.tsv',
  'nested/.AppleDouble/input.tsv',
  '._input.tsv',
  'nested/._input.tsv',
  '.DS_Store',
  'nested/.DS_STORE',
  'Thumbs.db',
  'nested/THUMBS.DB',
  'ehthumbs.db',
  'nested/EHTHUMBS_VISTA.DB',
  'desktop.ini',
  'nested/DESKTOP.INI',
].map((name) => ({ data: Buffer.from('metadata\n'), method: 0 as const, name }));

let temporaryDirectory: string;

beforeAll(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'csv-parser-compression-'));
  const gzip = Bun.file(compressedPath('gzip'));
  await Bun.write(join(temporaryDirectory, 'corrupt.csv.gz'), new Uint8Array(await gzip.arrayBuffer()).subarray(0, 8));
  await Bun.write(join(temporaryDirectory, 'signature-only'), gzip);
  await Bun.write(join(temporaryDirectory, 'mismatch.br'), gzip);
  await Bun.write(join(temporaryDirectory, 'ambiguous.deflate'), Bun.file(compressedPath('deflate-raw')));
  await Bun.write(join(temporaryDirectory, 'plain.csv.gz'), source);
  await Bun.write(join(temporaryDirectory, 'metadata-only.zip'), createZip(metadataEntries));
  await Bun.write(
    join(temporaryDirectory, 'with-metadata.zip'),
    createZip([
      ...metadataEntries,
      { data: source, method: 8, name: 'nested/input.tsv' },
      { data: Buffer.from('metadata\n'), method: 0, name: 'nested/.ds_store' },
    ]),
  );
  await Bun.write(
    join(temporaryDirectory, 'corrupt.zip'),
    createZip([{ crc32: (Bun.hash.crc32(source) ^ 1) >>> 0, data: source, method: 8, name: 'input.tsv' }]),
  );
  await Bun.write(
    join(temporaryDirectory, 'duplicate.zip'),
    createZip([
      { data: source, method: 8, name: 'input.tsv' },
      { data: source, method: 8, name: 'input.tsv' },
    ]),
  );
  await Bun.write(
    join(temporaryDirectory, 'encrypted.zip'),
    createZip([{ data: source, flags: 1, method: 8, name: 'input.tsv' }]),
  );
  await Bun.write(
    join(temporaryDirectory, 'unsupported.zip'),
    createZip([{ data: source, method: 99, name: 'input.tsv' }]),
  );
  await Bun.write(
    join(temporaryDirectory, 'high-ratio.zip'),
    createZip([{ data: Buffer.from('a;b\n'.repeat(4_096)), method: 8, name: 'input.tsv' }]),
  );
});

afterAll(async () => {
  await rm(temporaryDirectory, { force: true, recursive: true });
});

describe('compressed CSV file streams', () => {
  test('streams every Bun compression format through rows and count', async () => {
    for (const compression of formats) {
      const rows: string[][] = [];
      for await (
        const batch of csv.rows(compressedPath(compression), {
          chunkSize: 11,
          compression,
          delimiter: ';',
        })
      ) {
        rows.push(...batch);
      }

      expect(rows).toEqual(expectedRows);
      expect(await csv.count(compressedPath(compression), { chunkSize: 13, compression, delimiter: ';' })).toBe(4);
    }
  });

  test('auto-detects every supported compression format', async () => {
    for (const format of formats) {
      const rows: string[][] = [];
      for await (
        const batch of csv.rows(compressedPath(format), {
          chunkSize: 11,
          compression: 'auto',
          delimiter: ';',
        })
      ) {
        rows.push(...batch);
      }
      expect(rows).toEqual(expectedRows);
    }
  });

  test('auto-detects strong signatures without a file extension', async () => {
    expect(
      await csv.count(join(temporaryDirectory, 'signature-only'), {
        compression: 'auto',
        delimiter: ';',
      }),
    ).toBe(4);
  });

  test('rejects extension mismatches and ambiguous input', async () => {
    const mismatch = await rejectedError(
      csv.count(join(temporaryDirectory, 'mismatch.br'), { compression: 'auto', delimiter: ';' }),
    );
    expect(mismatch.message).toContain('extension .br indicates brotli, but the file signature indicates gzip');

    const ambiguous = await rejectedError(
      csv.count(join(temporaryDirectory, 'ambiguous.deflate'), { compression: 'auto', delimiter: ';' }),
    );
    expect(ambiguous.message).toContain('auto-detection is ambiguous for .deflate input');

    const invalidGzip = await rejectedError(
      csv.count(join(temporaryDirectory, 'plain.csv.gz'), { compression: 'auto', delimiter: ';' }),
    );
    expect(invalidGzip.message).toContain('extension .gz does not match the file signature');

    const unknownPath = join(temporaryDirectory, 'plain.bin');
    await Bun.write(unknownPath, source);
    const unknown = await rejectedError(csv.count(unknownPath, { delimiter: ';' }));
    expect(unknown.message).toContain('no supported signature or extension');
    expect(await csv.count(unknownPath, { compression: 'none', delimiter: ';' })).toBe(4);
  });

  test('auto reads uncompressed delimited text and plain text MIME types', async () => {
    for (const suffix of ['csv', 'tsv', 'txt', 'text', 'psv', 'tab', 'ssv', 'CSV']) {
      const path = join(temporaryDirectory, `plain.${suffix}`);
      await Bun.write(path, source);
      expect((await Array.fromAsync(csv.rows(path, { compression: 'auto', delimiter: ';', chunkSize: 2 }))).flat())
        .toEqual(expectedRows);
      expect(await countCsvFile(path, { delimiter: ';' })).toBe(4);
    }
  });

  test('compressed signatures take precedence over text MIME types with tiny reads', async () => {
    const path = join(temporaryDirectory, 'signature.csv');
    for (const format of ['gzip', 'zstd', 'deflate'] as const) {
      await Bun.write(path, Bun.file(compressedPath(format)));
      expect((await Array.fromAsync(csv.rows(path, { delimiter: ';', chunkSize: 1 }))).flat()).toEqual(expectedRows);
    }
    await Bun.write(path, Bun.file(join(temporaryDirectory, 'corrupt.csv.gz')));
    expect((await rejectedError(csv.count(path))).message).not.toBe('');
    await Bun.write(path, createZip([{ data: source, name: 'input.csv', method: 0 }]));
    expect(await csv.count(path, { chunkSize: 1, delimiter: ';' })).toBe(4);
  });

  test('auto-detects ZIP files and selects the only data entry', async () => {
    for (const path of [storedZipPath, singleFileZipPath, join(temporaryDirectory, 'with-metadata.zip')]) {
      expect(await csv.count(path, { chunkSize: 1, delimiter: 'auto' })).toBe(4);
      expect(await countCsvFile(path, { chunkSize: 1, compression: 'auto', delimiter: ';' })).toBe(4);
      const rows = await Array.fromAsync(csv.rows(path, { chunkSize: 1, delimiter: ';', encoding: 'latin1' }));
      expect(rows.flat()).toEqual(expectedRows);
    }
    const path = join(temporaryDirectory, 'zip-without-extension');
    await Bun.write(path, Bun.file(join(temporaryDirectory, 'with-metadata.zip')));
    expect(await csv.count(path, { delimiter: ';' })).toBe(4);
  });

  test('auto-detected ZIP input requires exactly one data entry', async () => {
    for (const path of [deflatedZipPath, emptyZipPath, join(temporaryDirectory, 'metadata-only.zip')]) {
      const error = await rejectedError(csv.count(path));
      expect(error.message).toContain('entry \'*\' requires exactly one file');
    }
  });

  test('reads printable zlib-header collisions as plain CSV without hiding invalid compressed files', async () => {
    const path = join(temporaryDirectory, 'header.csv');
    for (const first of ['H,name', 'x^,name', '80,name']) {
      for (const value of ['Ana', 'A\vna']) {
        await Bun.write(path, `${first}\n1,${value}\n`);
        expect((await Array.fromAsync(csv.rows(path, { chunkSize: 1 }))).flat()).toEqual([first.split(','), ['1', value]]);
      }
    }
    const invalid = join(temporaryDirectory, 'header.zlib');
    await Bun.write(invalid, 'H,name\n1,Ana\n');
    expect((await rejectedError(csv.count(invalid))).message).not.toBe('');
  });

  test('streams full and projected native batches from compressed input', async () => {
    const path = compressedPath('gzip');
    const batchRows: string[][] = [];
    for await (using batch of csv.batches(path, { chunkSize: 9, compression: 'gzip', delimiter: ';' })) {
      batchRows.push(...batch.rows());
    }

    const columnarRows: string[] = [];
    for await (using batch of csv.batches(path, { chunkSize: 7, columns: [0, 2], compression: 'gzip', delimiter: ';' })) {
      for (let rowIndex = 0; rowIndex < batch.rowCount; ++rowIndex) {
        columnarRows.push(
          `${batch.fieldBuffer(rowIndex, 0)?.toString()}|${batch.fieldBuffer(rowIndex, 1)?.toString()}`,
        );
      }
    }

    expect(batchRows).toEqual(expectedRows);
    expect(columnarRows).toEqual(['id|state', '1|SP', '2|RJ', '3|SP']);
  });

  test('supports compressed input through the direct file helpers', async () => {
    const path = compressedPath('gzip');
    const rows: string[][] = [];
    for await (const batch of parseCsvFile(path, { chunkSize: 9, compression: 'gzip', delimiter: ';' })) {
      rows.push(...batch);
    }

    const projectedRows: string[][] = [];
    for await (
      const batch of parseCsvFileProjected(path, {
        chunkSize: 7,
        compression: 'gzip',
        delimiter: ';',
        columns: [0, 2],
      })
    ) {
      projectedRows.push(...batch);
    }

    expect(rows).toEqual(expectedRows);
    expect(projectedRows).toEqual([
      ['id', 'state'],
      ['1', 'SP'],
      ['2', 'RJ'],
      ['3', 'SP'],
    ]);
    expect(await countCsvFile(path, { compression: 'gzip', delimiter: ';' })).toBe(4);
    expect(await csv.count(path, { compression: 'gzip', delimiter: ';', where: csv.column(2).equals('SP') })).toBe(2);
    expect(await csv.count(path, { compression: 'gzip', delimiter: ';', where: csv.column(2).isOneOf(['SP', 'RJ']) })).toBe(3);
    expect(await csv.count(path, { compression: 'gzip', delimiter: ';', where: csv.column(1).startsWith('B') })).toBe(1);
  });

  test('propagates decompression errors', async () => {
    const error = await rejectedError(
      csv.count(join(temporaryDirectory, 'corrupt.csv.gz'), { compression: 'gzip', delimiter: ';' }),
    );
    expect(error.message.length).toBeGreaterThan(0);
  });

  test('uses native read-ahead for explicit and detected gzip and replays the encoding probe in order', async () => {
    const first = Buffer.from(`start;Ána\n${'1;Bia\n'.repeat(24_000)}`, 'latin1');
    const second = Buffer.from('end;Caio', 'latin1');
    const gzip = Buffer.concat([Bun.gzipSync(first), Bun.gzipSync(''), Bun.gzipSync(second)]);
    const path = join(temporaryDirectory, 'concatenated-gzip');
    await Bun.write(path, gzip);
    using create = spyOn(native.symbols, 'csv_gzip_reader_create');
    using prefetch = spyOn(native.symbols, 'csv_gzip_reader_enable_read_ahead');
    for (const compression of ['gzip', 'auto'] as const) {
      const rows = (await Array.fromAsync(csv.rows(path, { compression, chunkSize: 8191, delimiter: 'auto' }))).flat();
      expect(rows).toHaveLength(24_002);
      expect(rows[0]).toEqual(['start', 'Ána']);
      expect(rows.slice(1, -1).every(([id, name,]) => id === '1' && name === 'Bia')).toBe(true);
      expect(rows.at(-1)).toEqual(['end', 'Caio']);
      const chunks = await Array.fromAsync(readCsvFileChunks(path, { compression, chunkSize: 32_768 }));
      expect(Buffer.concat(chunks)).toEqual(Buffer.concat([first, second]));
    }
    expect(create).toHaveBeenCalledTimes(4);
    expect(prefetch).toHaveBeenCalledTimes(4);
  });

  test.each([0, 1])('reads concatenated gzip members across an input refill (next header overlap %i)', async (headerBytes) => {
    const inputBlockSize = 256 * 1024;
    const first = Buffer.alloc(inputBlockSize - 1024, 'a,b\n');
    const last = Buffer.from('c,d\ne,f');
    const member = Buffer.from(Bun.gzipSync(first, { level: 0 }));
    // Pad the optional filename to place the next header at the prescribed input offset.
    member[3] = 0x08;
    const filename = Buffer.alloc(inputBlockSize - headerBytes - member.length, 'a');
    filename[filename.length - 1] = 0;
    const empty = Bun.gzipSync('');
    const path = join(temporaryDirectory, `gzip-member-boundary-${headerBytes}.gz`);
    await Bun.write(
      path,
      Buffer.concat([
        member.subarray(0, 10),
        filename,
        member.subarray(10),
        empty,
        Bun.gzipSync(last),
        empty,
      ]),
    );

    await using file = await open(path, 'r');
    const chunkSize = 8191;
    for (const readAhead of [false, true]) {
      const chunks = Array.from(readGzipFileChunks(file.fd, chunkSize, false, readAhead));
      expect(Buffer.concat(chunks)).toEqual(Buffer.concat([first, last]));
      expect(chunks.slice(0, -1).every((chunk) => chunk.length === chunkSize)).toBe(true);
    }
  });

  test.each(
    [
      ['corrupt CRC', 0],
      ['corrupt CRC', 3],
      ['corrupt size', 0],
      ['corrupt size', 3],
      ['truncated', 0],
      ['truncated', 3],
    ] as const,
  )(
    'delivers the same complete chunks before a %s gzip trailer error (partial output %i bytes)',
    async (trailer, partialSize) => {
      const first = Buffer.from('a,b\n');
      const second = Buffer.from('c,d\ne,f\ng,h\ni,j\n');
      const member = Buffer.from(Bun.gzipSync(Buffer.concat([second, Buffer.from('k,l').subarray(0, partialSize)])));
      let invalid = member;
      if (trailer === 'truncated') {
        invalid = member.subarray(0, -1);
      } else {
        const offset = member.length - (trailer === 'corrupt CRC' ? 8 : 4);
        member.writeUInt8(member.readUInt8(offset) ^ 1, offset);
      }
      const message = trailer === 'truncated' ? 'unexpected end of file' : 'inflate failed';
      const path = join(temporaryDirectory, `gzip-trailer-${trailer}-${partialSize}.gz`);
      await Bun.write(path, Buffer.concat([Bun.gzipSync(first), invalid]));
      await using file = await open(path, 'r');
      const chunkSize = 4;
      const prefix = Buffer.concat([first, second]);
      const options = { delimiter: ',', encoding: 'utf8', compression: 'none' } as const;

      for (const readAhead of [false, true]) {
        const delivered: Uint8Array[] = [];
        expect(() => {
          for (const chunk of readGzipFileChunks(file.fd, chunkSize, false, readAhead)) {
            delivered.push(chunk);
          }
        }).toThrow(message);
        expect(Buffer.concat(delivered)).toEqual(prefix);

        async function* input(): AsyncGenerator<Uint8Array, void> {
          yield* readGzipFileChunks(file.fd, chunkSize, true, readAhead);
        }
        expect(await csv.count(input(), { ...options, limit: 5 })).toBe(5);
        expect((await rejectedError(csv.count(input(), { ...options, limit: 6 }))).message).toBe(message);
      }

      const gzipOptions = { ...options, compression: 'gzip', chunkSize } as const;
      expect(await csv.count(path, { ...gzipOptions, limit: 5 })).toBe(5);
      expect((await rejectedError(csv.count(path, gzipOptions))).message).toBe(message);
    },
  );

  test('reports late gzip errors on full reads and closes an active producer on early return', async () => {
    const path = join(temporaryDirectory, 'gzip-trailer.gz');
    const data = Buffer.from('1,abc\n'.repeat(48_000));
    const gzip = Bun.gzipSync(data);
    const badCrc = Buffer.from(gzip);
    badCrc.writeUInt32LE(~badCrc.readUInt32LE(badCrc.length - 8) >>> 0, badCrc.length - 8);
    const options = { chunkSize: 65_536, encoding: 'utf8' } as const;
    for (
      const [invalid, message,] of [
        [gzip.subarray(0, -1), 'unexpected end of file'],
        [badCrc, 'inflate failed'],
        [Buffer.concat([gzip, Buffer.from('junk')]), 'inflate failed'],
      ] as const
    ) {
      await Bun.write(path, invalid);
      expect(await csv.count(path, { ...options, limit: 2 })).toBe(2);
      expect((await rejectedError(csv.count(path, options))).message).toBe(message);
    }
    await Bun.write(path, gzip);
    using destroy = spyOn(native.symbols, 'csv_gzip_reader_destroy');
    const chunks = readCsvFileChunks(path, { chunkSize: options.chunkSize, compression: 'auto' }, 'parse')[Symbol.asyncIterator]();
    try {
      expect((await chunks.next()).value?.byteLength).toBe(options.chunkSize);
      expect((await chunks.next()).value?.byteLength).toBe(options.chunkSize);
    } finally {
      await chunks.return?.();
    }
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test('streams a selected deflated ZIP entry through serial APIs', async () => {
    const compression = { entry: 'nested/input.tsv', format: 'zip' } as const;
    const rows: string[][] = [];
    for await (
      const batch of csv.rows(deflatedZipPath, {
        chunkSize: 5,
        compression,
        delimiter: 'auto',
      })
    ) {
      rows.push(...batch);
    }

    expect(rows).toEqual(expectedRows);
    expect(
      await csv.count(deflatedZipPath, {
        chunkSize: 7,
        compression,
        delimiter: ';',
      }),
    ).toBe(4);
  });

  test('reads nested ZIP selectors using the resolved member name for delimiter detection', async () => {
    const path = join(temporaryDirectory, 'nested-selectors.zip');
    const data = Buffer.from('id,name\tstate\n1,Ada\tSP\n');
    const expected = [['id,name', 'state'], ['1,Ada', 'SP']];
    const inner = createZip([{ name: 'tables/data.tsv', data, method: 8 }]);
    const other = createZip([{ name: 'unrelated.csv', data, method: 0 }]);
    await Bun.write(
      path,
      createZip([
        { name: 'batch-1.zip', data: inner, method: 8 },
        { name: 'batch-2.zip', data: other, method: 0 },
      ]),
    );

    for (const entry of ['batch-1.zip!/tables/data.tsv', 'batch-1.zip/tables/data.tsv', 'batch-*.zip!/**/data.*', 'batch-1.zip!/*']) {
      const options = { compression: { format: 'zip', entry }, delimiter: 'auto', chunkSize: 2 } as const;
      expect((await Array.fromAsync(csv.rows(path, options))).flat()).toEqual(expected);
      expect(await csv.count(path, { ...options, where: csv.column(0).equals('1,Ada') })).toBe(1);
      const batches: string[][] = [];
      for await (using batch of csv.batches(path, options)) {
        batches.push(...batch.rows());
      }
      expect(batches).toEqual(expected);
    }

    const error = await rejectedError(csv.count(path, {
      compression: { format: 'zip', entry: 'batch-1.zip!/tables/data.tsv', maxDecompressedBytes: inner.byteLength - 1 },
    }));
    expect(error.message).toMatch(/Cannot open nested ZIP "batch-1\.zip".*maximum decompressed byte count/);
  });

  test('reads stored ZIPs at multiple levels using the outer file descriptor', async () => {
    const path = join(temporaryDirectory, 'stored-nested-ranges.zip');
    const inner = createZip([
      { name: 'stored.csv', data: source, method: 0 },
      { name: 'deflated.csv', data: source, method: 8 },
    ]);
    const middle = createZip([{ name: 'inner.zip', data: inner, method: 0, dataDescriptor: true }]);
    await Bun.write(
      path,
      createZip([
        { name: 'before.csv', data: source, method: 0 },
        { name: 'middle.zip', data: middle, method: 0 },
        { name: 'after.csv', data: source, method: 0 },
      ]),
    );

    using create = spyOn(native.symbols, 'csv_zip_reader_create');
    using createNested = spyOn(native.symbols, 'csv_zip_reader_create_nested');
    using openNestedDirectory = spyOn(native.symbols, 'csv_zip_directory_open_nested');
    const read = (entry: string) =>
      Array.fromAsync(csv.rows(path, {
        chunkSize: 1,
        compression: { format: 'zip', entry: `middle.zip!/inner.zip!/${entry}` },
        delimiter: ';',
        encoding: 'utf8',
      }));
    const [stored, deflated,] = await Promise.all([read('stored.*'), read('deflated.*')]);
    expect(stored.flat()).toEqual(expectedRows);
    expect(deflated.flat()).toEqual(expectedRows);
    expect(create.mock.calls.map(([archive,]) => archive)).toEqual([Buffer.from(`${path}\0`), Buffer.from(`${path}\0`)]);
    expect(createNested).toHaveBeenCalledTimes(4);
    expect(openNestedDirectory).toHaveBeenCalledTimes(4);
  });

  test.each(
    [
      [0, 'CRC', 'ZIP entry CRC32 check failed'],
      [0, 'size', 'stored ZIP entry sizes do not match'],
      [8, 'CRC', 'ZIP entry CRC32 check failed'],
      [8, 'size', 'ZIP entry decompressed size does not match the central directory'],
    ] as const,
  )('rejects an outer ZIP entry with method %i and invalid %s before reading inner rows', async (method, invalid, message) => {
    const path = join(temporaryDirectory, `bad-nested-${method}-${invalid}.zip`);
    const inner = createZip([
      { name: 'rows.csv', data: source, method: 0 },
      { name: 'padding.bin', data: Buffer.alloc(96 * 1024), method: 0 },
    ]);
    const metadata = invalid === 'CRC'
      ? { crc32: (Bun.hash.crc32(inner) ^ 1) >>> 0 }
      : { uncompressedSize: inner.byteLength + 1 };
    await Bun.write(path, createZip([{ name: 'inner.zip', data: inner, method, ...metadata }]));

    using openEntry = spyOn(native.symbols, 'csv_zip_reader_create');
    using openDirectory = spyOn(native.symbols, 'csv_zip_directory_open');
    using openNestedEntry = spyOn(native.symbols, 'csv_zip_reader_create_nested');
    using openNestedDirectory = spyOn(native.symbols, 'csv_zip_directory_open_nested');
    using makeTemporary = spyOn(fsPromises, 'mkdtemp');
    const options = {
      compression: { format: 'zip', entry: 'inner.zip!/rows.csv' },
      chunkSize: 1,
      delimiter: ';',
      encoding: 'utf8',
      limit: 1,
    } as const;
    expect((await rejectedError(csv.rows(path, options).next())).message).toBe(
      `Cannot open nested ZIP "inner.zip": native ZIP reader failed: ${message}`,
    );
    expect(openEntry.mock.calls.map(([archive,]) => archive)).toEqual([Buffer.from(`${path}\0`)]);
    expect(openDirectory.mock.calls.map(([archive,]) => archive)).toEqual([Buffer.from(`${path}\0`)]);
    expect(openNestedEntry).not.toHaveBeenCalled();
    expect(openNestedDirectory).not.toHaveBeenCalled();
    expect(makeTemporary).not.toHaveBeenCalled();
  });

  test('directory iteration cannot authorize an unvalidated stored range', async () => {
    const path = join(temporaryDirectory, 'unverified-stored-range.zip');
    const inner = createZip([{ name: 'rows.csv', data: source, method: 0 }]);
    await Bun.write(path, createZip([{ name: 'inner.zip', data: inner, method: 0, crc32: (Bun.hash.crc32(inner) ^ 1) >>> 0 }]));

    const symbols = native.symbols;
    const entry = Buffer.from('inner.zip');
    using handles = new DisposableStack();
    const parent = handles.adopt(
      requirePtr(symbols.csv_zip_reader_create(Buffer.from(`${path}\0`), entry, entry, 1024n * 1024n, 1000)),
      symbols.csv_zip_reader_destroy,
    );
    expect(symbols.csv_zip_directory_next(parent, new Uint32Array(1))).toBeNull();
    const child = handles.adopt(requirePtr(symbols.csv_zip_directory_open_nested(parent)), symbols.csv_zip_reader_destroy);
    expect(symbols.csv_zip_reader_last_error(child)?.toString()).toBe('nested ZIP requires a verified entry');
    expect(symbols.csv_zip_reader_verify_stored_archive(parent)).toBe(false);
    expect(symbols.csv_zip_reader_last_error(parent)?.toString()).toBe('ZIP entry CRC32 check failed');
  });

  test('rejects an incomplete inner ZIP after validating the stored entry', async () => {
    const path = join(temporaryDirectory, 'invalid-stored-inner.zip');
    const inner = createZip([{ name: 'rows.csv', data: source, method: 0 }]);
    const options = { compression: { format: 'zip', entry: 'inner.zip!/rows.csv' }, delimiter: ';', limit: 1 } as const;
    await Bun.write(path, createZip([{ name: 'inner.zip', data: inner.subarray(0, -1), method: 0 }]));
    expect((await rejectedError(csv.count(path, options))).message).toContain('ZIP end-of-central-directory record was not found');
  });

  test('reads deflated nested ZIP bytes directly and closes the readers on early return', async () => {
    const path = join(temporaryDirectory, 'nested-early-exit.zip');
    const inner = createZip([{ name: 'rows.csv', data: source, method: 8 }]);
    await Bun.write(path, createZip([{ name: 'inner.zip', data: inner, method: 8 }]));

    using create = spyOn(native.symbols, 'csv_zip_reader_create');
    using createNested = spyOn(native.symbols, 'csv_zip_reader_create_nested');
    using destroy = spyOn(native.symbols, 'csv_zip_reader_destroy');
    using makeTemporary = spyOn(fsPromises, 'mkdtemp');
    const options = { compression: { format: 'zip', entry: 'inner.zip!/rows.csv' }, chunkSize: 1 } as const;
    const chunks = readCsvFileChunks(path, options)[Symbol.asyncIterator]();
    try {
      expect((await chunks.next()).value).toEqual(new Uint8Array(source.subarray(0, 1)));
      expect(create.mock.calls.map(([archive,]) => archive)).toEqual([Buffer.from(`${path}\0`)]);
      expect(createNested).toHaveBeenCalledTimes(1);
      expect(makeTemporary).not.toHaveBeenCalled();
    } finally {
      await chunks.return?.();
    }
    expect(destroy).toHaveBeenCalledTimes(3);
  });

  test('seeks across a large deflated archive through multiple nested levels', async () => {
    const path = join(temporaryDirectory, 'nested-deflate-seek.zip');
    const rows = Buffer.from(`0,Ada\n${'1,Bea\n'.repeat(100_000)}2,Cleo`);
    const inner = createZip([{ name: 'rows.csv', data: rows, method: 0 }]);
    const middle = createZip([
      { name: 'before.bin', data: Buffer.alloc(5 * 1024 * 1024, 0x61), method: 0 },
      { name: 'inner.zip', data: inner, method: 8, dataDescriptor: true },
      { name: 'after.bin', data: Buffer.alloc(2 * 1024 * 1024, 0x62), method: 0 },
    ]);
    await Bun.write(path, createZip([{ name: 'middle.zip', data: middle, method: 8 }]));

    using create = spyOn(native.symbols, 'csv_zip_reader_create');
    using createNested = spyOn(native.symbols, 'csv_zip_reader_create_nested');
    using openNestedDirectory = spyOn(native.symbols, 'csv_zip_directory_open_nested');
    using makeTemporary = spyOn(fsPromises, 'mkdtemp');
    const options = {
      compression: { format: 'zip', entry: 'middle.zip!/inner.zip!/*.csv', maxCompressionRatio: 2_000 },
      delimiter: ',',
      encoding: 'utf8',
      chunkSize: 65_536,
    } as const;
    expect(await csv.count(path, options)).toBe(100_002);
    expect((await Array.fromAsync(csv.rows(path, { ...options, limit: 1 }))).flat()).toEqual([['0', 'Ada']]);
    expect(create.mock.calls.map(([archive,]) => archive)).toEqual([Buffer.from(`${path}\0`), Buffer.from(`${path}\0`)]);
    expect(createNested).toHaveBeenCalledTimes(4);
    expect(openNestedDirectory).toHaveBeenCalledTimes(4);
    expect(makeTemporary).not.toHaveBeenCalled();
  });

  test('publishes a deflated source only after verification and keeps it alive for its child reader', async () => {
    const path = join(temporaryDirectory, 'direct-nested-lifetime.zip');
    const rows = Buffer.alloc(600_000, 'a,b\n');
    const inner = createZip([
      { name: 'rows.csv', data: rows, method: 0 },
      { name: 'padding.bin', data: Buffer.alloc(4 * 1024 * 1024, 0x62), method: 0 },
    ]);
    await Bun.write(path, createZip([{ name: 'inner.zip', data: inner, method: 8 }]));
    const symbols = native.symbols;
    const entry = Buffer.from('inner.zip');
    const childEntry = Buffer.from('rows.csv');
    const limit = BigInt(inner.byteLength);
    using children = new DisposableStack();
    const parent = requirePtr(symbols.csv_zip_reader_create(Buffer.from(`${path}\0`), entry, entry, limit, 2_000));
    let child: ReturnType<typeof requirePtr>;
    try {
      expect(symbols.csv_zip_reader_verify_nested_archive(parent)).toBe(0);
      const premature = children.adopt(requirePtr(symbols.csv_zip_directory_open_nested(parent)), symbols.csv_zip_reader_destroy);
      expect(symbols.csv_zip_reader_last_error(premature)?.toString()).toBe('nested ZIP requires a verified entry');
      expect(symbols.csv_zip_reader_verify_nested_archive(parent)).toBe(1);
      child = children.adopt(
        requirePtr(symbols.csv_zip_reader_create_nested(parent, childEntry, childEntry, limit, 2_000)),
        symbols.csv_zip_reader_destroy,
      );
    } finally {
      symbols.csv_zip_reader_destroy(parent);
    }
    const output = new Uint8Array(rows.byteLength);
    expect(Number(symbols.csv_zip_reader_read(child, output, output))).toBe(rows.byteLength);
    expect(Buffer.from(output).equals(rows)).toBe(true);
    expect(symbols.csv_zip_reader_status(child)).toBe(1);
  });

  test('ZIP counts replay the format probe and keep quoted records intact across buffers', async () => {
    const prefix = 'id;value\r\n0;first\r\n1;"';
    // Split the escaped quote between two 64 KiB reads.
    const padding = 'a'.repeat(64 * 1024 - prefix.length - 1);
    const middle = '2;middle\r\n'.repeat(16_384);
    const data = Buffer.from(`${prefix}${padding}""quoted\r\nline"\r\n${middle}3;last`);
    const path = join(temporaryDirectory, 'large-entry.zip');
    const options = { delimiter: 'auto', chunkSize: 8192 } as const;
    for (const method of [0, 8] as const) {
      await Bun.write(path, createZip([{ data, name: 'records.csv', method }]));
      expect(await csv.count(path, options)).toBe(16_388);
      expect(await countCsvFile(path, { ...options, strict: true, chunkSize: 65_536 })).toBe(16_388);
      expect(
        await csv.count(path, {
          ...options,
          compression: { format: 'zip', entry: 'records.csv' },
          where: csv.column(1).isOneOf(['first', 'last']),
        }),
      ).toBe(2);
    }
  });

  test('ZIP counts propagate a late CRC error and can stop on an earlier parser error', async () => {
    const path = join(temporaryDirectory, 'bad-large-entry.zip');
    const data = Buffer.from(`bad\n${'1,abc\n'.repeat(64_000)}`);
    const crc32 = (Bun.hash.crc32(data) ^ 1) >>> 0;
    await Bun.write(path, createZip([{ data, method: 8, name: 'bad.csv', crc32 }]));
    const options = { chunkSize: 65_536, delimiter: ',', encoding: 'utf8' } as const;
    expect((await rejectedError(csv.count(path, { ...options, fixedColumns: 2 }))).message).toContain('column count mismatch');
    expect((await rejectedError(csv.count(path, options))).message).toContain('CRC32');
  });

  test('drains pending DEFLATE output on one-byte reads and rejects a missing end marker', async () => {
    const data = Buffer.from('1,abc\n'.repeat(3));
    const zip = Buffer.from(createZip([{ data, method: 8, name: 'data.csv' }]));
    const path = join(temporaryDirectory, 'pending-match.zip');
    await Bun.write(path, zip);
    const options = { chunkSize: 1, delimiter: ',', encoding: 'utf8' } as const;
    expect((await Array.fromAsync(csv.rows(path, options))).flat()).toEqual(Array.from({ length: 3 }, () => ['1', 'abc']));

    const centralOffset = zip.readUInt32LE(zip.length - 6);
    const truncatedSize = zip.readUInt32LE(18) - 1;
    zip.writeUInt32LE(truncatedSize, 18);
    zip.writeUInt32LE(truncatedSize, centralOffset + 20);
    await Bun.write(path, zip);
    expect((await rejectedError(csv.count(path, options))).message).toContain('truncated');
  });

  test('retained ZIP batches and materialized rows own their fields across reads', async () => {
    const path = join(temporaryDirectory, 'retained.zip');
    const chunkSize = 65_536;
    const values = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(chunkSize - 3));
    const data = Buffer.from(values.map((value) => `1,${value}\n`).join(''));
    await Bun.write(path, createZip([{ data, method: 8, name: 'data.csv' }]));
    const options = { chunkSize, delimiter: ',', encoding: 'latin1' } as const;
    const batches = await Array.fromAsync(csv.batches(path, options));
    try {
      expect(batches.map((batch) => batch.fieldBuffer(0, 1)?.toString())).toEqual(values);
    } finally {
      for (const batch of batches) {
        batch.close();
      }
    }
    const rows = (await Array.fromAsync(csv.rows(path, options))).flat();
    expect(rows.map((row) => row[1])).toEqual(values);
  });

  test('captures nested ZIP settings before iteration without freezing the caller', async () => {
    const compression = { entry: 'nested/input.tsv', format: 'zip' as const, maxDecompressedBytes: source.byteLength };
    const options = { chunkSize: 1, compression, delimiter: ';' };
    const stream = csv.rows(deflatedZipPath, options);
    const count = csv.count(deflatedZipPath, options);
    expect(options.compression).toBe(compression);
    expect(Object.isFrozen(compression)).toBe(false);
    compression.entry = 'README.txt';
    compression.maxDecompressedBytes = 1;
    expect(await count).toBe(4);
    const rows: string[][] = [];
    for await (const batch of stream) {
      rows.push(...batch);
    }
    expect(rows).toEqual(expectedRows);
    expect(compression.entry).toBe('README.txt');
    expect(compression.maxDecompressedBytes).toBe(1);
  });

  test('streams a stored ZIP entry', async () => {
    expect(
      await csv.count(storedZipPath, {
        chunkSize: 3,
        compression: { entry: 'input.tsv', format: 'zip' },
        delimiter: ';',
      }),
    ).toBe(4);
  });

  test('selects the only file in a ZIP when entry is \'*\'', async () => {
    expect(
      await csv.count(singleFileZipPath, {
        chunkSize: 3,
        compression: { entry: '*', format: 'zip' },
        delimiter: ';',
      }),
    ).toBe(4);
  });

  test('skips OS metadata when selecting the only ZIP file', async () => {
    const rows: string[][] = [];
    for await (
      const batch of csv.rows(join(temporaryDirectory, 'with-metadata.zip'), {
        chunkSize: 3,
        compression: { entry: '*', format: 'zip' },
        delimiter: ';',
      })
    ) {
      rows.push(...batch);
    }
    expect(rows).toEqual(expectedRows);
  });

  test('allows explicit selection of OS metadata entries', async () => {
    for (const { name } of metadataEntries) {
      expect(
        await csv.count(join(temporaryDirectory, 'metadata-only.zip'), {
          compression: { entry: name, format: 'zip' },
          delimiter: ';',
        }),
      ).toBe(1);
    }
  });

  test('counts hidden data files and metadata lookalikes when selecting a ZIP file', async () => {
    const path = join(temporaryDirectory, 'metadata-lookalikes.zip');
    for (
      const name of [
        '.hidden.csv',
        '__MACOSX.csv',
        '__MACOSX-backup/data.csv',
        'data/.AppleDouble.csv',
        '.DS_Store.csv',
        'Thumbs.db.csv',
        'desktop.ini.csv',
      ]
    ) {
      await Bun.write(
        path,
        createZip([
          ...metadataEntries,
          { data: source, method: 8, name: 'input.tsv' },
          { data: source, method: 0, name },
        ]),
      );
      expect(
        (await rejectedError(csv.count(path, {
          compression: { entry: '*', format: 'zip' },
          delimiter: ';',
        }))).message,
      ).toContain('entry \'*\' requires exactly one file');
    }
  });

  test('rejects entry \'*\' unless the ZIP contains exactly one file', async () => {
    const options = {
      compression: { entry: '*', format: 'zip' } as const,
      delimiter: ';' as const,
    };

    expect((await rejectedError(csv.count(deflatedZipPath, options))).message).toContain(
      'entry \'*\' requires exactly one file',
    );
    expect((await rejectedError(csv.count(emptyZipPath, options))).message).toContain(
      'entry \'*\' requires exactly one file',
    );
    expect((await rejectedError(csv.count(join(temporaryDirectory, 'metadata-only.zip'), options))).message).toContain(
      'entry \'*\' requires exactly one file',
    );
  });

  test('rejects invalid ZIP archives and configured limits', async () => {
    const options = (entry = 'input.tsv') => ({
      compression: { entry, format: 'zip' } as const,
      delimiter: ';' as const,
    });

    expect(
      (await rejectedError(csv.count(deflatedZipPath, options('missing.tsv')))).message,
    ).toContain('requested ZIP entry was not found');
    expect(
      (await rejectedError(csv.count(join(temporaryDirectory, 'corrupt.zip'), options()))).message,
    ).toContain('CRC32 check failed');
    expect(
      (await rejectedError(csv.count(join(temporaryDirectory, 'duplicate.zip'), options()))).message,
    ).toContain('duplicate entries');
    expect(
      (await rejectedError(csv.count(join(temporaryDirectory, 'encrypted.zip'), options()))).message,
    ).toContain('encrypted ZIP entries are not supported');
    expect(
      (await rejectedError(csv.count(join(temporaryDirectory, 'unsupported.zip'), options()))).message,
    ).toContain('compression method is not supported');
    expect(
      (
        await rejectedError(
          csv.count(storedZipPath, {
            compression: { entry: 'input.tsv', format: 'zip', maxDecompressedBytes: source.byteLength - 1 },
            delimiter: ';',
          }),
        )
      ).message,
    ).toContain('maximum decompressed byte count');
    expect(
      (
        await rejectedError(
          csv.count(join(temporaryDirectory, 'high-ratio.zip'), {
            compression: { entry: 'input.tsv', format: 'zip', maxCompressionRatio: 2 },
            delimiter: ';',
          }),
        )
      ).message,
    ).toContain('maximum compression ratio');
  });

  test('rejects compression for the in-memory parse API at runtime', async () => {
    const options = { compression: 'gzip' } as unknown as Parameters<typeof csv.parse>[1];
    expect((await rejectedError(csv.parse(source, options))).message).toContain('parse() does not support compression');
  });

  test('rejects compressed input for byte-offset sharding APIs', () => {
    const invalidSharding = { compression: 'gzip' } as unknown as CsvShardingOptions;

    expect(() => csv.findCsvSafeSplitOffsets('unused.csv.gz', 2, invalidSharding)).toThrow(
      'CSV split offset scanning does not support compressed input',
    );
    expect(() => csv.findCsvSafeShards('unused.csv.gz', 2, invalidSharding)).toThrow(
      'CSV shard scanning does not support compressed input',
    );
  });
});

function compressedPath(format: Bun.CompressionFormat): string {
  const extensionByFormat = {
    'brotli': 'br',
    'deflate': 'zlib',
    'deflate-raw': 'deflate-raw',
    'gzip': 'gz',
    'zstd': 'zst',
  } satisfies Record<Bun.CompressionFormat, string>;
  return csvFixturePath(`compression/input.tsv.${extensionByFormat[format]}`);
}

async function rejectedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error('expected promise to reject');
}
