import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
} from 'node:fs';
import {
  detectBufferDelimiter,
  FILE_PROBE_SIZE,
  prepareCsvFileInput,
} from './file-stream.js';
import {
  native,
  u64ToSafeNumber,
} from './native.js';
import {
  requirePtr,
  toArrayBuffer,
} from './native.js';
import {
  delimiterByte,
  normalizeChunk,
  prepareCsvBufferInput,
  rejectSelectedColumns,
} from './normalize.js';
import { snapshotCsvOptions } from './options-snapshot.js';
import {
  countFileChunks,
  createPreparedParser,
  NativeCsvParser,
  parseFileChunks,
} from './parser.js';
import type {
  CsvEncoding,
  CsvFileOptions,
  CsvNativeProjectionOptions,
  CsvParserOptions,
  CsvRow,
  CsvShard,
} from './types.js';

/**
 * Parse one complete in-memory CSV buffer into materialized rows.
 *
 * The buffer is treated as the complete input, so quoted records may span the
 * buffer but parser state is not retained after this call. `columns`
 * projects zero-based physical columns in the returned rows. The supplied
 * options are captured when the function is called; changing an options array
 * while parsing cannot change the operation.
 *
 * The delimiter is detected by default. Supply uncompressed bytes with a known encoding.
 *
 * @param buffer Complete CSV bytes to parse.
 * @param suppliedOptions Parser, projection, and strict-schema options.
 * @returns Materialized rows. Each row is a newly allocated array of strings.
 * @throws If the buffer, delimiter, projection, or strict-schema options are invalid, or if CSV parsing fails.
 *
 * @example
 * ```ts
 * import { parseCsvBuffer } from '@konstit/csv';
 *
 * const rows = parseCsvBuffer(Buffer.from('id,name\n1,Ada\n'));
 * // rows[0] is ['id', 'name']
 * ```
 */
export function parseCsvBuffer(
  buffer: NodeJS.TypedArray | DataView,
  suppliedOptions: CsvParserOptions<CsvEncoding> = {},
): CsvRow[] {
  const options = snapshotCsvOptions(suppliedOptions);
  const input = prepareCsvBufferInput(buffer, options.encoding, options.delimiter);
  const delimiter = options.delimiter === undefined || options.delimiter === 'auto'
    ? detectBufferDelimiter(input.bytes, '', true, options)
    : options.delimiter;
  using parser = createPreparedParser({ ...options, encoding: input.parserEncoding, delimiter });
  const batch = parser.writeBatch(input.bytes, true);
  try {
    return batch.rowsInto([], options.columns);
  } finally {
    batch.close();
  }
}

/**
 * Count rows in bytes known to contain one record per physical line.
 *
 * This is a structural newline counter rather than a CSV parser: newlines in
 * quoted fields are counted as row boundaries. The native counter counts each
 * LF byte; a final byte other than LF or CR adds one unterminated row. Thus a
 * CRLF ending counts once through its LF, while a standalone CR is not a row
 * separator. Use it only for trusted newline-delimited data.
 *
 * @param buffer Newline-delimited bytes. Typed-array views are counted from their visible byte range.
 * @returns The number of physical lines, represented as a safe JavaScript number.
 * @throws If the count cannot be represented safely as a JavaScript number.
 */
export function countTrustedNewlineRows(buffer: NodeJS.TypedArray | DataView): number {
  if (buffer.byteLength === 0) {
    return 0;
  }
  const input = normalizeChunk(buffer);
  return u64ToSafeNumber(
    native.symbols.csv_parser_count_trusted_newlines(input, input),
    'CSV newline row count',
  );
}

/**
 * Find byte offsets at which a CSV file can be split without breaking a record.
 *
 * Returned offsets include `0` and the file byte length. Intermediate offsets
 * are chosen at record boundaries, including records containing quoted
 * newlines, and approximate the requested number of shards. The delimiter
 * is detected from a prefix of the raw file bytes by default.
 *
 * @param path Path to the uncompressed CSV file.
 * @param shardCount Desired number of shards. It must be a positive safe integer.
 * @param delimiter One-byte CSV delimiter or `'auto'` (the default).
 * @returns Nondecreasing byte offsets suitable as half-open shard starts and ends.
 * @throws {RangeError} If `shardCount` is not a positive safe integer.
 * @throws If the delimiter cannot be resolved or the native scan fails.
 */
export function findCsvSafeSplitOffsets(
  path: string,
  shardCount: number,
  delimiter = 'auto',
  encoding: 'utf8' | 'latin1' = 'utf8',
): number[] {
  if (!Number.isSafeInteger(shardCount) || shardCount <= 0) {
    throw new RangeError(`invalid shard count: ${shardCount}`);
  }
  if (path.includes('\0')) {
    throw new TypeError('CSV path must not contain a null byte');
  }

  const resolved = delimiter === 'auto'
    ? detectBufferDelimiter(readShardingPrefix(path), path, true, undefined, encoding === 'utf8')
    : delimiter;
  const batch = native.symbols.csv_parser_find_split_offsets_v2(
    Buffer.from(`${path}\0`),
    BigInt(shardCount),
    delimiterByte(resolved, encoding),
    encoding === 'utf8',
  );
  if (batch === null) {
    throw new Error(`native CSV split offset scan failed: ${path}`);
  }

  try {
    const count = u64ToSafeNumber(native.symbols.csv_split_offsets_batch_count(batch), 'CSV split offset count');
    const ptr = native.symbols.csv_split_offsets_batch_ptr(batch);
    const offsets = new BigUint64Array(toArrayBuffer(requirePtr(ptr), 0, count * BigUint64Array.BYTES_PER_ELEMENT));
    return Array.from(offsets, (offset) => u64ToSafeNumber(offset, 'CSV split offset'));
  } finally {
    native.symbols.csv_split_offsets_batch_destroy(batch);
  }
}

function readShardingPrefix(path: string): Uint8Array {
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stats = fstatSync(file);
      if (!stats.isFile()) {
        throw new Error('CSV shard input must be a regular file');
      }
      const prefix = Buffer.allocUnsafe(FILE_PROBE_SIZE + 1);
      let length = 0;
      while (length < prefix.length) {
        const bytesRead = readSync(file, prefix, length, prefix.length - length, length);
        if (bytesRead === 0) {
          break;
        }
        length += bytesRead;
      }
      return prefix.subarray(0, length);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    throw new Error(`native CSV split offset scan failed: ${path}`, { cause: error });
  }
}

/**
 * Return inclusive byte ranges that can each be read as complete CSV records.
 *
 * The ranges are derived from {@link findCsvSafeSplitOffsets}. Empty ranges
 * are omitted, so a small file can produce fewer ranges than `shardCount`.
 * `start` and `end` are byte offsets in the uncompressed file and both ends
 * are inclusive.
 *
 * @param path Path to the uncompressed CSV file.
 * @param shardCount Desired number of shards. It must be a positive safe integer.
 * @param delimiter One-byte CSV delimiter or `'auto'` (the default).
 * @returns Non-empty, record-safe ranges in file order.
 * @throws {RangeError} If `shardCount` is not a positive safe integer.
 * @throws If the delimiter cannot be resolved or the native scan fails.
 */
export function findCsvSafeShards(path: string, shardCount: number, delimiter = 'auto', encoding: 'utf8' | 'latin1' = 'utf8'): CsvShard[] {
  const offsets = findCsvSafeSplitOffsets(path, shardCount, delimiter, encoding);
  const shards: CsvShard[] = [];
  for (let index = 0; index < offsets.length - 1; ++index) {
    const start = offsets[index] ?? 0;
    const nextStart = offsets[index + 1] ?? start;
    if (nextStart <= start) {
      continue;
    }
    shards.push({
      start,
      end: nextStart - 1,
    });
  }
  return shards;
}

/**
 * Stream materialized row arrays from a CSV file.
 *
 * Each yielded value contains the rows parsed from one input chunk. Rows are
 * ordinary strings and remain usable after the next batch is yielded. File
 * compression and automatic delimiter and encoding detection are supported by
 * `CsvFileOptions`.
 *
 * Options are snapshotted when this function is called, before iteration
 * begins. Do not rely on mutating an options object while consuming the
 * generator to reconfigure the stream.
 *
 * @param path Path to the CSV file (or compressed/ZIP input selected by `options.compression`).
 * @param options File and parser options. `columns` selects physical columns for each row.
 * @returns An async generator of non-empty row batches.
 * @throws When iteration encounters an I/O, decompression, parsing, or strict-schema error.
 *
 * @example
 * ```ts
 * import { parseCsvFile } from '@konstit/csv';
 *
 * for await (const rows of parseCsvFile('data.csv', { columns: [0, 2] })) {
 *   for (const row of rows) console.log(row);
 * }
 * ```
 */
export function parseCsvFile(path: string, options: CsvFileOptions = {}): AsyncGenerator<CsvRow[], void> {
  return iterateCsvFile(path, snapshotCsvOptions(options));
}

async function* iterateCsvFile(path: string, options: CsvFileOptions): AsyncGenerator<CsvRow[], void> {
  await using input = await prepareCsvFileInput(path, options);
  using parser = createPreparedParser({ ...options, encoding: input.parserEncoding, delimiter: input.delimiter });
  for await (using batch of parseFileChunks(input, parser, options.limit)) {
    yield batch.rowsInto([], options.columns);
  }
}

/**
 * Stream rows using native projection and native filter evaluation.
 *
 * This lower-level file API is useful when the selected columns or native
 * filter descriptors are already prepared. `columns` is the returned
 * projection, while `equalsFilter` and `filters` are evaluated against
 * physical columns before materialization. Options are snapshotted at call
 * time, including nested filter values.
 *
 * Strict validation uses the physical fields before projection or filtering.
 *
 * @param path Path to the CSV file (or compressed/ZIP input selected by `options.compression`).
 * @param options Native projection/filter and file parser options.
 * @returns An async generator of non-empty projected row batches.
 * @throws When I/O, decompression, validation, or parsing fails during iteration.
 *
 * @example
 * ```ts
 * import { parseCsvFileProjected } from '@konstit/csv';
 *
 * for await (const rows of parseCsvFileProjected('data.csv', {
 *   columns: [2, 0],
 *   equalsFilter: { column: 1, value: 'active' },
 * })) {
 *   console.log(rows);
 * }
 * ```
 */
export function parseCsvFileProjected(
  path: string,
  options: CsvFileOptions & CsvNativeProjectionOptions = {},
): AsyncGenerator<CsvRow[], void> {
  rejectSelectedColumns(options);
  return iterateCsvFileProjected(
    path,
    snapshotCsvOptions({
      encoding: options.encoding,
      delimiter: options.delimiter,
      quote: options.quote,
      recordDelimiter: options.recordDelimiter,
      compression: options.compression,
      chunkSize: options.chunkSize,
      columns: options.columns,
      equalsFilter: options.equalsFilter,
      filters: options.filters,
      fixedColumns: options.fixedColumns,
      maxRecordBytes: options.maxRecordBytes,
      skipRows: options.skipRows,
      skipEmptyLines: options.skipEmptyLines,
      limit: options.limit,
      strict: options.strict,
      expectedHeaders: options.expectedHeaders,
      requireHeader: options.requireHeader,
      minDataRows: options.minDataRows,
    }),
  );
}

async function* iterateCsvFileProjected(
  path: string,
  options: CsvFileOptions & CsvNativeProjectionOptions,
): AsyncGenerator<CsvRow[], void> {
  await using input = await prepareCsvFileInput(path, options);
  using parser = new NativeCsvParser({ ...options, encoding: input.parserEncoding, delimiter: input.delimiter });
  for await (using batch of parseFileChunks(input, parser, options.limit)) {
    yield batch.rows();
  }
}

/**
 * Count logical CSV records in a file without materializing row strings.
 *
 * The parser honors quoted newlines and supports the same compression and
 * delimiter options as file parsing. With `strict: true`, quote syntax
 * and physical widths are validated while counting. Schema options apply to the consumed records.
 *
 * @param path Path to the CSV file (or compressed/ZIP input selected by `suppliedOptions.compression`).
 * @param suppliedOptions File and parser options.
 * @returns A promise for the logical CSV record count.
 * @throws When reading, decompression, parsing, or validation fails, or the count exceeds the safe integer range.
 *
 * @example
 * ```ts
 * import { countCsvFile } from '@konstit/csv';
 *
 * const rows = await countCsvFile('data.csv', { delimiter: ';' });
 * ```
 */
export async function countCsvFile(path: string, suppliedOptions: CsvFileOptions = {}): Promise<number> {
  const options = snapshotCsvOptions(suppliedOptions);
  await using input = await prepareCsvFileInput(path, options, 'count');
  return await countFileChunks(input, { ...options, encoding: input.parserEncoding, delimiter: input.delimiter });
}
