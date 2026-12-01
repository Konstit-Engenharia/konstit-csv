import { NativeCsvBatch } from './batches.js';
import {
  native,
  type NativePointer,
  u64ToSafeNumber,
} from './native.js';
import type { CsvParserOptions } from './types.js';

type StrictSchemaOptions = Pick<CsvParserOptions, 'strict' | 'expectedHeaders' | 'requireHeader' | 'minDataRows'>;

export class CsvStrictSchemaValidator {
  readonly #expectedHeaders: readonly string[] | undefined;
  readonly #requireHeader: boolean;
  readonly #minDataRows: number | undefined;

  constructor(options: StrictSchemaOptions) {
    const min = options.minDataRows;
    if (min !== undefined && (!Number.isSafeInteger(min) || min < 0)) {
      throw new RangeError(`minDataRows must be a non-negative safe integer: ${String(min)}`);
    }
    this.#minDataRows = min;
    this.#expectedHeaders = options.expectedHeaders?.slice();
    this.#requireHeader = options.requireHeader === true || this.#expectedHeaders !== undefined;
  }

  validateNative(handle: NativePointer, final: boolean, encoding: 'utf8' | 'latin1' = 'utf8'): void {
    const header = native.symbols.csv_parser_take_skipped_header(handle);
    if (header !== null) {
      using first = new NativeCsvBatch(header);
      const record = u64ToSafeNumber(native.symbols.csv_parser_header_record(handle), 'CSV header record number');
      this.validateHeader(first, record, encoding);
    }
    if (final) {
      this.finish(u64ToSafeNumber(native.symbols.csv_parser_schema_rows(handle), 'CSV schema row count'));
    }
  }

  validateHeader(batch: NativeCsvBatch, record: number, encoding: 'utf8' | 'latin1' = 'utf8'): void {
    const expected = this.#expectedHeaders;
    if (expected === undefined) {
      return;
    }
    const width = batch.rowFieldCount(0);
    if (width !== expected.length) {
      const field = Math.min(width, expected.length) + 1;
      throw new Error(
        `strict CSV schema error: expected ${expected.length} header field(s), got ${width} at record ${record}, field ${field}`,
      );
    }
    for (const [column, value,] of expected.entries()) {
      const actual = encoding === 'latin1' ? batch.fieldBuffer(0, column)?.toString('latin1') ?? null : batch.fieldString(0, column);
      if (value !== actual) {
        throw new Error(
          `strict CSV schema error: header mismatch at column ${column}: expected ${JSON.stringify(value)}, got ${
            JSON.stringify(actual)
          } at record ${record}, field ${column + 1}`,
        );
      }
    }
  }

  finish(records: number): void {
    if (records === 0 && this.#requireHeader) {
      throw new Error('strict CSV schema error: missing header row');
    }
    const dataRows = Math.max(0, records - 1);
    if (this.#minDataRows !== undefined && dataRows < this.#minDataRows) {
      throw new Error(`strict CSV schema error: expected at least ${this.#minDataRows} data row(s), got ${dataRows}`);
    }
  }
}

export function strictSchemaValidator(options: StrictSchemaOptions): CsvStrictSchemaValidator | undefined {
  if (options.strict && (options.expectedHeaders !== undefined || options.requireHeader || options.minDataRows !== undefined)) {
    return new CsvStrictSchemaValidator(options);
  }
  return undefined;
}
