import {
  mappedBatchRows,
  type MappedRowLayout,
  type NativeCsvBatch,
  type NativeCsvRawRecordBatch,
  utf8BatchSlices,
} from './batches.js';
import {
  type CsvFileInput,
  type CsvFileProbe,
  detectBufferDelimiter,
  prepareCsvFileInput,
  rejectCompressedSharding,
} from './file-stream.js';
import {
  findCsvSafeShards as findCsvSafeShardsNative,
  findCsvSafeSplitOffsets as findCsvSafeSplitOffsetsNative,
} from './files.js';
import {
  all,
  any,
  column,
  nativeFilterProgramFor,
  not,
  re,
} from './filter.js';
import {
  canUseFilteredLatin1Cleanup,
  latin1Rows,
} from './latin1-rows.js';
import { sliceRowBatch } from './materialize-field.js';
import { latin1RowsParser } from './native.js';
import {
  MAX_COLUMN_INDEX,
  MAX_PROJECTION_LENGTH,
  normalizeColumns,
  normalizeFixedColumnsCount,
  prepareCsvBufferInput,
  resolveInputEncoding,
} from './normalize.js';
import { snapshotCsvOptions } from './options-snapshot.js';
import {
  countFileChunks,
  createPreparedParser,
  parseFileChunks,
  parseRawRecordChunks,
  parseUtf8RowBatches,
  readCsvHeader,
  validateRowSelection,
} from './parser.js';
import { strictSchemaValidator } from './strict-schema.js';
import { transform } from './transforms.js';
import type {
  CsvApiFileOptions,
  CsvBatchesOptions,
  CsvColumns,
  CsvCountOptions,
  CsvFilter,
  CsvHeaderName,
  CsvHeaderSource,
  CsvInput,
  CsvMappedRow,
  CsvNamedCountOptions,
  CsvNamedRowsBatch,
  CsvNamedRowsOptions,
  CsvNativeFilterProgramEntry,
  CsvParseOptions,
  CsvParserOptions,
  CsvProjectedParseOptions,
  CsvProjectedRow,
  CsvProjectedRowsOptions,
  CsvRawRecordBatchesOptions,
  CsvRequiredNamedRowsOptions,
  CsvRow,
  CsvRowsOptions,
  CsvShard,
  CsvShardingOptions,
} from './types.js';

/**
 * Parse an in-memory CSV buffer into tuples in the requested projection order.
 *
 * Use this when the input is already buffered and a single promise containing all rows is suitable.
 * The buffer is parsed as one complete input, so a record may not be split across calls. Use
 * {@link rows} for file streaming. `columns` projects the
 * returned rows, while strict validation (when enabled) still validates the complete row.
 *
 * @typeParam TColumns - Literal projected column indexes, when a projection is supplied.
 * @param buffer - CSV bytes in a typed array or `DataView`.
 * @param suppliedOptions - Parser options for uncompressed bytes.
 * @returns A promise that resolves to the materialized rows in input order.
 * @throws {Error} If buffer options are invalid or a consumed record fails validation.
 */
export function parse<TColumns extends CsvColumns>(
  buffer: NodeJS.TypedArray | DataView,
  suppliedOptions: CsvProjectedParseOptions<TColumns>,
): Promise<CsvProjectedRow<TColumns>[]>;
/**
 * Parse an in-memory CSV buffer into materialized arrays in input order.
 * Supply uncompressed bytes. The delimiter is detected by default. Use {@link rows} to stream a file.
 */
export function parse<TColumns extends CsvColumns | undefined = undefined>(
  buffer: NodeJS.TypedArray | DataView,
  suppliedOptions?: CsvParseOptions<TColumns>,
): Promise<CsvRow[]>;
export async function parse(
  buffer: NodeJS.TypedArray | DataView,
  suppliedOptions: CsvParseOptions<CsvColumns | undefined> = {},
): Promise<CsvRow[]> {
  const options = snapshotCsvOptions(suppliedOptions);
  if ('compression' in options && options.compression !== undefined) {
    throw new Error('parse() does not support compression; pass decompressed bytes or use a file API');
  }
  const filters = toNativeFilters(options.where);
  const columns = options.columns;
  const projected = filters !== undefined || columns !== undefined;
  const input = prepareCsvBufferInput(buffer, options.encoding, options.delimiter);
  const delimiter = options.delimiter === undefined || options.delimiter === 'auto'
    ? detectBufferDelimiter(input.bytes, '', true, options)
    : options.delimiter;
  using parser = createPreparedParser(
    toParserOptions(options, input.parserEncoding, delimiter),
    projected ? columns : undefined,
    filters,
    options.transform,
  );
  return consumeBatchRows(parser.writeBatch(input.bytes, true));
}

/**
 * Stream materialized rows from a filesystem path or byte stream.
 *
 * Batches contain string arrays by default. Set `headers: true` to read and consume the input header,
 * or supply names in physical input order. Use them to address columns by name,
 * and set `mapped: true` to emit fresh objects keyed by the selected header names. Options are
 * captured when this function is called. With `reuseArrays: true`, batches and their array
 * rows are borrowed until the next iteration. Copy a row with `row.slice()` to retain it.
 *
 * @typeParam THeaders - Names supplied by the caller, or `true` to read them from input.
 * @typeParam TColumns - Header names to emit in projection order.
 * @typeParam TMapped - Whether to emit objects keyed by header name.
 * @param path - A filesystem path or async iterable of byte chunks.
 * @param options - Input, projection, filter, and validation settings.
 * @returns An async generator of row batches in file order.
 * @throws {Error} At invocation for invalid named options, or during iteration when reading or parsing fails.
 */
export function rows<
  const THeaders extends CsvHeaderSource,
  const TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[],
  const TMapped extends boolean | undefined = undefined,
>(
  path: CsvInput,
  options: CsvRequiredNamedRowsOptions<THeaders, TColumns, TMapped, 'columns' | 'mapped'>,
): AsyncGenerator<CsvNamedRowsBatch<THeaders, TColumns, TMapped>, void>;
/** Stream row batches with a required projection by header name. Array rows follow the requested column order. */
export function rows<
  const THeaders extends CsvHeaderSource,
  const TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[],
  const TMapped extends boolean | undefined = undefined,
>(
  path: CsvInput,
  options: CsvRequiredNamedRowsOptions<THeaders, TColumns, TMapped, 'columns'>,
): AsyncGenerator<CsvNamedRowsBatch<THeaders, TColumns, TMapped | undefined>, void>;
/** Stream row batches with an explicit choice of array or object output. Objects are keyed by the selected header names. */
export function rows<
  const THeaders extends CsvHeaderSource,
  const TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined = undefined,
  const TMapped extends boolean | undefined = undefined,
>(
  path: CsvInput,
  options: CsvRequiredNamedRowsOptions<THeaders, TColumns, TMapped, 'mapped'>,
): AsyncGenerator<CsvNamedRowsBatch<THeaders, TColumns | undefined, TMapped>, void>;
/** Stream row batches addressed by header name. Set `headers: true` to consume the input header, or supply names in input order. */
export function rows<
  const THeaders extends CsvHeaderSource,
  const TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined = undefined,
  const TMapped extends boolean | undefined = undefined,
>(
  path: CsvInput,
  options: CsvNamedRowsOptions<THeaders, TColumns, TMapped>,
): AsyncGenerator<CsvNamedRowsBatch<THeaders, TColumns | undefined, TMapped | undefined>, void>;
/** Stream batches of string tuples projected by zero-based input index, in the requested column order. */
export function rows<TColumns extends CsvColumns>(
  path: CsvInput,
  options: CsvProjectedRowsOptions<TColumns>,
): AsyncGenerator<CsvProjectedRow<TColumns>[], void>;
/** Stream batches of materialized string arrays from a file or byte stream, in input order. */
export function rows<TColumns extends CsvColumns | undefined = undefined>(
  path: CsvInput,
  options?: CsvRowsOptions<TColumns>,
): AsyncGenerator<CsvRow[], void>;
export function rows(
  path: CsvInput,
  options: CsvRowsOptions<CsvColumns | undefined> | CsvNamedRowsOptions<CsvHeaderSource> = {},
): AsyncGenerator<(CsvRow | CsvMappedRow)[], void> {
  if (options.mapped !== undefined && typeof options.mapped !== 'boolean') {
    throw new TypeError('mapped must be a boolean');
  }
  if (options.mapped === true && options.headers === undefined) {
    throw new TypeError('mapped rows require headers');
  }
  const maxBatchRows = options.maxBatchRows;
  if (maxBatchRows !== undefined) {
    if (!Number.isSafeInteger(maxBatchRows) || maxBatchRows < 1) {
      throw new RangeError('maxBatchRows must be a positive safe integer');
    }
    if (options.reuseArrays === true) {
      throw new TypeError('maxBatchRows requires owned rows');
    }
  }
  return options.headers === undefined ? iterateRows(path, snapshotCsvOptions(options)) : rowsWithHeaders(path, options);
}

type NamedRowsBindings = Pick<CsvNamedRowsOptions<CsvHeaderSource>, 'columns' | 'mapped' | 'where' | 'transform'>;

function rowsWithHeaders(path: CsvInput, supplied: CsvNamedRowsOptions<CsvHeaderSource>): AsyncGenerator<CsvRow[] | CsvMappedRow[], void> {
  const { headers, columns, mapped, where, transform, ...fileOptions } = supplied;
  if (mapped === true && fileOptions.reuseArrays === true) {
    throw new TypeError('reuseArrays requires array rows');
  }
  if (columns !== undefined && !Array.isArray(columns)) {
    throw new TypeError('columns must be an array of header names');
  }
  if (columns !== undefined && columns.length > MAX_PROJECTION_LENGTH) {
    throw new RangeError(`selected column count out of range: ${columns.length}`);
  }
  const selected = columns === undefined ? undefined : [...columns];
  if (selected !== undefined && new Set(selected).size !== selected.length) {
    throw new RangeError('selected header names must be unique');
  }

  if (headers === true) {
    const options = snapshotCsvOptions({
      ...fileOptions,
      where: typeof where === 'function' ? undefined : where,
      transform: typeof transform === 'function' ? undefined : transform,
    });
    return iterateRowsWithReadHeader(path, options, {
      columns: selected,
      mapped,
      where: typeof where === 'function' ? where : options.where,
      transform: typeof transform === 'function' ? transform : options.transform,
    });
  }
  const { options, layout } = bindNamedRows(fileOptions, headers, { columns: selected, mapped, where, transform });
  return layout === undefined ? iterateRows(path, options) : iterateRows(path, options, undefined, layout);
}

function bindNamedRows(
  fileOptions: CsvRowsOptions<CsvColumns | undefined>,
  names: readonly string[],
  { columns: selected, mapped, where, transform }: NamedRowsBindings,
): { options: CsvRowsOptions<CsvColumns | undefined>; layout?: MappedRowLayout; } {
  const resolve = headerIndexes(names);
  const physicalColumns = selected?.map(resolve);
  const keys = mapped === true ? selected ?? [...names] : undefined;
  const namedColumn = (name: string) => column(resolve(name));
  const filter = bindNamedFilter(where, namedColumn);
  const transforms = typeof transform === 'function' ? transform(namedColumn) : transform;
  if (typeof transform === 'function' && transforms === undefined) {
    throw new TypeError('transform callback must return an array of column transforms');
  }
  const options = snapshotCsvOptions({
    ...fileOptions,
    columns: physicalColumns,
    where: filter,
    transform: transforms,
  });
  if (keys === undefined) {
    return { options };
  }
  // Define __proto__ as an own key before assigning any field to it.
  const template = keys.includes('__proto__') ? Object.fromEntries(keys.map((name) => [name, ''])) : undefined;
  return { options, layout: { keys, template } };
}

function headerIndexes(names: readonly string[]): (name: string) => number {
  if (!Array.isArray(names)) {
    throw new TypeError('headers must be an array of strings or true');
  }
  if (names.length > MAX_COLUMN_INDEX + 1) {
    throw new RangeError(`header count out of range: ${names.length}`);
  }
  const indexes = new Map<string, number>();
  for (const [index, name,] of names.entries()) {
    if (typeof name !== 'string') {
      throw new TypeError(`header at index ${index} must be a string`);
    }
    if (indexes.has(name)) {
      throw new RangeError(`duplicate header: ${JSON.stringify(name)}`);
    }
    indexes.set(name, index);
  }
  return (name) => {
    if (typeof name !== 'string') {
      throw new TypeError('column name must be a string');
    }
    const index = indexes.get(name);
    if (index === undefined) {
      throw new RangeError(`unknown header: ${JSON.stringify(name)}`);
    }
    return index;
  };
}

function bindNamedFilter(
  where: CsvNamedCountOptions['where'],
  namedColumn: (name: string) => ReturnType<typeof column>,
): CsvFilter | undefined {
  if (typeof where !== 'function') {
    return where;
  }
  const filter = where(namedColumn);
  if (filter === undefined) {
    throw new TypeError('where callback must return a filter');
  }
  return filter;
}

async function prepareInputWithReadHeader(
  path: CsvInput,
  options: CsvRowsOptions<CsvColumns | undefined> | CsvCountOptions,
  mode: 'read-ahead' | 'count',
  resources: AsyncDisposableStack,
): Promise<{ readonly input: CsvFileInput; readonly names: CsvRow; readonly skipRows: number; }> {
  validateRowSelection(options);
  const input = resources.use(await prepareCsvFileInput(path, options, mode));
  const { names, record } = await input.readPrefix((next) =>
    readCsvHeader(next, toParserOptions(options, input.parserEncoding, input.delimiter))
  );
  return { input, names, skipRows: Math.max(record, options.skipRows ?? 0) };
}

async function* iterateRowsWithReadHeader(
  path: CsvInput,
  fileOptions: CsvRowsOptions<CsvColumns | undefined>,
  bindings: NamedRowsBindings,
): AsyncGenerator<CsvRow[] | CsvMappedRow[], void> {
  await using resources = new AsyncDisposableStack();
  const { input, names, skipRows } = await prepareInputWithReadHeader(path, fileOptions, 'read-ahead', resources);
  const { options, layout } = bindNamedRows({ ...fileOptions, skipRows }, names, bindings);
  const filters = toNativeFilters(options.where);
  if (options.limit === 0) {
    strictSchemaValidator(options)?.finish(1);
    return;
  }
  yield* iteratePreparedRows(input, options, filters, layout);
}

export function iterateRows(
  path: CsvInput,
  options: CsvRowsOptions<CsvColumns | undefined>,
  probeFormat?: CsvFileProbe,
): AsyncGenerator<CsvRow[], void>;
export function iterateRows(
  path: CsvInput,
  options: CsvRowsOptions<CsvColumns | undefined>,
  probeFormat: CsvFileProbe | undefined,
  layout: MappedRowLayout,
): AsyncGenerator<CsvMappedRow[], void>;
export async function* iterateRows(
  path: CsvInput,
  options: CsvRowsOptions<CsvColumns | undefined>,
  probeFormat?: CsvFileProbe,
  layout?: MappedRowLayout,
): AsyncGenerator<CsvRow[] | CsvMappedRow[], void> {
  const filters = toNativeFilters(options.where);
  await using input = await prepareCsvFileInput(path, options, 'read-ahead', probeFormat);
  yield* iteratePreparedRows(input, options, filters, layout);
}

async function* iteratePreparedRows(
  input: CsvFileInput,
  options: CsvRowsOptions<CsvColumns | undefined>,
  filters: readonly CsvNativeFilterProgramEntry[] | undefined,
  layout?: MappedRowLayout,
): AsyncGenerator<CsvRow[] | CsvMappedRow[], void> {
  const columns = options.columns;
  const projected = filters !== undefined || columns !== undefined;
  const reusableRows: CsvRow[] | undefined = options.reuseArrays === true ? [] : undefined;
  const transforms = options.transform;
  if (
    input.parserEncoding === 'latin1' && options.quote !== false && options.recordDelimiter === undefined
    && (!transforms?.length || (options.strict !== true && options.maxRecordBytes === undefined
      && canUseFilteredLatin1Cleanup(columns, filters, transforms)))
  ) {
    validateRowSelection(options);
    const fixedColumns = normalizeFixedColumnsCount(options.fixedColumns, 'fixed column count');
    const createParser = latin1RowsParser(fixedColumns, Boolean(transforms?.length));
    if (layout === undefined) {
      yield* latin1Rows(input, input.delimiter, columns, filters, createParser, reusableRows, options);
    } else {
      yield* latin1Rows(input, input.delimiter, columns, filters, createParser, layout, options);
    }
    return;
  }
  const parserOptions = toParserOptions(options, input.parserEncoding, input.delimiter);
  const canPipeline = input.parserEncoding === 'utf8' && input.canParseAhead !== undefined;
  using parser = createPreparedParser(
    parserOptions,
    projected ? columns : undefined,
    filters,
    transforms,
    canPipeline ? 'pipelined-rows' : 'rows',
  );
  const batches = canPipeline ? parseUtf8RowBatches(input, parser, options.limit) : parseFileChunks(input, parser, options.limit);
  const maxBatchRows = options.maxBatchRows;
  for await (const batch of batches) {
    let rows: CsvRow[] | CsvMappedRow[];
    {
      using nativeBatch = batch;
      if (maxBatchRows !== undefined && input.parserEncoding === 'utf8' && nativeBatch.rowCount > maxBatchRows) {
        yield* nativeBatch[utf8BatchSlices](maxBatchRows, layout);
        continue;
      }
      rows = layout === undefined ? nativeBatch.rowsInto(reusableRows ?? []) : nativeBatch[mappedBatchRows](layout, 'utf8');
    }
    if (maxBatchRows !== undefined && rows.length > maxBatchRows) {
      yield* sliceRowBatch(rows, maxBatchRows);
    } else {
      yield rows;
    }
  }
}

type BatchOptions = CsvBatchesOptions | CsvRawRecordBatchesOptions;

/**
 * Stream disposable batches of original decompressed record bytes.
 *
 * Raw-record output uses the literal LF dialect. Filters address physical input indexes.
 * Options are captured at invocation time.
 * Use `for await (using batch of csv.batches(...))` to close each batch at the end of its iteration.
 *
 * @param path - A filesystem path or async iterable of byte chunks.
 * @param options - Input and parser options.
 * @returns An async generator of disposable native batches.
 * @throws {Error} During iteration when reading, parsing, or validation fails.
 */
export function batches(path: CsvInput, options: CsvRawRecordBatchesOptions): AsyncGenerator<NativeCsvRawRecordBatch, void>;
/** Stream disposable native field batches with row views, byte ranges, and column data. Close each batch after use. */
export function batches(path: CsvInput, options?: CsvBatchesOptions): AsyncGenerator<NativeCsvBatch, void>;
/** Stream disposable batches of parsed fields or original record bytes, depending on `output`. */
export function batches(path: CsvInput, options: BatchOptions): AsyncGenerator<NativeCsvBatch | NativeCsvRawRecordBatch, void>;
export function batches(path: CsvInput, options: BatchOptions = {}): AsyncGenerator<NativeCsvBatch | NativeCsvRawRecordBatch, void> {
  return iterateBatches(path, snapshotCsvOptions(options));
}

async function* iterateBatches(path: CsvInput, options: BatchOptions): AsyncGenerator<NativeCsvBatch | NativeCsvRawRecordBatch, void> {
  const filters = toNativeFilters(options.where);
  const { columns, encoding: requestedEncoding, strict, transform } = options;
  if (options.output === 'raw-records') {
    if (options.quote !== false || options.recordDelimiter !== '\n') {
      throw new TypeError('raw-records output requires quote: false and recordDelimiter: LF');
    }
    if (columns !== undefined || transform !== undefined || strict === true) {
      throw new TypeError('raw-records output does not support projection, transforms, or strict CSV validation');
    }
    const encoding = requestedEncoding === 'auto' ? undefined : resolveInputEncoding(requestedEncoding);
    if (typeof encoding !== 'string') {
      throw new TypeError('raw-records output requires a native UTF-8 or Latin-1 encoding');
    }
    await using input = await prepareCsvFileInput(path, { ...options, encoding }, 'raw-records');
    yield* parseRawRecordChunks(input, toParserOptions(options, input.parserEncoding, input.delimiter), filters);
    return;
  }
  if (options.output !== undefined && options.output !== 'fields') {
    throw new TypeError('output must be fields or raw-records');
  }
  await using input = await prepareCsvFileInput(path, options, 'batches');
  using parser = createPreparedParser(toParserOptions(options, input.parserEncoding, input.delimiter), columns, filters, options.transform);
  yield* parseFileChunks(input, parser, options.limit);
}

/**
 * Count CSV records with optional predicates addressed by header name.
 *
 * Filters created with `csv.column()` and composed with `csv.all()`, `csv.any()`, or `csv.not()`
 * are evaluated by native fast paths. The input may be compressed or use automatic delimiter
 * detection. With `headers: true`, the input header is consumed before counting data.
 *
 * @param path - A filesystem path or async iterable of byte chunks.
 * @param suppliedOptions - Input, filter, and validation settings.
 * @returns A promise containing the record count.
 * @throws {Error} If reading, parsing, or validation fails.
 */
export function count<const THeaders extends CsvHeaderSource>(
  path: CsvInput,
  suppliedOptions: CsvNamedCountOptions<THeaders>,
): Promise<number>;
/** Count CSV records without materializing rows. Filters address zero-based input columns. */
export function count(path: CsvInput, suppliedOptions?: CsvCountOptions): Promise<number>;
export async function count(path: CsvInput, suppliedOptions: CsvCountOptions | CsvNamedCountOptions = {}): Promise<number> {
  if (suppliedOptions.headers === true) {
    const { headers: _headers, where, ...fileOptions } = suppliedOptions;
    const options = snapshotCsvOptions({ ...fileOptions, where: typeof where === 'function' ? undefined : where });
    await using resources = new AsyncDisposableStack();
    const { input, names, skipRows } = await prepareInputWithReadHeader(path, options, 'count', resources);
    const resolve = headerIndexes(names);
    const filter = bindNamedFilter(where, (name) => column(resolve(name)));
    const filters = toNativeFilters(filter);
    if (options.limit === 0) {
      normalizeColumns(options.columns);
      strictSchemaValidator(options)?.finish(1);
      return 0;
    }
    return await countFileChunks(input, toParserOptions({ ...options, skipRows }, input.parserEncoding, input.delimiter), filters);
  }
  let options: CsvCountOptions;
  if (suppliedOptions.headers === undefined) {
    options = snapshotCsvOptions(suppliedOptions);
  } else {
    const { headers, where, ...fileOptions } = suppliedOptions;
    const resolve = headerIndexes(headers);
    options = snapshotCsvOptions({ ...fileOptions, where: bindNamedFilter(where, (name) => column(resolve(name))) });
  }
  const filters = toNativeFilters(options.where);
  await using input = await prepareCsvFileInput(path, options, 'count');
  return await countFileChunks(input, toParserOptions(options, input.parserEncoding, input.delimiter), filters);
}

/**
 * Find byte offsets that divide a CSV file only at record boundaries.
 *
 * The returned array contains shard start offsets followed by the terminal file boundary. Quoted
 * fields and embedded newlines are respected. The operation scans original UTF-8 or Latin-1
 * bytes in an uncompressed file and detects the delimiter by default.
 *
 * @param path - Path to the uncompressed CSV file.
 * @param shardCount - Desired number of partitions; the result may contain fewer non-empty shards.
 * @param suppliedOptions - File parser options, including an optional delimiter override.
 * @returns Monotonically increasing byte offsets, including `0` and the file-length boundary.
 * @throws {RangeError} If `shardCount` is not a positive safe integer.
 * @throws {Error} If the scan fails, the encoding requires transcoding, or the delimiter cannot be resolved.
 */
function findCsvSafeSplitOffsets(path: string, shardCount: number, suppliedOptions: CsvShardingOptions = {}): number[] {
  const options = snapshotCsvOptions(suppliedOptions);
  const encoding = shardingEncoding(options, 'CSV split offset scanning');
  return findCsvSafeSplitOffsetsNative(path, shardCount, options.delimiter, encoding);
}

/**
 * Find non-empty CSV byte ranges that begin and end at record boundaries.
 *
 * Shards use inclusive `start` and `end` offsets and never split quoted fields or embedded
 * newlines. A small file can produce fewer non-empty shards than requested. The operation
 * requires original UTF-8 or Latin-1 bytes in an uncompressed file and detects the delimiter by default.
 *
 * @param path - Path to the uncompressed CSV file.
 * @param shardCount - Desired number of partitions; the result may contain fewer shards.
 * @param suppliedOptions - File parser options, including an optional delimiter override.
 * @returns Non-empty, ordered byte ranges with inclusive endpoints.
 * @throws {RangeError} If `shardCount` is not a positive safe integer.
 * @throws {Error} If the scan fails, the encoding requires transcoding, or the delimiter cannot be resolved.
 */
function findCsvSafeShards(path: string, shardCount: number, suppliedOptions: CsvShardingOptions = {}): CsvShard[] {
  const options = snapshotCsvOptions(suppliedOptions);
  const encoding = shardingEncoding(options, 'CSV shard scanning');
  return findCsvSafeShardsNative(path, shardCount, options.delimiter, encoding);
}

function shardingEncoding(options: CsvShardingOptions, operation: string): 'utf8' | 'latin1' {
  rejectCompressedSharding(options, operation);
  if (('quote' in options && options.quote === false) || ('recordDelimiter' in options && options.recordDelimiter !== undefined)) {
    throw new Error(`${operation} requires the default quote and record delimiter settings`);
  }
  const encoding = resolveInputEncoding(options.encoding);
  if (typeof encoding !== 'string') {
    throw new Error(`${operation} requires a native UTF-8 or Latin-1 encoding because offsets refer to the source file`);
  }
  return encoding;
}

/**
 * The package's file-oriented API namespace.
 *
 * The namespace combines materialization, counting, filtering, native batches, and
 * record-safe sharding helpers in one discoverable object.
 */
export const csv = {
  /** Build a reusable field transform, then bind it to physical input columns with `on()`. */
  transform,
  /**
   * Combine one or more filters with logical AND semantics.
   * @param first - First filter in the group.
   * @param rest - Additional filters that must match.
   * @returns An immutable conjunction filter.
   */
  all,
  /**
   * Combine one or more filters with logical OR semantics.
   * @param first - First filter in the group.
   * @param rest - Additional filters, any one of which may match.
   * @returns An immutable disjunction filter.
   */
  any,
  /**
   * Select a zero-based physical CSV column for building filters and transforms.
   * @param columnIndex - Column index from 0 through 2024.
   * @returns An immutable column builder.
   */
  column,
  /**
   * Negate a filter while preserving missing-column unknown semantics.
   * @param filter - Filter created by this API.
   * @returns An immutable negation filter.
   */
  not,
  /**
   * Validate and brand a JavaScript regular expression for native matching.
   * @param pattern - Expression using the supported RE2-compatible syntax and flags.
   * @returns An immutable `CsvRegex` descriptor for low-level filter values.
   */
  re,
  /**
   * Parse one in-memory buffer into materialized rows.
   * Supply uncompressed bytes. The delimiter is detected by default.
   * @param buffer - CSV bytes in a typed array or `DataView`.
   * @param suppliedOptions - In-memory parser and projection options.
   * @returns A promise containing materialized rows in input order.
   * @example
   * ```ts
   * import { csv } from '@konstit/csv';
   * const rows = await csv.parse(Buffer.from('1,Ada\n2,Grace\n'), { columns: [1] });
   * // [['Ada'], ['Grace']]
   * ```
   */
  parse,
  /**
   * Stream materialized row batches from a CSV file.
   * Options are captured at invocation. Batches are yielded in file order.
   * Set `headers: true` to read and consume the input header. Supply header names
   * in physical order when the schema is already known. Use `mapped: true` for objects.
   * @param path - A filesystem path or a single-pass source of CSV byte chunks.
   * @param options - File, projection, filter, and validation settings.
   * @returns An async generator of row batches.
   * @example
   * ```ts
   * import { csv } from '@konstit/csv';
   * for await (const rows of csv.rows('data.csv', { columns: [0, 2], delimiter: ';' })) {
   *   for (const row of rows) console.log(row);
   * }
   * ```
   */
  rows,
  /**
   * Stream disposable native-backed batches.
   * By default, columns select stored fields in output order. Use `output: 'raw-records'`
   * to access original decompressed records in the literal LF dialect.
   * Filters address the input record.
   * Close each yielded batch, or use `for await (using batch of ...)`.
   * @param path - A filesystem path or a single-pass source of CSV byte chunks.
   * @param options - File and parser options.
   * @returns An async generator of disposable native batches.
   */
  batches,
  /**
   * Count CSV records without materializing them.
   * Counting supports compression and automatic encoding and delimiter detection.
   * Use `headers` to build filters by column name. With `headers: true` the header is consumed before counting data.
   * Strict validation checks physical records before applying filters.
   * @param path - A filesystem path or a single-pass source of CSV byte chunks.
   * @param suppliedOptions - File, filter, and validation settings.
   * @returns A promise containing the record count.
   * @example
   * ```ts
   * import { csv } from '@konstit/csv';
   * const activeRows = await csv.count('data.csv', { where: csv.column(2).equals('active') });
   * ```
   */
  count,
  /**
   * Find record-safe byte offsets, including the terminal file boundary.
   * The delimiter is detected from a prefix of the uncompressed file by default.
   * @param path - Path to an uncompressed CSV file.
   * @param shardCount - Desired number of partitions.
   * @param suppliedOptions - Sharding options, including an optional delimiter override.
   * @returns Monotonically increasing byte offsets.
   */
  findCsvSafeSplitOffsets,
  /**
   * Find non-empty record-safe byte ranges for independent processing.
   * Ranges use inclusive `start` and `end` offsets and may be fewer than requested.
   * @param path - Path to an uncompressed CSV file.
   * @param shardCount - Desired number of partitions.
   * @param suppliedOptions - Sharding options, including an optional delimiter override.
   * @returns Ordered, non-empty CSV byte ranges.
   */
  findCsvSafeShards,
};

function toParserOptions(
  options: CsvApiFileOptions,
  encoding: CsvParserOptions['encoding'],
  delimiter: CsvParserOptions['delimiter'] = options.delimiter,
): CsvParserOptions {
  return {
    delimiter,
    encoding,
    quote: options.quote,
    recordDelimiter: options.recordDelimiter,
    strict: options.strict,
    columns: options.columns,
    fixedColumns: options.fixedColumns,
    maxRecordBytes: options.maxRecordBytes,
    skipRows: options.skipRows,
    skipEmptyLines: options.skipEmptyLines,
    limit: options.limit,
    expectedHeaders: options.expectedHeaders,
    requireHeader: options.requireHeader,
    minDataRows: options.minDataRows,
  };
}

function consumeBatchRows(
  nativeBatch: NativeCsvBatch,
): CsvRow[] {
  using batch = nativeBatch;
  return batch.rows();
}

function toNativeFilters(where: CsvFilter | undefined): readonly CsvNativeFilterProgramEntry[] | undefined {
  return nativeFilterProgramFor(where);
}
