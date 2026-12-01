import {
  describe,
  expect,
  test,
} from 'bun:test';
import { NativeCsvParser } from '../src/index.ts';
import type { NativeCsvBatch } from '../src/index.ts';

function completedRows(batch: NativeCsvBatch): string[][] {
  const rows = batch.rows();
  const fields = rows.flat();
  expect(batch.rowCount).toBe(rows.length);
  expect(batch.totalFields).toBe(fields.length);
  expect(batch.data().toString()).toBe(fields.join(''));
  expect([...batch.rowOffsets()]).toHaveLength(rows.length + 1);
  expect([...batch.fieldOffsets()]).toHaveLength(fields.length + 1);
  expect(batch.rowOffsets().at(-1)).toBe(BigInt(fields.length));
  expect(batch.fieldOffsets().at(-1)).toBe(BigInt(batch.data().byteLength));
  return rows;
}

function expectPackedRows(batch: NativeCsvBatch, rows: string[][]): void {
  expect(completedRows(batch)).toEqual(rows);
  const offsets = [0n];
  let offset = 0n;
  for (const field of rows.flat()) {
    offset += BigInt(Buffer.byteLength(field));
    offsets.push(offset);
  }
  expect([...batch.fieldOffsets()]).toEqual(offsets);
}

describe('partial rows carried across batches', () => {
  test.each(['utf8', 'latin1'] as const)('packs wide %s rows carried across writes', (encoding) => {
    const fields = Array.from({ length: 513 }, (_, index) => index % 3 === 0 ? '' : index % 3 === 1 ? 'café' : 'x\0y');
    const tail = ['next', '', 'end'];
    const prefix = Buffer.from(`${fields.slice(0, 401).join(',')},`, encoding);
    const suffix = Buffer.from(`${fields.slice(401).join(',')}\n${tail.join(',')}\n`, encoding);
    using parser = new NativeCsvParser({ delimiter: ',', encoding });
    using pending = parser.writeBatch(prefix);
    expectPackedRows(pending, []);
    prefix.fill(0);
    using batch = parser.writeBatch(suffix, true);
    expectPackedRows(batch, [fields, tail]);
  });

  test('packs reordered wide rows with missing columns and an empty payload', () => {
    const width = 128;
    const columns = Array.from({ length: width }, (_, index) => width - index - 1);
    const first = Array.from({ length: width }, (_, index) => index % 2 === 0 ? '' : String(index));
    const second = ['é', '', 'last'];
    const third = ['', ''];
    const rows = [first, second, third];
    const input = Buffer.from(`${rows.map((row) => row.join(',')).join('\n')}\n`);
    using parser = new NativeCsvParser({ delimiter: ',', columns });
    using batch = parser.writeBatch(input, true);
    expectPackedRows(batch, rows.map((row) => columns.map((column) => row[column] ?? '')));
  });

  test.each(['utf8', 'latin1'] as const)('spills and commits an unprojected %s row across writes', (encoding) => {
    using parser = new NativeCsvParser({ delimiter: ',', encoding });
    const input = Buffer.from('first,,row\r\ncafé,,sta', encoding);
    using first = parser.writeBatch(input);
    expect(completedRows(first)).toEqual([['first', '', 'row']]);
    input.fill(0);

    using middle = parser.writeBatch(Buffer.from('rt,mid'));
    expect(completedRows(middle)).toEqual([]);
    using committed = parser.writeBatch(Buffer.from('dle\r\nfresh,,field'));
    expect(completedRows(committed)).toEqual([['café', '', 'start', 'middle']]);
    expect([...committed.fieldOffsets()]).toEqual([0n, 5n, 5n, 10n, 16n]);

    using final = parser.endBatch();
    expect(completedRows(final)).toEqual([['fresh', '', 'field']]);
    parser.close();
    expect(completedRows(first)).toEqual([['first', '', 'row']]);
    expect(completedRows(committed)).toEqual([['café', '', 'start', 'middle']]);
  });

  test.each(
    [
      ['unprojected', undefined],
      ['ordered projection', [0, 2, 4]],
      ['reordered projection', [4, 0, 2]],
    ] as const,
  )('rolls back carried and current fields before committing the next %s row', (_label, columns) => {
    using parser = new NativeCsvParser({ delimiter: ',', columns, equalsFilter: { column: 3, value: 'keep' } });
    const project = (row: readonly [string, string, string, string, string]): string[] => columns?.map((column) => row[column]) ?? [...row];
    const firstRow = project(['first', 'meta', 'kept', 'keep', 'end']);
    const secondRow = project(['second', 'meta', 'visible', 'keep', 'last']);
    const lastRow = project(['carry', 'meta', 'ready', 'keep', 'done']);

    using first = parser.writeBatch(Buffer.from('first,meta,kept,keep,end\nreject,meta,'));
    expect(completedRows(first)).toEqual([firstRow]);
    using middle = parser.writeBatch(Buffer.from('local,drop,"hidden\nline"\r\nsecond,meta,visible,keep,last\ncarry,meta,'));
    expect(completedRows(middle)).toEqual([secondRow]);
    using last = parser.writeBatch(Buffer.from('ready,keep,done'), true);
    expect(completedRows(last)).toEqual([lastRow]);
    parser.close();

    expect(completedRows(first)).toEqual([firstRow]);
    expect(completedRows(middle)).toEqual([secondRow]);
    expect(completedRows(last)).toEqual([lastRow]);
  });

  test('combines field offsets across three writes with empty fields on both sides of a split', () => {
    using parser = new NativeCsvParser({ delimiter: ',', columns: [0, 1, 3, 4] });
    using first = parser.writeBatch(Buffer.from('prev,p,ignored,q,r\n,'));
    expect(completedRows(first)).toEqual([['prev', 'p', 'q', 'r']]);

    using middle = parser.writeBatch(Buffer.from('prefix,ignored,'));
    expect(completedRows(middle)).toEqual([]);
    using last = parser.writeBatch(Buffer.from(',suffix\nnext,x,ignored,y,z\n'), true);
    expect(completedRows(last)).toEqual([['', 'prefix', '', 'suffix'], ['next', 'x', 'y', 'z']]);
    expect([...last.fieldOffsets()]).toEqual([0n, 0n, 6n, 6n, 12n, 16n, 17n, 18n, 19n]);
    expect([...last.rowOffsets()]).toEqual([0n, 4n, 8n]);
  });

  test('keeps completed selected fields across ignored tails and pads missing columns', () => {
    const text = `João,unused,"café ""quoted""\nnext",tail,Érico,"${'ignored'.repeat(29)}"\r\n`
      + ',,,"unselected\nline",,\nlast,unused';
    for (const encoding of ['utf8', 'iso88591'] as const) {
      const input = Buffer.from(text, encoding === 'utf8' ? 'utf8' : 'latin1');
      for (const chunkSize of [1, 2, 3, 17, 64, input.byteLength]) {
        using parser = new NativeCsvParser({ delimiter: ',', encoding, columns: [0, 2, 4] });
        const rows: string[][] = [];
        for (let offset = 0; offset < input.byteLength; offset += chunkSize) {
          using batch = parser.writeBatch(input.subarray(offset, offset + chunkSize));
          rows.push(...completedRows(batch));
        }
        using final = parser.endBatch();
        rows.push(...completedRows(final));
        expect(rows).toEqual([
          ['João', 'café "quoted"\nnext', 'Érico'],
          ['', '', ''],
          ['last', '', ''],
        ]);
      }
    }
  });

  test('carries all fields when filtering without a projection', () => {
    const tail = 'x'.repeat(131);
    const text = `one,"café\nline",${tail},keep\r\nrejected,"hidden ""quote""",${tail},drop\n`
      + 'two,,last,keep';
    for (const encoding of ['utf8', 'iso88591'] as const) {
      const input = Buffer.from(text, encoding === 'utf8' ? 'utf8' : 'latin1');
      for (const chunkSize of [1, 7, 32, input.byteLength]) {
        using parser = new NativeCsvParser({ encoding, equalsFilter: { column: 3, value: 'keep' } });
        const rows: string[][] = [];
        for (let offset = 0; offset < input.byteLength; offset += chunkSize) {
          using batch = parser.writeBatch(input.subarray(offset, offset + chunkSize));
          rows.push(...completedRows(batch));
        }
        using final = parser.endBatch();
        rows.push(...completedRows(final));
        expect(rows).toEqual([
          ['one', 'café\nline', tail, 'keep'],
          ['two', '', 'last', 'keep'],
        ]);
      }
    }
  });

  test('rolls back a carried row rejected by a later field', () => {
    using parser = new NativeCsvParser({ delimiter: ',', columns: [0, 1], equalsFilter: { column: 3, value: 'keep' } });
    using first = parser.writeBatch(Buffer.from('first,"kept ""one""",pass,keep\r\nreject,"drop é",part'));
    expect(completedRows(first)).toEqual([['first', 'kept "one"']]);

    using middle = parser.writeBatch(Buffer.from('ial'));
    expect(completedRows(middle)).toEqual([]);
    using empty = parser.writeBatch(Buffer.alloc(0));
    expect(completedRows(empty)).toEqual([]);

    using next = parser.writeBatch(Buffer.from(',drop\r\nsecond,"kept\nline",tail,keep\r'));
    expect(completedRows(next)).toEqual([['second', 'kept\nline']]);
    using missingFilter = parser.writeBatch(Buffer.from('\nrejected,missing'));
    expect(completedRows(missingFilter)).toEqual([]);
    using final = parser.endBatch();
    expect(completedRows(final)).toEqual([]);
    expect(completedRows(first)).toEqual([['first', 'kept "one"']]);
    expect(completedRows(next)).toEqual([['second', 'kept\nline']]);
  });

  test('clears a carried row on reset and restores row selection', () => {
    using parser = new NativeCsvParser({ delimiter: ',', columns: [0, 2], skipRows: 1, limit: 1 });
    using incomplete = parser.writeBatch(Buffer.from('header,ignored,value\r\nold,ignored,discarded,"unfinished'));
    expect(completedRows(incomplete)).toEqual([]);
    parser.reset();

    using header = parser.writeBatch(Buffer.from('new,ignored,header\n'));
    expect(completedRows(header)).toEqual([]);
    using row = parser.writeBatch(Buffer.from('fresh,ignored,kept,"tail'));
    expect(completedRows(row)).toEqual([]);
    using final = parser.writeBatch(Buffer.from(' end"\nextra,ignored,row\n'), true);
    expect(completedRows(final)).toEqual([['fresh', 'kept']]);
  });

  test('returned batch buffers remain owned independently of later writes and parser lifetime', () => {
    using parser = new NativeCsvParser({ delimiter: ',', columns: [0, 2, 5] });
    using first = parser.writeBatch(Buffer.from('one,unused,two,unused,unused,six\r\ncarry,unused,third,"'));
    const firstData = first.data();
    const firstRowOffsets = first.rowOffsets();
    const firstFieldOffsets = first.fieldOffsets();
    expect(completedRows(first)).toEqual([['one', 'two', 'six']]);

    for (const part of ['long ', 'unselected\n', 'tail ', 'across ', 'chunks']) {
      using middle = parser.writeBatch(Buffer.from(part));
      expect(completedRows(middle)).toEqual([]);
    }
    using second = parser.writeBatch(Buffer.from('",unused,last\nnext,unused,value'));
    const secondData = second.data();
    expect(completedRows(second)).toEqual([['carry', 'third', 'last']]);
    using final = parser.endBatch();
    expect(completedRows(final)).toEqual([['next', 'value', '']]);
    parser.close();

    expect(firstData.toString()).toBe('onetwosix');
    expect([...firstRowOffsets]).toEqual([0n, 3n]);
    expect([...firstFieldOffsets]).toEqual([0n, 3n, 6n, 9n]);
    expect(secondData.toString()).toBe('carrythirdlast');
    expect(completedRows(first)).toEqual([['one', 'two', 'six']]);
    expect(completedRows(second)).toEqual([['carry', 'third', 'last']]);
    expect(completedRows(final)).toEqual([['next', 'value', '']]);
  });
});
