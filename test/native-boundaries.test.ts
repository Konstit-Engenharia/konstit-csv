import {
  ptr,
  suffix,
} from 'bun:ffi';
import {
  expect,
  spyOn,
  test,
} from 'bun:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csv } from '../src/api.ts';
import { NativeCsvRowView } from '../src/batches.ts';
import { findCsvSafeShards } from '../src/files.ts';
import {
  canUseFilteredLatin1Cleanup,
  checkedOffset,
  latin1Rows,
} from '../src/latin1-rows.ts';
import {
  EMPTY_BUFFER,
  latin1RowsParser,
  native,
  type NativePointer,
  resolveNativeLibraryPath,
} from '../src/native.ts';
import { NativeCsvParser } from '../src/parser.ts';
import type {
  CsvRegex,
  CsvTransform,
} from '../src/types.ts';
import { csvFixturePath } from './fixtures.ts';

// The callbacks keep each test's offset array alive while the parser borrows its address.
type OffsetReader = (handle: NativePointer) => NativePointer | null;
const offsetReaders: Record<'csv_split_offsets_batch_ptr', OffsetReader> = native.symbols;

test('csv.rows releases each native batch before yielding its rows', async () => {
  using destroy = spyOn(native.symbols, 'csv_batch_destroy');
  const retained: string[][][] = [];
  for await (const rows of csv.rows(csvFixturePath('rfc4180/simple-lf.csv'), { encoding: 'utf8' })) {
    retained.push(rows);
    expect(destroy).toHaveBeenCalledTimes(retained.length);
  }
  expect(retained).toEqual([[['id', 'name', 'total']], [['7', 'Ada', '12']]]);
});

test('resolves both packaged and explicitly configured native library paths', () => {
  const packaged = resolveNativeLibraryPath(undefined);
  expect(packaged).toContain('libcsv_native.');
  expect(resolveNativeLibraryPath(packaged)).toBe(packaged);
  expect(() => resolveNativeLibraryPath('')).toThrow('must not be empty');
});

test('a packaged loader requires the bundled library for the host target', () => {
  const root = mkdtempSync(join(tmpdir(), 'csv-native-path-'));
  const target = `${process.platform}-${process.arch}`;
  const fallback = join(root, 'build', target);
  const bundled = join(root, 'prebuilds', target);
  const library = `libcsv_native.${suffix}`;
  try {
    mkdirSync(fallback, { recursive: true });
    writeFileSync(join(fallback, library), '');
    expect(resolveNativeLibraryPath(undefined, root)).toBe(join(fallback, library));
    expect(() => resolveNativeLibraryPath(null, root)).toThrow(`bundled native library not found for ${target}`);

    mkdirSync(bundled, { recursive: true });
    writeFileSync(join(bundled, library), '');
    expect(resolveNativeLibraryPath(null, root)).toBe(join(bundled, library));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('empty final writes emit the pending matching row in every filtered count mode', () => {
  const equals = { column: 0, value: 'yes' };
  for (
    const options of [
      { equalsFilter: equals },
      { filters: [{ column: 0, values: ['yes'] }] },
      { filters: [{ column: 0, prefix: 'y' }] },
      { filters: [equals] },
      { filterProgram: [equals] },
    ]
  ) {
    using parser = new NativeCsvParser(options);
    expect(parser.writeCount(Buffer.from('no\nyes'))).toBe(0);
    expect(parser.writeCount(Buffer.alloc(0), true)).toBe(1);
  }
});

test('empty final writes emit pending projections with and without a filter program', () => {
  const equals = { column: 0, value: 'yes' };
  for (const options of [{ equalsFilter: equals }, { filterProgram: [equals] }]) {
    using parser = new NativeCsvParser({ columns: [1], ...options });
    using head = parser.writeBatch(Buffer.from('no,A\nyes,B'));
    using tail = parser.writeBatch(EMPTY_BUFFER, true);
    expect(head.rows()).toEqual([]);
    expect(tail.rows()).toEqual([['B']]);
  }
});

test('native filter compilation errors propagate from the constructor', () => {
  const invalid = [{ column: 0, regex: { source: '(?=x)', flags: '' } as CsvRegex }];
  for (const options of [{ filters: invalid }, { filterProgram: invalid }]) {
    expect(() => new NativeCsvParser(options)).toThrow('invalid regular expression');
  }
});

test('prepared parsers distinguish native errors from empty results and reject use after close', () => {
  using parser = new NativeCsvParser({ columns: [0] });
  using failedCount = spyOn(native.symbols, 'csv_parser_write_prepared_count');
  using failedBatch = spyOn(native.symbols, 'csv_parser_write_prepared_batch');
  failedCount.mockReturnValueOnce(0xffff_ffff_ffff_ffffn);
  failedBatch.mockReturnValueOnce(null);
  expect(() => parser.endCount()).toThrow('native CSV parser failed');
  expect(() => parser.endBatch()).toThrow('native CSV parser failed');
  parser.close();
  expect(() => parser.endCount()).toThrow('native CSV parser is closed');
});

test('projection and Latin-1 parser preparation reject unbound transform chains', async () => {
  // @ts-expect-error An unbound chain is invalid input to either preparation path.
  const transforms: CsvTransform[] = [csv.transform().trim()];
  expect(canUseFilteredLatin1Cleanup(undefined, [{ column: 0, value: 'ok' }], transforms)).toBe(false);
  expect(() => new NativeCsvParser({ columns: [0], transform: transforms })).toThrow('transform requires a bound chain');
  using destroy = spyOn(native.symbols, 'csv_parser_destroy');
  const rows = latin1Rows([], ',', undefined, undefined, latin1RowsParser(undefined, true), undefined, { transform: transforms });
  await assert.rejects(rows.next(), /expected a bound transform chain/);
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('native rejection of transform steps or operands releases the parser', () => {
  using destroy = spyOn(native.symbols, 'csv_parser_destroy');
  using add = spyOn(native.symbols, 'csv_parser_add_transform');
  add.mockReturnValueOnce(false);
  expect(() => new NativeCsvParser({ transform: [csv.column(0).upper()] })).toThrow('native parser rejected transform step');
  expect(destroy).toHaveBeenCalledTimes(1);

  using pair = spyOn(native.symbols, 'csv_parser_transform_pair');
  pair.mockReturnValueOnce(false);
  expect(() => new NativeCsvParser({ transform: [csv.column(0).map({ x: 'y' })] })).toThrow('native parser rejected transform operands');
  expect(destroy).toHaveBeenCalledTimes(2);
});

test('strict writes capture the original header before applying transforms', () => {
  using parser = new NativeCsvParser({ strict: true, expectedHeaders: ['a'], transform: [csv.column(0).upper()] });
  expect(parser.write(Buffer.from('a\n'), true)).toEqual([['A']]);
});

test('incremental parsers enforce delimiter and strict-mode restrictions', () => {
  expect(() => new NativeCsvParser({ delimiter: ',,' })).toThrow('delimiter must be one character');
  expect(() => new NativeCsvParser({ delimiter: '"' })).toThrow('failed to create native CSV parser');
  expect(() => new NativeCsvParser({ strict: true, quote: false })).toThrow('default quote');
});

test('missing columns return null and invalid row intervals fail before iteration', () => {
  using parser = new NativeCsvParser({ delimiter: ',' });
  using batch = parser.writeBatch(Buffer.from('a\n'));
  expect(batch.fieldBuffer(0, 1)).toBeNull();
  expect(batch.fieldString(0, 1)).toBeNull();
  batch.forEachRow((row) => expect(row.buffer(1)).toBeNull());
  for (const [start, end,] of [[0, NaN], [-1, 1], [1, 0]] as const) {
    expect(() => batch.scanColumns([0], () => assert.fail('unexpected row'), start, end)).toThrow('row index out of range');
  }
  const reversed = new NativeCsvRowView(Buffer.from('x'), new BigUint64Array([1n, 0n]), new BigUint64Array([0n, 1n]));
  expect(() => reversed.fieldCount).toThrow('row 0 offsets are not monotonic');
});

test('a native batch with missing offset tables fails before dereferencing them', () => {
  using parser = new NativeCsvParser();
  using batch = parser.writeBatch(Buffer.from('a\n'));
  using rowOffsets = spyOn(native.symbols, 'csv_batch_row_offsets_ptr');
  using fieldOffsets = spyOn(native.symbols, 'csv_batch_field_offsets_ptr');
  rowOffsets.mockReturnValueOnce(null);
  fieldOffsets.mockReturnValueOnce(null);
  expect(() => batch.rowOffsets()).toThrow('native CSV batch row offsets are null');
  expect(() => batch.fieldOffsets()).toThrow('native CSV batch field offsets are null');
});

test('repeated native split offsets do not create empty shards', () => {
  const path = csvFixturePath('rfc4180/simple-lf.csv');
  const end = Bun.file(path).size;
  const boundaries = new BigUint64Array([0n, 0n, BigInt(end)]);
  using count = spyOn(native.symbols, 'csv_split_offsets_batch_count');
  using offsets = spyOn(offsetReaders, 'csv_split_offsets_batch_ptr');
  count.mockReturnValueOnce(BigInt(boundaries.length));
  offsets.mockImplementation(() => ptr(boundaries));
  expect(findCsvSafeShards(path, 2)).toEqual([{ start: 0, end: end - 1 }]);
});

test('Latin-1 offsets support wide values within the backing range', () => {
  const offset = new Uint32Array([3, 1]);
  expect(checkedOffset(offset, 0, 2 ** 32 + 3)).toBe(2 ** 32 + 3);
  expect(() => checkedOffset(offset, 0, 2 ** 32)).toThrow('exceeds backing storage');
  expect(() => checkedOffset(offset, 1, 0)).toThrow('out of range');
  expect(() => checkedOffset(new Uint32Array([0, 0x200000]), 0, Number.MAX_SAFE_INTEGER)).toThrow('out of range');
});

test('Latin-1 compact offsets still check storage bounds', () => {
  const offsets = new Uint32Array([0, 0xffff_ffff]);
  expect(checkedOffset(offsets, 1, 0xffff_ffff, 1)).toBe(0xffff_ffff);
  expect(() => checkedOffset(offsets, 1, 0xffff_fffe, 1)).toThrow('exceeds backing storage');
  expect(() => checkedOffset(offsets, 2, 0xffff_ffff, 1)).toThrow('out of range');
});

test('batch field ranges retain both words of valid 64-bit byte offsets', () => {
  using parser = new NativeCsvParser();
  using batch = parser.writeBatch(Buffer.from('a,b'), true);
  // fieldRange reads only metadata, so the native data length can model a multi-GiB payload.
  const start = 2 ** 32 + 1;
  const end = start + 2;
  batch.fieldOffsets().set([0n, BigInt(start), BigInt(end)]);
  using dataLength = spyOn(native.symbols, 'csv_batch_data_len');
  dataLength.mockReturnValueOnce(BigInt(end));
  expect(batch.fieldRange(0, 1)).toEqual({ start, end });
});

test('Latin-1 materialization rejects invalid delimiters, truncated quoted spans, and descending packed UTF-8 offsets', async () => {
  const create = latin1RowsParser(undefined);
  async function* chunks(record = '"abc","def"\n') {
    yield Buffer.from(record, 'latin1');
  }
  for (
    const [delimiter, message,] of [
      ['auto', /automatic delimiter detection/],
      ['::', /one character/],
      ['"', /failed to create/],
    ] as const
  ) {
    await assert.rejects(latin1Rows(chunks(), delimiter, undefined, undefined, create).next(), message);
  }
  const invalid = new Uint32Array(3);
  const symbol = 'csv_parser_write_prepared_compact_batch';
  const writeCompact = native.symbols[symbol];
  type CompactWriter = (...args: Parameters<typeof writeCompact>) => ReturnType<typeof writeCompact>;
  const writers: Record<typeof symbol, CompactWriter> = native.symbols;
  using writer = spyOn(writers, symbol);
  writer.mockImplementation((parser, input, length, final, offsets) => {
    const batch = writeCompact(parser, input, length, final, offsets);
    if (!(offsets instanceof BigUint64Array)) {
      throw new Error('expected a writable offset address');
    }
    offsets[0] = BigInt(ptr(invalid));
    return batch;
  });
  for (const maxBatchRows of [undefined, 1]) {
    invalid.set([0, 1, 12]);
    const quoted = latin1Rows(chunks(), ',', undefined, undefined, create, undefined, { maxBatchRows });
    await assert.rejects(quoted.next(), { name: 'RangeError', message: 'CSV field span exceeds its backing range' });

    // Uppercasing µ produces a packed UTF-8 row.
    invalid.set([0, 3, 2]);
    const packed = csv.rows(chunks('"ok","µ"\n'), {
      delimiter: ',',
      encoding: 'latin1',
      maxBatchRows,
      where: csv.column(0).equals('ok'),
      transform: [csv.column(1).trim().upper().unaccent()],
    });
    await assert.rejects(packed.next(), { name: 'RangeError', message: 'CSV field span exceeds its backing range' });
  }
});

test('recycles a Latin-1 batch whose row count cannot be represented safely', async () => {
  using rowCount = spyOn(native.symbols, 'csv_batch_row_count');
  using recycle = spyOn(native.symbols, 'csv_parser_recycle_batch');
  rowCount.mockReturnValueOnce(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('São;17\n', 'latin1');
  }

  await assert.rejects(
    csv.rows(chunks(), { delimiter: ';', encoding: 'latin1', limit: 2, maxBatchRows: 1 }).next(),
    { name: 'RangeError', message: /CSV batch row count exceeds Number.MAX_SAFE_INTEGER/ },
  );
  expect(recycle).toHaveBeenCalledTimes(1);
  expect(recycle.mock.results[0]?.value).toBe(true);
});

test('caps mapped Latin-1 rows when the native writer returns a batch at EOF', async () => {
  const records = Buffer.from('São;17\nJoão;28', 'latin1');
  const symbol = 'csv_parser_write_prepared_batch';
  const writeBatch = native.symbols[symbol];
  type BatchWriter = (...args: Parameters<typeof writeBatch>) => ReturnType<typeof writeBatch>;
  const writers: Record<typeof symbol, BatchWriter> = native.symbols;
  using writer = spyOn(writers, symbol);
  // Feed both records on the final call to exercise the EOF path with a real native batch.
  writer.mockImplementation((parser, input, length, final) =>
    final ? writeBatch(parser, records, records, true) : writeBatch(parser, input, length, false)
  );
  const input = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });

  const batches = await Array.fromAsync(csv.rows(input, {
    compression: 'none',
    delimiter: ';',
    encoding: 'latin1',
    headers: ['city', 'number'],
    mapped: true,
    maxBatchRows: 1,
  }));
  expect(batches).toEqual([
    [{ city: 'São', number: '17' }],
    [{ city: 'João', number: '28' }],
  ]);
});
