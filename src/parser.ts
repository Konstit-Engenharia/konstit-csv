import { BatchPipeline } from './batch-pipeline.js';
import {
  NativeCsvBatch,
  NativeCsvRawRecordBatch,
} from './batches.js';
import {
  type CsvFileInput,
  detectBufferDelimiter,
  FILE_PROBE_SIZE,
} from './file-stream.js';
import {
  EMPTY_BUFFER,
  native,
  type NativePointer,
  u64ToSafeNumber,
} from './native.js';
import {
  delimiterByte,
  encodingCode,
  normalizeChunk,
  normalizeColumns,
  normalizeFixedColumnsCount,
  normalizeNativeFilterProgram,
  normalizeNativeFilters,
  projectionFilterProgram,
  rejectSelectedColumns,
  validateCsvDialect,
} from './normalize.js';
import {
  type CsvStrictSchemaValidator,
  strictSchemaValidator,
} from './strict-schema.js';
import {
  prepareTransforms,
  snapshotTransforms,
} from './transforms.js';
import type {
  CsvColumns,
  CsvDelimiter,
  CsvDialectOptions,
  CsvNativeFilterProgramEntry,
  CsvParserOptions,
  CsvRow,
  CsvTransform,
  NativeCsvParserOptions,
} from './types.js';

function destroyNativeCsvParser(handle: NativePointer): void {
  native.symbols.csv_parser_destroy(handle);
}

export const nativeCsvParserFinalizer = new FinalizationRegistry<NativePointer>(destroyNativeCsvParser);

/** Read the header with the same dialect and limits used for data records. */
export async function readCsvHeader(
  nextChunk: () => Promise<IteratorResult<Uint8Array, void>>,
  options: CsvParserOptions,
): Promise<{ readonly value: { readonly names: CsvRow; readonly record: number; }; readonly replay: Generator<Uint8Array, void>; }> {
  using parser = createPreparedParser({
    ...options,
    columns: undefined,
    skipRows: undefined,
    limit: 1,
    minDataRows: undefined,
  });
  const pending: Uint8Array[] = [];
  let blankRecords = 0;
  let endsWithCr = false;
  let names: CsvRow | undefined;

  while (names === undefined) {
    const next = await nextChunk();
    if (next.done === true) {
      [names,] = parser.end();
      if (names === undefined) {
        throw new Error('CSV input is missing a header record');
      }
      break;
    }
    const chunk = next.value;
    if (chunk.length === 0) {
      continue;
    }
    [names,] = parser.write(chunk);
    if (names !== undefined) {
      // The producer cannot reuse this chunk until the replay advances it.
      pending.push(chunk);
      break;
    }
    if (
      pending.length === 0 && options.skipEmptyLines === true
      && chunk.every((byte) => byte === 0x0a || (options.recordDelimiter === undefined && byte === 0x0d))
    ) {
      blankRecords = parser[physicalRows]();
      endsWithCr = chunk.at(-1) === 0x0d;
    } else {
      pending.push(new Uint8Array(chunk));
    }
  }

  function* prefix(): Generator<Uint8Array, void> {
    // Only record positions matter for skipped blank records. Keep a trailing CR
    // so the next chunk can complete a CRLF without adding a record.
    let lines = blankRecords - Number(endsWithCr);
    if (lines > 0) {
      const buffer = new Uint8Array(Math.min(64 * 1024, lines)).fill(0x0a);
      while (lines > 0) {
        const length = Math.min(lines, buffer.length);
        yield buffer.subarray(0, length);
        lines -= length;
      }
    }
    if (endsWithCr) {
      yield Uint8Array.of(0x0d);
    }
    yield* pending;
    pending.length = 0;
  }

  return { value: { names, record: parser[physicalRows]() }, replay: prefix() };
}

type OpenParseAhead<TBatch> = (
  chunks: AsyncIterator<Uint8Array, void>,
  first: Uint8Array,
  limit: number | undefined,
) => AsyncGenerator<TBatch, void> | undefined;

export async function* parseFileChunks<TBatch extends NativeCsvBatch | NativeCsvRawRecordBatch>(
  input: CsvFileInput,
  parser: { writeBatch(chunk: Uint8Array, final?: boolean): TBatch; },
  limit: number | undefined,
  openParseAhead?: OpenParseAhead<TBatch>,
): AsyncGenerator<TBatch, void> {
  let remaining = limit;
  if (remaining !== 0) {
    const cursor = input.chunks()[Symbol.asyncIterator]();
    for await (const chunk of { [Symbol.asyncIterator]: () => cursor }) {
      if (openParseAhead !== undefined && input.canParseAhead) {
        const ahead = openParseAhead(cursor, chunk, remaining);
        openParseAhead = undefined;
        if (ahead !== undefined) {
          yield* ahead;
          return;
        }
      }
      const batch = parser.writeBatch(chunk);
      const count = batch.rowCount;
      if (remaining !== undefined) {
        remaining -= count;
        if (remaining === 0) {
          try {
            parser.writeBatch(EMPTY_BUFFER, true).close();
          } catch (error) {
            batch.close();
            throw error;
          }
          yield batch;
          return;
        }
      }
      if (count > 0) {
        yield batch;
      } else {
        batch.close();
      }
    }
  }
  const final = parser.writeBatch(EMPTY_BUFFER, true);
  if (final.rowCount > 0) {
    yield final;
  } else {
    final.close();
  }
}

export function parseUtf8RowBatches(
  input: CsvFileInput,
  parser: NativeCsvParser,
  limit: number | undefined,
): AsyncGenerator<NativeCsvBatch, void> {
  return parseFileChunks(input, parser, limit, (chunks, first, remaining) => parser[openPipeline](chunks, first, remaining));
}

export async function* parseRawRecordChunks(
  input: CsvFileInput,
  options: CsvParserOptions,
  program: readonly CsvNativeFilterProgramEntry[] | undefined,
): AsyncGenerator<NativeCsvRawRecordBatch, void> {
  normalizeFixedColumnsCount(options.fixedColumns, 'fixed column count');
  const handle = createNativeCsvParser(options, input.delimiter, true);
  const parser = {
    writeBatch(chunk: Uint8Array, final = false): NativeCsvRawRecordBatch {
      const bytes = normalizeChunk(chunk);
      const batch = native.symbols.csv_parser_write_raw_records(handle, bytes, bytes, final);
      if (batch === null) {
        throw new Error(`native CSV parser failed: ${native.symbols.csv_parser_last_error(handle) ?? 'native parser error unavailable'}`);
      }
      return new NativeCsvRawRecordBatch(batch);
    },
  };
  nativeCsvParserFinalizer.register(parser, handle, parser);
  try {
    prepareNativeParser(handle, undefined, program);
    yield* parseFileChunks(input, parser, options.limit);
  } finally {
    nativeCsvParserFinalizer.unregister(parser);
    destroyNativeCsvParser(handle);
  }
}

export async function countFileChunks(
  input: CsvFileInput,
  options: CsvParserOptions,
  filters?: readonly CsvNativeFilterProgramEntry[],
): Promise<number> {
  // A count-only stream can discard every field, including those in an unfinished record.
  const columns = options.fixedColumns !== undefined && options.strict !== true && filters === undefined ? [] : undefined;
  using parser = createPreparedParser(options, columns, filters);
  let total = 0;
  if (options.limit !== 0) {
    for await (const chunk of input.chunks()) {
      total += parser.writeCount(chunk);
      if (total === options.limit) {
        break;
      }
    }
  }
  return total + parser.endCount();
}

export function createPreparedParser(
  options: CsvParserOptions,
  columns?: CsvColumns,
  program?: readonly CsvNativeFilterProgramEntry[],
  transform?: readonly CsvTransform[],
  output: 'batches' | 'rows' | 'pipelined-rows' = 'batches',
): NativeCsvParser {
  // Some callers validate or project the full batch during materialization.
  if (options.columns !== columns) {
    normalizeColumns(options.columns);
  }
  return NativeCsvParser[createSchemaParser]({
    encoding: options.encoding,
    delimiter: options.delimiter,
    quote: options.quote,
    recordDelimiter: options.recordDelimiter,
    fixedColumns: options.fixedColumns,
    maxRecordBytes: options.maxRecordBytes,
    strict: options.strict,
    skipRows: options.skipRows,
    skipEmptyLines: options.skipEmptyLines,
    limit: options.limit,
    expectedHeaders: options.expectedHeaders,
    requireHeader: options.requireHeader,
    minDataRows: options.minDataRows,
    columns,
    filterProgram: program,
    transform,
  }, output);
}

interface PreparedNativeWriter {
  writeBatch(input: NodeJS.TypedArray | DataView, final: boolean): NativePointer | null;
  writeCount(input: NodeJS.TypedArray | DataView, final: boolean): bigint | number;
}

/**
 * Prepares native projection and filter buffers for an existing parser handle.
 *
 * This low-level helper is intended for the parser implementation. The native
 * parser owns a copy of the normalized configuration, and the caller remains
 * responsible for closing the handle.
 *
 * @param handle Open native parser handle.
 * @param columns Optional zero-based output columns.
 * @param program Optional postfix sequence of filter predicates and boolean
 * operators. It is validated and normalized before preparation.
 * @returns Prepared write functions for batches and counts.
 * @throws {Error} If the native library rejects the configuration.
 */
export function prepareNativeParser(
  handle: NativePointer,
  columns: CsvColumns | undefined,
  program: readonly CsvNativeFilterProgramEntry[] | undefined,
): PreparedNativeWriter {
  return configureNativeWriter(columns, program)(handle);
}

function configureNativeWriter(
  columns: CsvColumns | undefined,
  program: readonly CsvNativeFilterProgramEntry[] | undefined,
): (handle: NativePointer) => PreparedNativeWriter {
  const normalizedColumns = normalizeColumns(columns);
  const hasProjection = columns !== undefined;
  const columnCount = BigInt(normalizedColumns.length);
  const normalized = program === undefined ? normalizeNativeFilters(undefined) : normalizeNativeFilterProgram(program);
  const filterCount = BigInt(normalized.filterCount);
  const valueCount = BigInt(normalized.valueCount);
  return (handle) => {
    if (
      !native.symbols.csv_parser_prepare(
        handle,
        hasProjection,
        normalizedColumns,
        columnCount,
        normalized.descriptors,
        filterCount,
        normalized.valuesData,
        normalized.valuesData,
        normalized.valueOffsets,
        valueCount,
      )
    ) {
      throw new Error(`native CSV parser failed: ${native.symbols.csv_parser_last_error(handle) ?? 'native parser error unavailable'}`);
    }
    return {
      writeBatch: (input, final) => native.symbols.csv_parser_write_prepared_batch(handle, input, input, final),
      writeCount: (input, final) => {
        const count = native.symbols.csv_parser_write_prepared_count(handle, input, input, final);
        // The prepared ABI reserves UINT64_MAX so successful chunks need only one FFI call.
        if (count === 0xffff_ffff_ffff_ffffn) {
          throw new Error(`native CSV parser failed: ${native.symbols.csv_parser_last_error(handle) ?? 'native parser error unavailable'}`);
        }
        return count;
      },
    };
  };
}

export function validateRowSelection(
  { skipRows, skipEmptyLines, limit }: Pick<CsvParserOptions, 'skipRows' | 'skipEmptyLines' | 'limit'>,
): void {
  if (skipRows !== undefined && (!Number.isSafeInteger(skipRows) || skipRows < 0)) {
    throw new RangeError('skipRows must be a non-negative safe integer');
  }
  if (skipEmptyLines !== undefined && typeof skipEmptyLines !== 'boolean') {
    throw new TypeError('skipEmptyLines must be a boolean');
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new RangeError('limit must be a non-negative safe integer');
  }
}

export function setRowSelection(handle: NativePointer, options: CsvParserOptions): void {
  if (options.skipEmptyLines === true) {
    native.symbols.csv_parser_set_skip_empty_lines(handle);
  }
  if (options.skipRows !== undefined || options.limit !== undefined) {
    native.symbols.csv_parser_set_row_selection(
      handle,
      BigInt(options.skipRows ?? 0),
      options.limit === undefined ? 0xffff_ffff_ffff_ffffn : BigInt(options.limit),
      false,
    );
  }
}

export function prepareNativeValidation(
  { strict, expectedHeaders, maxRecordBytes }: Pick<CsvParserOptions, 'strict' | 'expectedHeaders' | 'maxRecordBytes'>,
): ((handle: NativePointer) => void) | undefined {
  if (maxRecordBytes !== undefined && (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0)) {
    throw new RangeError('maxRecordBytes must be a positive safe integer');
  }
  if (strict !== true && maxRecordBytes === undefined) {
    return undefined;
  }
  const captureHeader = strict === true && expectedHeaders !== undefined;
  const limit = BigInt(maxRecordBytes ?? 0);
  return (handle) => native.symbols.csv_parser_set_validation(handle, strict === true, captureHeader, limit);
}

function createNativeCsvParser(options: CsvParserOptions, delimiter: CsvDelimiter, prepared: boolean): NativePointer {
  const { quote, recordDelimiter } = options;
  validateRowSelection(options);
  validateCsvDialect(options);
  const encoding = encodingCode(options.encoding);
  const separator = delimiterByte(delimiter, encoding === 1 ? 'latin1' : 'utf8');
  const applyValidation = prepareNativeValidation(options);
  const handle = quote === false || recordDelimiter !== undefined
    ? native.symbols.csv_parser_create_dialect(
      encoding,
      separator,
      options.fixedColumns ?? 0,
      quote ?? true,
      recordDelimiter === '\n',
    )
    : prepared
    ? native.symbols.csv_parser_create_prepared(encoding, separator, options.fixedColumns ?? 0)
    : native.symbols.csv_parser_create(encoding, separator);
  if (handle === null) {
    throw new Error('failed to create native CSV parser');
  }
  setRowSelection(handle, options);
  applyValidation?.(handle);
  return handle;
}

const createSchemaParser = Symbol('createSchemaParser');
const physicalRows = Symbol('physicalRows');
const prepareForPipeline = Symbol('prepareForPipeline');
const openPipeline = Symbol('openPipeline');

interface ConfiguredParser {
  handle: NativePointer;
  writer: PreparedNativeWriter | undefined;
}

interface DelimiterDetection {
  readonly open: (delimiter: CsvDelimiter) => ConfiguredParser;
  readonly dialect: CsvDialectOptions;
  delimiter: CsvDelimiter;
  selected: boolean;
  prefix: Uint8Array | undefined;
  length: number;
}

/**
 * Incrementally parses caller-owned CSV chunks through the native parser.
 *
 * Use this class when the application controls buffering. A write may return a
 * `NativeCsvBatch` containing complete rows while retaining an incomplete row
 * for the next write. Every returned batch owns native memory and must be
 * closed or disposed. `write()` and `end()` are convenience methods that
 * materialize rows and close their temporary batches automatically.
 * With automatic delimiter detection, writes emit no rows until the input
 * exceeds 64 KiB or ends. Supply a delimiter to parse each chunk as it arrives.
 *
 * The constructor captures the projection and filters for the lifetime of the parser.
 * Filters use physical column indexes. Batches emit fields in projection order.
 *
 * @example
 * ```ts
 * using parser = new NativeCsvParser({ delimiter: ';' });
 * using first = parser.writeBatch(Buffer.from('1;Ada\n2;Bob'), false);
 * console.log(first.rows()); // [['1', 'Ada']]
 * using final = parser.endBatch();
 * console.log(final.rows()); // [['2', 'Bob']]
 * ```
 */
export class NativeCsvParser {
  #handle: NativePointer | null;
  #writeMode: 'materialize' | 'count' | undefined;
  #schemaFailure: { error: unknown; } | undefined;
  readonly #fixedColumns: number | undefined;
  #writer: PreparedNativeWriter | undefined;
  #detection: DelimiterDetection | undefined;
  readonly #validator: CsvStrictSchemaValidator | undefined;

  static [createSchemaParser](options: NativeCsvParserOptions, output: 'batches' | 'rows' | 'pipelined-rows'): NativeCsvParser {
    // The worker needs a prepared writer, including for whole rows without filters or transforms.
    const settings = output === 'pipelined-rows' ? { ...options, [prepareForPipeline]: true } : options;
    const parser = new NativeCsvParser(settings);
    if (output !== 'batches' && !options.strict && options.transform?.length) {
      native.symbols.csv_parser_enable_transformed_quoted_spans(parser.#requireHandle());
    }
    return parser;
  }

  /**
   * Creates an open parser.
   *
   * @param options Parser settings, output columns and predicates. The delimiter defaults
   * to automatic detection. Strict validation checks physical records before projection and filtering.
   * @throws {Error} If the delimiter is not one character or native parser
   * creation fails.
   * @throws {RangeError} If selected or fixed column settings are out of range.
   */
  constructor(supplied: NativeCsvParserOptions = {}) {
    rejectSelectedColumns(supplied);
    const automatic = supplied.delimiter === undefined || supplied.delimiter === 'auto';
    const options = automatic ? { ...supplied } : supplied;
    const strict = options.strict === true;
    this.#validator = strictSchemaValidator(options);
    this.#fixedColumns = normalizeFixedColumnsCount(options.fixedColumns, 'fixed column count');
    const { columns, filterProgram } = options;
    if (filterProgram !== undefined && (options.equalsFilter !== undefined || options.filters !== undefined)) {
      throw new Error('filterProgram cannot be combined with equalsFilter or filters');
    }
    const program = filterProgram === undefined ? projectionFilterProgram(options) : filterProgram;
    const transforms = snapshotTransforms(options.transform);
    const customDialect = options.quote === false || options.recordDelimiter !== undefined;
    if (customDialect && strict) {
      throw new Error('strict CSV validation requires the default quote and record delimiter settings');
    }
    const prepared = strict || options.maxRecordBytes !== undefined || customDialect || columns !== undefined || program !== undefined
      || Boolean(transforms?.length) || prepareForPipeline in options;
    const configure = prepared ? configureNativeWriter(columns, program) : undefined;
    const transformColumns = automatic && columns !== undefined ? [...columns] : columns;
    const open = (delimiter: CsvDelimiter): ConfiguredParser => {
      const handle = createNativeCsvParser(options, delimiter, prepared);
      try {
        if (transforms?.length) {
          prepareTransforms(handle, transforms, transformColumns);
        }
        return { handle, writer: configure?.(handle) };
      } catch (error) {
        destroyNativeCsvParser(handle);
        throw error;
      }
    };
    const delimiter = automatic ? ',' : supplied.delimiter;
    const { handle, writer } = open(delimiter);
    if (automatic) {
      this.#detection = {
        open,
        dialect: options,
        delimiter,
        selected: false,
        prefix: undefined,
        length: 0,
      };
    }
    this.#handle = handle;
    this.#writer = writer;
    nativeCsvParserFinalizer.register(this, handle, this);
  }

  /** Whether the native parser handle has been released. */
  get closed(): boolean {
    return this.#handle === null;
  }

  /**
   * Parses a chunk and materializes all complete rows emitted by that call.
   *
   * The temporary native batch is closed before this method returns. Use
   * `writeBatch()` when byte views or low-allocation access are required.
   *
   * @param chunk Input bytes. The parser may retain an incomplete final row for
   * a later call.
   * @param final Set to `true` when this is the last input chunk; buffered row
   * state is flushed before returning.
   * @returns Materialized UTF-8 rows emitted by this call.
   * @throws {Error} If the parser is closed or native parsing fails.
   */
  write(chunk: NodeJS.TypedArray | DataView, final = false): CsvRow[] {
    const batch = this.writeBatch(chunk, final);
    try {
      return batch.rows();
    } finally {
      batch.close();
    }
  }

  /**
   * Parses a chunk and returns an owned batch of complete rows.
   *
   * Call `batch.close()` or use `using` for the returned batch. The parser may
   * retain an incomplete row between calls. `final: true` marks the input end
   * and flushes that row.
   * Switch between count and materialized writes at record boundaries after any
   * delimiter probe bytes have been parsed.
   *
   * @param chunk Input bytes.
   * @param final Whether this is the final input chunk.
   * @returns A native batch that the caller owns.
   * @throws {Error} If the parser is closed or native parsing fails.
   */
  writeBatch(chunk: NodeJS.TypedArray | DataView, final = false): NativeCsvBatch {
    this.#requireWritableHandle('materialize');
    const input = this.#detectDelimiter(chunk, final);
    const batch = this.#writeBatch(this.#requireHandle(), input, final);
    this.#writeMode = 'materialize';
    return batch;
  }

  #writeBatch(handle: NativePointer, input: NodeJS.TypedArray | DataView, final: boolean): NativeCsvBatch {
    const batch = this.#writer !== undefined
      ? this.#writer.writeBatch(input, final)
      : this.#fixedColumns !== undefined
      ? native.symbols.csv_parser_write_fixed_batch(handle, input, input, final, this.#fixedColumns)
      : native.symbols.csv_parser_write_batch(handle, input, input, final);
    if (batch === null) {
      throw new Error(`native CSV parser failed: ${this.#lastError()}`);
    }
    const result = new NativeCsvBatch(batch);
    try {
      this.#validateSchema(final);
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  [openPipeline](
    chunks: AsyncIterator<Uint8Array, void>,
    first: Uint8Array,
    limit: number | undefined,
  ): AsyncGenerator<NativeCsvBatch, void> | undefined {
    const pipeline = BatchPipeline.start(this.#requireHandle(), this);
    return pipeline === undefined ? undefined : this.#readPipeline(pipeline, chunks, first, limit);
  }

  async *#readPipeline(
    ahead: BatchPipeline,
    chunks: AsyncIterator<Uint8Array, void>,
    first: Uint8Array,
    limit: number | undefined,
  ): AsyncGenerator<NativeCsvBatch, void> {
    using pipeline = ahead;
    const validate = this.#validator === undefined ? undefined : (final: boolean) => this.#validateSchema(final);
    const finishAtLimit = () => this.writeBatch(EMPTY_BUFFER, true).close();
    for await (const batch of pipeline.batches(chunks, first, limit, validate, finishAtLimit)) {
      yield new NativeCsvBatch(batch);
    }
  }

  /**
   * Flushes the parser and materializes its final rows.
   *
   * The temporary final batch is closed before this method returns. Use
   * `endBatch()` when the native batch representation is needed.
   *
   * @returns Materialized UTF-8 rows pending at end of input.
   * @throws {Error} If the parser is closed or the final row is invalid.
   */
  end(): CsvRow[] {
    const batch = this.endBatch();
    try {
      return batch.rows();
    } finally {
      batch.close();
    }
  }

  /**
   * Flushes buffered parser state and returns the final owned batch.
   *
   * @returns A native batch that the caller owns and must close.
   * @throws {Error} If the parser is closed or the final row is invalid.
   */
  endBatch(): NativeCsvBatch {
    return this.writeBatch(EMPTY_BUFFER, true);
  }

  /**
   * Counts complete rows emitted by a chunk without materializing fields.
   *
   * Sum the results from each write and call `endCount()` for the final
   * buffered row when processing split input.
   *
   * @param chunk Input bytes.
   * @param final Whether this is the final input chunk.
   * @returns The number of rows emitted by this call.
   * @throws {Error} If the parser is closed or a consumed record fails validation.
   */
  writeCount(chunk: NodeJS.TypedArray | DataView, final = false): number {
    this.#requireWritableHandle('count');
    const input = this.#detectDelimiter(chunk, final);
    const handle = this.#requireHandle();
    if (this.#writer === undefined && this.#fixedColumns !== undefined) {
      using batch = this.#writeBatch(handle, input, final);
      this.#writeMode = 'count';
      return batch.rowCount;
    }

    const count = u64ToSafeNumber(
      this.#writer === undefined
        ? native.symbols.csv_parser_write_count(handle, input, input, final)
        : this.#writer.writeCount(input, final),
      'CSV parsed row count',
    );
    this.#validateSchema(final);
    this.#writeMode = 'count';
    return count;
  }

  /**
   * Flushes buffered state and returns the number of matching final records.
   *
   * @returns The number of rows emitted while finishing the stream.
   * @throws {Error} If the parser is closed or the final record fails validation.
   */
  endCount(): number {
    return this.writeCount(EMPTY_BUFFER, true);
  }

  /**
   * Discards buffered row state and parser errors while keeping this parser open.
   *
   * Row skipping and limiting restart with the constructor's values. Projection and filters stay active.
   * Automatic delimiter detection runs again on the next input.
   *
   * @throws {Error} If the parser is already closed.
   */
  reset(): void {
    native.symbols.csv_parser_reset_stream(this.#requireHandle());
    if (this.#detection !== undefined) {
      this.#detection.selected = false;
      this.#detection.length = 0;
    }
    this.#writeMode = undefined;
    this.#schemaFailure = undefined;
  }

  /**
   * Releases the native parser handle.
   *
   * Closing is idempotent. Subsequent parsing calls throw; batches already
   * returned by the parser retain their own lifetime and must be closed
   * separately.
   */
  close(): void {
    const handle = this.#handle;
    if (handle === null) {
      return;
    }

    this.#handle = null;
    this.#detection = undefined;
    nativeCsvParserFinalizer.unregister(this);
    destroyNativeCsvParser(handle);
  }

  /** Implements `using` / explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  #requireHandle(): NativePointer {
    if (this.#handle === null) {
      throw new Error('native CSV parser is closed');
    }
    return this.#handle;
  }

  [physicalRows](): number {
    return u64ToSafeNumber(native.symbols.csv_parser_physical_rows(this.#requireHandle()), 'CSV physical record count');
  }

  #lastError(): string {
    return native.symbols.csv_parser_last_error(this.#requireHandle()) ?? 'native parser error unavailable';
  }

  #requireWritableHandle(mode: 'materialize' | 'count'): void {
    const handle = this.#requireHandle();
    if (this.#schemaFailure !== undefined) {
      throw this.#schemaFailure.error;
    }
    const previous = this.#writeMode;
    if (
      previous !== undefined && previous !== mode
      && ((this.#detection?.length ?? 0) > 0 || native.symbols.csv_parser_has_pending_record(handle))
    ) {
      const pending = previous === 'count' ? 'count record' : 'materialized record';
      throw new Error(`cannot switch CSV write modes while a ${pending} is pending`);
    }
  }

  #detectDelimiter(chunk: NodeJS.TypedArray | DataView, final: boolean): NodeJS.TypedArray | DataView {
    const input = normalizeChunk(chunk);
    const detection = this.#detection;
    if (detection === undefined || detection.selected) {
      return input;
    }
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (!final && detection.length + bytes.length <= FILE_PROBE_SIZE) {
      if (bytes.length > 0) {
        detection.prefix ??= new Uint8Array(FILE_PROBE_SIZE);
        detection.prefix.set(bytes, detection.length);
        detection.length += bytes.length;
      }
      return EMPTY_BUFFER;
    }
    const buffered = detection.prefix === undefined ? bytes : Buffer.concat([detection.prefix.subarray(0, detection.length), bytes]);
    const delimiter = detectBufferDelimiter(buffered, '', final, detection.dialect);
    if (delimiter !== detection.delimiter) {
      const previous = this.#requireHandle();
      const { handle, writer } = detection.open(delimiter);
      nativeCsvParserFinalizer.unregister(this);
      this.#handle = handle;
      this.#writer = writer;
      nativeCsvParserFinalizer.register(this, handle, this);
      destroyNativeCsvParser(previous);
      detection.delimiter = delimiter;
    }
    detection.selected = true;
    detection.length = 0;
    detection.prefix = undefined;
    return buffered;
  }

  #validateSchema(final: boolean): void {
    if (!this.#validator) {
      return;
    }
    const handle = this.#requireHandle();
    try {
      this.#validator.validateNative(handle, final);
    } catch (error) {
      this.#schemaFailure = { error };
      throw error;
    }
  }
}
