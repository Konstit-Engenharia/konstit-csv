import { CString } from 'bun:ffi';
import { isAscii } from 'node:buffer';
import { BatchPipeline } from './batch-pipeline.js';
import {
  mappedBatchRows,
  type MappedRowLayout,
  NativeCsvBatch,
  recycleBatch,
} from './batches.js';
import type { CsvFileInput } from './file-stream.js';
import {
  copyLatin1Range,
  decodeMaterializedField,
  latin1Pair,
  prepareRow,
  RowStorage,
  sliceRowBatch,
} from './materialize-field.js';
import {
  EMPTY_BUFFER,
  native,
  type NativePointer,
  requirePtr,
  toArrayBuffer,
  u64ToSafeNumber,
} from './native.js';
import {
  delimiterByte,
  normalizeChunk,
} from './normalize.js';
import {
  nativeCsvParserFinalizer,
  prepareNativeParser,
  prepareNativeValidation,
  setRowSelection,
} from './parser.js';
import { strictSchemaValidator } from './strict-schema.js';
import {
  hasLatin1SpanTransforms,
  prepareTransforms,
} from './transforms.js';
import type {
  CsvColumns,
  CsvDelimiter,
  CsvMappedRow,
  CsvNativeFilterProgramEntry,
  CsvParserOptions,
  CsvRow,
  CsvTransform,
  CsvTransformOptions,
} from './types.js';

// Bound the backing string retained by a single sliced field.
const WINDOW_BYTES = 1024;
const MAX_FIELD_BYTES_FOR_WINDOW_REFILL = 64;
const MAX_CSTRING_FIELD_BYTES = 24;

type Latin1RowsOptions =
  & Pick<
    CsvParserOptions,
    'limit' | 'skipRows' | 'skipEmptyLines' | 'strict' | 'maxRecordBytes' | 'expectedHeaders' | 'requireHeader' | 'minDataRows'
  >
  & CsvTransformOptions
  & { readonly maxBatchRows?: number; };

type Latin1RowsInput = CsvFileInput | AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

// Use the Latin-1 cleanup materializer for whole rows with conjunctive ASCII equality or inequality predicates.
export function canUseFilteredLatin1Cleanup(
  columns: CsvColumns | undefined,
  filters: readonly CsvNativeFilterProgramEntry[] | undefined,
  transforms: readonly CsvTransform[],
): boolean {
  return columns === undefined && filters !== undefined && hasLatin1SpanTransforms(transforms) && filters.every((entry) => {
    if ('operator' in entry) {
      return entry.operator === 'all';
    }
    const operand = 'value' in entry ? entry.value : 'notEquals' in entry ? entry.notEquals : undefined;
    return typeof operand === 'string' ? Buffer.byteLength(operand) === operand.length : operand !== undefined && isAscii(operand);
  });
}

// These private batches may mix quoted Latin-1 spans with packed transformed UTF-8 rows.
export function latin1Rows(
  input: Latin1RowsInput,
  delimiter: CsvDelimiter,
  columns: CsvColumns | undefined,
  filters: readonly CsvNativeFilterProgramEntry[] | undefined,
  createParser: (delimiter: number) => NativePointer | null,
  layout: MappedRowLayout,
  options?: Latin1RowsOptions,
): AsyncGenerator<CsvMappedRow[], void>;
export function latin1Rows(
  input: Latin1RowsInput,
  delimiter: CsvDelimiter,
  columns: CsvColumns | undefined,
  filters: readonly CsvNativeFilterProgramEntry[] | undefined,
  createParser: (delimiter: number) => NativePointer | null,
  reusableRows?: CsvRow[],
  options?: Latin1RowsOptions,
): AsyncGenerator<CsvRow[], void>;
export async function* latin1Rows(
  input: Latin1RowsInput,
  delimiter: CsvDelimiter,
  columns: CsvColumns | undefined,
  filters: readonly CsvNativeFilterProgramEntry[] | undefined,
  createParser: (delimiter: number) => NativePointer | null,
  output?: CsvRow[] | MappedRowLayout,
  options: Latin1RowsOptions = {},
): AsyncGenerator<CsvRow[] | CsvMappedRow[], void> {
  if (delimiter === 'auto') {
    throw new Error('automatic delimiter detection is only supported by file APIs');
  }
  const validator = strictSchemaValidator(options);
  const separator = delimiterByte(delimiter, 'latin1');
  const applyValidation = prepareNativeValidation(options);
  const parser = createParser(separator);
  if (parser === null) {
    throw new Error('failed to create native CSV parser');
  }
  // A suspended iterator can be abandoned before its finally block runs.
  const lifetime = {};
  nativeCsvParserFinalizer.register(lifetime, parser, lifetime);
  const arrayOutput = output === undefined || Array.isArray(output);
  const compactOffsets = arrayOutput && columns === undefined ? new BigUint64Array(1) : undefined;
  const maxBatchRows = options.maxBatchRows;
  let pipeline: BatchPipeline | undefined;
  const recycle = (batch: NativePointer): void => {
    if (pipeline === undefined) {
      native.symbols.csv_parser_recycle_batch(parser, batch);
    } else {
      pipeline.recycle(batch);
    }
  };
  const consume = arrayOutput
    ? (batch: NativePointer) => {
      try {
        return consumeLatin1Batch(batch, output, compactOffsets?.[0]);
      } finally {
        recycle(batch);
      }
    }
    : (batch: NativePointer) => {
      const wrapper = new NativeCsvBatch(batch);
      try {
        return wrapper[mappedBatchRows](output, 'latin1');
      } finally {
        wrapper[recycleBatch](recycle);
      }
    };
  const consumeSlices = maxBatchRows !== undefined && output === undefined && validator === undefined
    ? function*(batch: NativePointer, rowCount?: number): Generator<CsvRow[]> {
      const wrapper = new NativeCsvBatch(batch);
      try {
        const count = rowCount ?? wrapper.rowCount;
        if (count === 0) {
          return;
        }
        yield* consumeLatin1Slices(batch, count, compactOffsets?.[0], maxBatchRows, () => wrapper[recycleBatch](recycle));
      } finally {
        wrapper[recycleBatch](recycle);
      }
    }
    : undefined;
  try {
    setRowSelection(parser, options);
    applyValidation?.(parser);
    if (options.transform?.length) {
      prepareTransforms(parser, options.transform, columns);
    }
    const prepared = prepareNativeParser(parser, columns, filters);
    const validate = validator === undefined ? undefined : (final: boolean) => validator.validateNative(parser, final, 'latin1');
    const checkBatch = (result: NativePointer | null, final: boolean): NativePointer => {
      const batch = requireLatin1Batch(parser, result);
      try {
        validate?.(final);
      } catch (error) {
        native.symbols.csv_batch_destroy(batch);
        throw error;
      }
      return batch;
    };
    const writeBatch = (bytes: NodeJS.TypedArray | DataView, final: boolean): NativePointer =>
      checkBatch(
        compactOffsets === undefined
          ? prepared.writeBatch(bytes, final)
          : native.symbols.csv_parser_write_prepared_compact_batch(parser, bytes, bytes, final, compactOffsets),
        final,
      );

    let remaining = options.limit;
    if (remaining === 0 && validator === undefined) {
      return;
    }
    if (remaining !== 0) {
      const source = 'chunks' in input
        ? { file: input, cursor: input.chunks()[Symbol.asyncIterator]() }
        : { file: undefined, chunks: input };
      const chunks = source.file === undefined ? source.chunks : { [Symbol.asyncIterator]: () => source.cursor };
      let tryPipeline = source.file !== undefined;
      for await (const chunk of chunks) {
        if (tryPipeline && source.file?.canParseAhead) {
          tryPipeline = false;
          using ahead = BatchPipeline.start(parser, lifetime, compactOffsets);
          if (ahead !== undefined) {
            pipeline = ahead;
            const finishAtLimit = validate === undefined
              ? undefined
              : () => native.symbols.csv_batch_destroy(writeBatch(EMPTY_BUFFER, true));
            for await (const batch of ahead.batches(source.cursor, chunk, remaining, validate, finishAtLimit)) {
              if (consumeSlices !== undefined) {
                yield* consumeSlices(batch);
              } else {
                const rows = consume(batch);
                if (maxBatchRows !== undefined && rows.length > maxBatchRows) {
                  yield* sliceRowBatch(rows, maxBatchRows);
                } else {
                  yield rows;
                }
              }
            }
            return;
          }
        }
        const batch = writeBatch(normalizeChunk(chunk), false);
        if (consumeSlices !== undefined) {
          if (remaining === undefined) {
            yield* consumeSlices(batch);
          } else {
            let rowCount: number;
            try {
              rowCount = u64ToSafeNumber(native.symbols.csv_batch_row_count(batch), 'CSV batch row count');
            } catch (error) {
              recycle(batch);
              throw error;
            }
            remaining -= rowCount;
            yield* consumeSlices(batch, rowCount);
            if (remaining === 0) {
              return;
            }
          }
          continue;
        }
        const rows = consume(batch);
        if (rows.length === 0) {
          continue;
        }
        if (remaining !== undefined) {
          remaining -= rows.length;
        }
        // Check the schema for the consumed prefix before yielding the last batch.
        if (remaining === 0 && validator !== undefined) {
          native.symbols.csv_batch_destroy(writeBatch(EMPTY_BUFFER, true));
        }
        if (maxBatchRows !== undefined && rows.length > maxBatchRows) {
          yield* sliceRowBatch(rows, maxBatchRows);
        } else {
          yield rows;
        }
        if (remaining === 0) {
          return;
        }
      }
    }
    const batch = writeBatch(EMPTY_BUFFER, true);
    if (consumeSlices !== undefined) {
      yield* consumeSlices(batch);
    } else {
      const rows = consume(batch);
      if (maxBatchRows !== undefined && rows.length > maxBatchRows) {
        yield* sliceRowBatch(rows, maxBatchRows);
      } else if (rows.length > 0) {
        yield rows;
      }
    }
  } finally {
    nativeCsvParserFinalizer.unregister(lifetime);
    native.symbols.csv_parser_destroy(parser);
  }
}

function requireLatin1Batch(parser: NativePointer, batch: NativePointer | null): NativePointer {
  if (batch === null) {
    throw new Error(`native CSV parser failed: ${native.symbols.csv_parser_last_error(parser) ?? 'native parser error unavailable'}`);
  }
  return batch;
}

function consumeLatin1Batch(batch: NativePointer, reusableRows?: CsvRow[], compactOffsets?: bigint): CsvRow[] {
  const rowCount = u64ToSafeNumber(native.symbols.csv_batch_row_count(batch), 'CSV batch row count');
  if (rowCount === 0) {
    return [];
  }
  const totalFields = u64ToSafeNumber(native.symbols.csv_batch_total_fields(batch), 'CSV batch field count');
  const dataLength = u64ToSafeNumber(native.symbols.csv_batch_data_len(batch), 'CSV batch data length');
  const dataPointer = dataLength === 0 ? null : requirePtr(native.symbols.csv_batch_data_ptr(batch));
  const bytes = dataPointer === null
    ? Buffer.alloc(0)
    : Buffer.from(toArrayBuffer(dataPointer, 0, dataLength));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rowOffsets = new Uint32Array(
    toArrayBuffer(requirePtr(native.symbols.csv_batch_row_offsets_ptr(batch)), 0, (rowCount + 1) * 8),
  );
  const compact = compactOffsets !== undefined && compactOffsets !== 0n;
  const offsetWords = compact ? 1 : 2;
  const offsetPointer = compact ? compactOffsets : requirePtr(native.symbols.csv_batch_field_offsets_ptr(batch));
  const fieldOffsets = new Uint32Array(toArrayBuffer(offsetPointer, 0, (totalFields + 1) * offsetWords * 4));
  const flags = native.symbols.csv_batch_quoted_rows_ptr(batch);
  const quotedRows = flags === null ? undefined : new Uint8Array(toArrayBuffer(flags, 0, rowCount));
  // oxlint-disable-next-line unicorn/no-new-array -- Allocate the batch at its final row count.
  const rows = reusableRows ?? new Array<CsvRow>(rowCount);
  if (reusableRows !== undefined) {
    reusableRows.length = rowCount;
  }
  let fieldIndex = checkedOffset(rowOffsets, 0, totalFields);
  let start = checkedOffset(fieldOffsets, fieldIndex, dataLength, offsetWords);
  let windowStart = 0;
  let text = '';
  for (let rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
    const fieldEnd = checkedOffset(rowOffsets, rowIndex + 1, totalFields);
    const storage = quotedRows?.[rowIndex] ?? 0;
    const width = fieldEnd - fieldIndex;
    const existing = reusableRows?.[rowIndex];
    const row = existing === undefined ? prepareRow(undefined, width) : existing;
    if (row.length !== width) {
      row.length = width;
    }
    if (storage === RowStorage.PackedUtf8) {
      for (let column = 0; column < width; ++column) {
        const end = checkedOffset(fieldOffsets, ++fieldIndex, dataLength, offsetWords);
        if (end < start) {
          throw new RangeError('CSV field span exceeds its backing range');
        }
        const length = end - start;
        row[column] = dataPointer !== null && length >= 3 && length <= MAX_CSTRING_FIELD_BYTES
          ? new CString(dataPointer, start, length)
          : decodeMaterializedField(bytes, start, end, 'utf8');
        start = end;
      }
      if (existing === undefined) {
        rows[rowIndex] = row;
      }
      continue;
    }
    // A quoted span includes its opening quote, closing quote and terminator.
    const leading = storage === RowStorage.QuotedSpan ? 1 : 0;
    const padding = leading * 3;
    for (let column = 0; column < width; ++column) {
      const end = checkedOffset(fieldOffsets, ++fieldIndex, dataLength, offsetWords);
      const payload = start + leading;
      const length = end - start - padding;
      start = end;
      switch (length) {
        case 0:
          row[column] = '';
          break;
        case 1:
          row[column] = String.fromCharCode(view.getUint8(payload));
          break;
        case 2:
          row[column] = latin1Pair(view.getUint16(payload, true));
          break;
        default: {
          if (length < 0) {
            throw new RangeError('CSV field span exceeds its backing range');
          }
          // Latin-1 has one string code unit per byte, including bytes above 0x7f.
          const relative = payload - windowStart;
          if (length > MAX_FIELD_BYTES_FOR_WINDOW_REFILL) {
            // Long fields reuse decoded bytes when available and take an exact copy on a miss.
            row[column] = relative + length <= text.length
              ? text.slice(relative, relative + length)
              : copyLatin1Range(bytes, payload, payload + length);
            break;
          }
          if (relative + length <= text.length) {
            row[column] = text.slice(relative, relative + length);
          } else {
            windowStart = payload;
            text = copyLatin1Range(bytes, payload, Math.min(payload + WINDOW_BYTES, dataLength));
            row[column] = text.slice(0, length);
          }
        }
      }
    }
    if (existing === undefined) {
      rows[rowIndex] = row;
    }
  }
  return rows;
}

// Keep one decode window and the native views across all slices of the batch.
function* consumeLatin1Slices(
  batch: NativePointer,
  rowCount: number,
  compactOffsets: bigint | undefined,
  yieldRows: number,
  release: () => void,
): Generator<CsvRow[], void> {
  const totalFields = u64ToSafeNumber(native.symbols.csv_batch_total_fields(batch), 'CSV batch field count');
  const dataLength = u64ToSafeNumber(native.symbols.csv_batch_data_len(batch), 'CSV batch data length');
  const dataPointer = dataLength === 0 ? null : requirePtr(native.symbols.csv_batch_data_ptr(batch));
  const bytes = dataPointer === null
    ? Buffer.alloc(0)
    : Buffer.from(toArrayBuffer(dataPointer, 0, dataLength));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rowOffsets = new Uint32Array(
    toArrayBuffer(requirePtr(native.symbols.csv_batch_row_offsets_ptr(batch)), 0, (rowCount + 1) * 8),
  );
  const compact = compactOffsets !== undefined && compactOffsets !== 0n;
  const offsetWords = compact ? 1 : 2;
  const offsetPointer = compact ? compactOffsets : requirePtr(native.symbols.csv_batch_field_offsets_ptr(batch));
  const fieldOffsets = new Uint32Array(toArrayBuffer(offsetPointer, 0, (totalFields + 1) * offsetWords * 4));
  const flags = native.symbols.csv_batch_quoted_rows_ptr(batch);
  const quotedRows = flags === null ? undefined : new Uint8Array(toArrayBuffer(flags, 0, rowCount));
  let fieldIndex = checkedOffset(rowOffsets, 0, totalFields);
  let start = checkedOffset(fieldOffsets, fieldIndex, dataLength, offsetWords);
  let windowStart = 0;
  let text = '';
  for (let first = 0; first < rowCount; first += yieldRows) {
    const stop = Math.min(first + yieldRows, rowCount);
    // oxlint-disable-next-line unicorn/no-new-array -- Allocate the exact slice size.
    const rows = new Array<CsvRow>(stop - first);
    for (let rowIndex = first; rowIndex < stop; ++rowIndex) {
      const fieldEnd = checkedOffset(rowOffsets, rowIndex + 1, totalFields);
      const storage = quotedRows?.[rowIndex] ?? 0;
      const width = fieldEnd - fieldIndex;
      const row = prepareRow(undefined, width);
      if (storage === RowStorage.PackedUtf8) {
        for (let column = 0; column < width; ++column) {
          const end = checkedOffset(fieldOffsets, ++fieldIndex, dataLength, offsetWords);
          if (end < start) {
            throw new RangeError('CSV field span exceeds its backing range');
          }
          const length = end - start;
          row[column] = dataPointer !== null && length >= 3 && length <= MAX_CSTRING_FIELD_BYTES
            ? new CString(dataPointer, start, length)
            : decodeMaterializedField(bytes, start, end, 'utf8');
          start = end;
        }
        rows[rowIndex - first] = row;
        continue;
      }
      // A quoted span includes its opening quote, closing quote and terminator.
      const leading = storage === RowStorage.QuotedSpan ? 1 : 0;
      const padding = leading * 3;
      for (let column = 0; column < width; ++column) {
        const end = checkedOffset(fieldOffsets, ++fieldIndex, dataLength, offsetWords);
        const payload = start + leading;
        const length = end - start - padding;
        start = end;
        switch (length) {
          case 0:
            row[column] = '';
            break;
          case 1:
            row[column] = String.fromCharCode(view.getUint8(payload));
            break;
          case 2:
            row[column] = latin1Pair(view.getUint16(payload, true));
            break;
          default: {
            if (length < 0) {
              throw new RangeError('CSV field span exceeds its backing range');
            }
            // Latin-1 has one string code unit per byte, including bytes above 0x7f.
            const relative = payload - windowStart;
            if (length > MAX_FIELD_BYTES_FOR_WINDOW_REFILL) {
              // Long fields reuse decoded bytes when available and take an exact copy on a miss.
              row[column] = relative + length <= text.length
                ? text.slice(relative, relative + length)
                : copyLatin1Range(bytes, payload, payload + length);
              break;
            }
            if (relative + length <= text.length) {
              row[column] = text.slice(relative, relative + length);
            } else {
              windowStart = payload;
              text = copyLatin1Range(bytes, payload, Math.min(payload + WINDOW_BYTES, dataLength));
              row[column] = text.slice(0, length);
            }
          }
        }
      }
      rows[rowIndex - first] = row;
    }
    if (stop === rowCount) {
      release();
    }
    yield rows;
  }
}

export function checkedOffset(words: Uint32Array, index: number, upperBound: number, wordsPerOffset: 1 | 2 = 2): number {
  // Offsets are little-endian. Read the high word only for a wide table.
  const word = index * wordsPerOffset;
  const low = words[word];
  const high = wordsPerOffset === 1 ? 0 : words[word + 1];
  if (low !== undefined && high === 0 && low <= upperBound) {
    return low;
  }
  return checkedWideOffset(low, high, upperBound);
}

function checkedWideOffset(low: number | undefined, high: number | undefined, upperBound: number): number {
  if (low === undefined || high === undefined || high > 0x1f_ffff) {
    throw new RangeError('CSV batch offset out of range');
  }
  const offset = low + high * 0x1_0000_0000;
  if (offset > upperBound) {
    throw new RangeError('CSV batch offset exceeds backing storage');
  }
  return offset;
}
