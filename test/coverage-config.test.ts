import {
  describe,
  expect,
  test,
} from 'bun:test';
import {
  defineCountOptions,
  defineRowsOptions,
} from '../src/options.ts';
import {
  CsvStrictSchemaValidator,
  strictSchemaValidator,
} from '../src/strict-schema.ts';

describe('option identity helpers', () => {
  test('preserve each options object', () => {
    const rows = defineRowsOptions({ delimiter: ';' });
    const count = defineCountOptions({ strict: true });
    expect(rows.delimiter).toBe(';');
    expect(count.strict).toBe(true);
  });
});

describe('strict schema validation', () => {
  test('validates rows, headers, minimum rows, and disabled mode', () => {
    expect(() => new CsvStrictSchemaValidator({}).finish(0)).not.toThrow();
    expect(strictSchemaValidator({ strict: false })).toBeUndefined();
    expect(strictSchemaValidator({ strict: true })).toBeUndefined();
  });

  test('rejects missing, malformed, and mismatched schemas', () => {
    expect(() => new CsvStrictSchemaValidator({ requireHeader: true }).finish(0)).toThrow('missing header');
    expect(() => new CsvStrictSchemaValidator({ minDataRows: 2 }).finish(2)).toThrow('at least');
    expect(() => new CsvStrictSchemaValidator({ minDataRows: -1 })).toThrow('non-negative safe integer');
  });

  test('validates native batch headers and data rows', () => {
    const batchData = {
      rowCount: 2,
      rowFieldCount: (row: number) => row === 0 ? 2 : 1,
      fieldString: (row: number, column: number) => row === 0 ? (column === 0 ? 'a' : 'b') : '1',
    };
    const batch = batchData as unknown as import('../src/batches.ts').NativeCsvBatch;
    expect(() => new CsvStrictSchemaValidator({ requireHeader: true }).validateHeader(batch, 1)).not.toThrow();
    const validator = new CsvStrictSchemaValidator({ expectedHeaders: ['a', 'b'] });
    validator.validateHeader(batch, 1);
    expect(() => validator.finish(2)).not.toThrow();
    const wrongLength = { ...batchData, rowCount: 1, rowFieldCount: () => 1 } as unknown as import('../src/batches.ts').NativeCsvBatch;
    expect(() => new CsvStrictSchemaValidator({ expectedHeaders: ['a', 'b'] }).validateHeader(wrongLength, 1)).toThrow('header field');
    const wrongValue = { ...batchData, rowCount: 1, fieldString: () => 'x' } as unknown as import('../src/batches.ts').NativeCsvBatch;
    expect(() => new CsvStrictSchemaValidator({ expectedHeaders: ['a', 'b'] }).validateHeader(wrongValue, 1)).toThrow('header mismatch');
  });
});
