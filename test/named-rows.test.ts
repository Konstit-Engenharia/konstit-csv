import {
  describe,
  expect,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import { csv } from '../src/index.ts';
import {
  MAX_COLUMN_INDEX,
  MAX_PROJECTION_LENGTH,
} from '../src/normalize.ts';

async function* input(text: string, encoding: BufferEncoding = 'utf8'): AsyncGenerator<Uint8Array, void> {
  yield Buffer.from(text, encoding);
}

async function collect<TRow>(batches: AsyncIterable<TRow[]>): Promise<TRow[]> {
  return (await Array.fromAsync(batches)).flat();
}

describe('csv.rows with named columns', () => {
  test('keeps array rows and includes physical fields when no projection is supplied', async () => {
    expect(
      await collect(csv.rows(input('id,name\n1,Ana,extra\n2\n'), {
        headers: ['id', 'name'],
      })),
    ).toEqual([['id', 'name'], ['1', 'Ana', 'extra'], ['2']]);
  });

  test('filters raw fields by name and transforms named fields in projection order', async () => {
    expect(
      await collect(csv.rows(input('id;name;state;email\n1; Ana ;SP;ADA@EXAMPLE.COM\n2; Bia ;sp;B@EXAMPLE.COM\n'), {
        headers: ['id', 'name', 'state', 'email'],
        delimiter: ';',
        skipRows: 1,
        columns: ['email', 'name'],
        mapped: false,
        where: (column) => csv.all(column('state').equals('SP'), column('id').doesNotEqual('0')),
        transform: (column) => [column('email').lower(), column('name').trim(), column('state').lower()],
      })),
    ).toEqual([['ada@example.com', 'Ana']]);
  });

  test('captures mutable headers, selected names and filter and transform callbacks at invocation', async () => {
    const headers = ['id', 'name', 'state'];
    const columns = ['name'];
    let requestedState = 'SP';
    let filterCalls = 0;
    let transformCalls = 0;
    const streams = csv.rows(input('1, Ana ,SP\n2, Bia ,RJ\n'), {
      headers,
      columns,
      mapped: true,
      where: (column) => {
        ++filterCalls;
        return column('state').equals(requestedState);
      },
      transform: (column) => {
        ++transformCalls;
        return [column('name').trim()];
      },
    });
    expect([filterCalls, transformCalls]).toEqual([1, 1]);
    headers.reverse();
    columns[0] = 'state';
    requestedState = 'RJ';
    expect(await collect(streams)).toEqual([{ name: 'Ana' }]);
    expect([filterCalls, transformCalls]).toEqual([1, 1]);
  });

  test('accepts already-bound native filters and transforms with headers', async () => {
    expect(
      await collect(csv.rows(input('1,Ana\n2,Bia\n'), {
        headers: ['id', 'name'],
        where: csv.column(0).equals('2'),
        transform: [csv.column(1).upper()],
        mapped: true,
      })),
    ).toEqual([{ id: '2', name: 'BIA' }]);
  });

  test('returns named array projections with borrowed arrays when requested', async () => {
    async function* records(): AsyncGenerator<Uint8Array, void> {
      yield Buffer.from('1,Ana\n');
      yield Buffer.from('2,Bia\n');
    }
    const batches = csv.rows(records(), {
      headers: ['id', 'name'],
      columns: ['name'],
      encoding: 'utf8',
      compression: 'none',
      reuseArrays: true,
    });
    try {
      const first = (await batches.next()).value;
      expect(first?.[0]).toEqual(['Ana']);
      const second = (await batches.next()).value;
      expect(first).toBe(second);
      expect(second?.[0]).toEqual(['Bia']);
    } finally {
      await batches.return();
    }
  });

  test.each(['utf8', 'latin1'] as const)('emits fresh mapped rows with %s input', async (encoding) => {
    const batches = csv.rows(input('1,"São;José",SP\n2,Éé,RJ\n3,\n', encoding), {
      headers: ['id', 'name', 'state'],
      columns: ['state', 'name'],
      delimiter: ',',
      encoding,
      chunkSize: 1,
      mapped: true,
    });
    const results = await collect(batches);
    expect(results).toEqual([
      { state: 'SP', name: 'São;José' },
      { state: 'RJ', name: 'Éé' },
      { state: '', name: '' },
    ]);
    expect(results[0]).not.toBe(results[1]);
    expect(Object.keys(results[0] ?? {})).toEqual(['state', 'name']);
  });

  test.each(['utf8', 'latin1'] as const)('pads missing fields and omits unnamed fields in %s object rows', async (encoding) => {
    expect(
      await collect(csv.rows(input('São,José,extra\nÉé\nBia,Lu\n', encoding), {
        headers: ['first', 'last'],
        encoding,
        mapped: true,
      })),
    ).toEqual([
      { first: 'São', last: 'José' },
      { first: 'Éé', last: '' },
      { first: 'Bia', last: 'Lu' },
    ]);
  });

  test('preserves ordinary object semantics for header names found on Object.prototype', async () => {
    const [row,] = await collect(csv.rows(input('x,y,z\n'), {
      headers: ['constructor', '__proto__', 'toString'],
      mapped: true,
    }));
    expect(row).toBeDefined();
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row ?? {})).toEqual(['constructor', '__proto__', 'toString']);
    expect(Object.getOwnPropertyDescriptor(row, '__proto__')).toEqual({
      value: 'y',
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });

  test('emits empty rows for an empty selection or empty mapped header list', async () => {
    expect(
      await collect(csv.rows(input('1,Ana\n2,Bia\n'), {
        headers: ['id', 'name'],
        columns: [],
      })),
    ).toEqual([[], []]);
    expect(
      await collect(csv.rows(input('1,Ana\n2,Bia\n'), {
        headers: ['id', 'name'],
        columns: [],
        mapped: true,
      })),
    ).toEqual([{}, {}]);
    expect(
      await collect(csv.rows(input('1,Ana\n2,Bia\n'), {
        headers: [],
        mapped: true,
        encoding: 'latin1',
      })),
    ).toEqual([{}, {}]);
  });

  test('decodes Latin-1 data and UTF-8 fallback from native cleanup', async () => {
    expect(
      await collect(csv.rows(input('yes,"Ana"\nyes,"aß"\nno,"Bia"\n', 'latin1'), {
        headers: ['keep', 'name'],
        encoding: 'latin1',
        mapped: true,
        where: (column) => column('keep').equals('yes'),
        transform: (column) => [column('name').upper()],
      })),
    ).toEqual([{ keep: 'yes', name: 'ANA' }, { keep: 'yes', name: 'ASS' }]);
  });

  test('validates physical records before named filtering and projection', async () => {
    await rejects(
      collect(csv.rows(input('id,name,state\n1,Ana,SP\n2,Bia\n'), {
        headers: ['id', 'name', 'state'],
        expectedHeaders: ['id', 'name', 'state'],
        skipRows: 1,
        strict: true,
        mapped: true,
        columns: ['name'],
        where: (column) => column('state').equals('SP'),
      })),
      /strict CSV row column count mismatch/,
    );
  });

  test.each(
    [
      [{ mapped: true }, /require headers/],
      [{ mapped: 'yes' }, /mapped must be a boolean/],
      [{ headers: 'id' }, /headers must be an array/],
      [{ headers: ['id', 1] }, /header at index 1 must be a string/],
      [{ headers: ['id', 'id'] }, /duplicate header: "id"/],
      [{ headers: Array.from({ length: MAX_COLUMN_INDEX + 2 }, (_, index) => String(index)) }, /header count out of range/],
      [{ headers: ['id'], columns: 'id' }, /columns must be an array/],
      [{ headers: ['id'], columns: [0] }, /column name must be a string/],
      [{ headers: ['id'], columns: Array.from({ length: MAX_PROJECTION_LENGTH + 1 }, () => 'id') }, /selected column count out of range/],
      [{ headers: ['id'], columns: ['id', 'id'] }, /selected header names must be unique/],
      [{ headers: ['id'], columns: ['name'] }, /unknown header: "name"/],
      [{ headers: ['id'], mapped: true, reuseArrays: true }, /reuseArrays requires array rows/],
    ] as const,
  )('rejects invalid JavaScript options before reading input %#', (options, message) => {
    expect(() => csv.rows('unopened.csv', options as never)).toThrow(message);
  });

  test('checks dynamically named callbacks before reading input', () => {
    const headers: string[] = ['id'];
    expect(() =>
      csv.rows('unopened.csv', {
        headers,
        where: (column) => column('missing').equals('1'),
      })
    ).toThrow('unknown header: "missing"');
    expect(() =>
      csv.rows('unopened.csv', {
        headers,
        transform: (column) => [column('missing').trim()],
      })
    ).toThrow('unknown header: "missing"');
    expect(() => csv.rows('unopened.csv', { headers, where: () => undefined } as never)).toThrow('where callback must return a filter');
    expect(() => csv.rows('unopened.csv', { headers, transform: () => undefined } as never)).toThrow(
      'transform callback must return an array',
    );
  });
});
