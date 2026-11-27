import {
  describe,
  expect,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  csv,
  defineCountOptions,
  defineRowsOptions,
} from '../src/index.ts';
import {
  MAX_COLUMN_INDEX,
  MAX_PROJECTION_LENGTH,
} from '../src/normalize.ts';
import { createZip } from './zip-fixture.ts';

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
        delimiter: ',',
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
        delimiter: ',',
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
        delimiter: ',',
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

describe('reading column names from input', () => {
  test('resolves a split quoted header and streams projected objects from one reusable-buffer iterator', async () => {
    let opened = 0;
    let closed = 0;
    let filterCalls = 0;
    let transformCalls = 0;
    const source = {
      async *[Symbol.asyncIterator]() {
        ++opened;
        const buffer = Buffer.alloc(64);
        try {
          for (const chunk of ['state,"full', '', '\nname",id\r', '\nRJ, Bia ,2\r\nSP, Ana ,1\r\n']) {
            const length = buffer.write(chunk);
            yield buffer.subarray(0, length);
          }
          throw new Error('the stream advanced after the limit');
        } finally {
          ++closed;
        }
      },
    };
    const columns = ['full\nname', 'id'];
    const options = defineRowsOptions({
      headers: true,
      mapped: true,
      columns,
      delimiter: ',',
      encoding: 'utf8',
      compression: 'none',
      strict: true,
      limit: 1,
      where: (column) => {
        ++filterCalls;
        return column('state').equals('SP');
      },
      transform: (column) => {
        ++transformCalls;
        return [column('full\nname').trim()];
      },
    });
    const stream = csv.rows(source, options);
    columns[0] = 'missing';
    expect([opened, filterCalls, transformCalls]).toEqual([0, 0, 0]);
    expect(await collect(stream)).toEqual([{ 'full\nname': 'Ana', 'id': '1' }]);
    expect([opened, closed, filterCalls, transformCalls]).toEqual([1, 1, 1, 1]);
  });

  test('shares named filters for decoded ZIP members, with and without a stored projection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'csv-read-headers-'));
    try {
      const path = join(directory, 'report.zip');
      const data = Buffer.from('state;nomeé\nSP;João\nRJ;Ana\n', 'latin1');
      await Bun.write(path, createZip([{ name: 'report.csv', data, method: 8 }]));
      const options = {
        headers: true,
        delimiter: 'auto',
        encoding: 'latin1',
        compression: { format: 'zip', entry: 'report.csv' },
      } as const;
      expect(await collect(csv.rows(path, { ...options, mapped: true }))).toEqual([
        { state: 'SP', nomeé: 'João' },
        { state: 'RJ', nomeé: 'Ana' },
      ]);
      const countOptions = defineCountOptions({ ...options, where: (column) => column('nomeé').equals('João') });
      expect(await csv.count(path, countOptions)).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('counts a headerless stream with supplied names and consumes a read header even without a filter', async () => {
    const options = defineCountOptions({
      headers: ['name', 'id'],
      where: (column) => column('id').equals('2'),
    });
    expect(await csv.count(input('Ana,1\nBia,2\n'), options)).toBe(1);
    expect(await csv.count(input('id,name\n1,Ana\n2,Bia\n'), { headers: true })).toBe(2);
    expect(await csv.count(input('id,name'), { headers: true })).toBe(0);
  });

  test('preserves physical positions across a compacted blank prefix and split CRLF', async () => {
    async function* source(tail: string) {
      yield Buffer.from('\n\n');
      yield Buffer.from('\r');
      yield Buffer.from(`\nid,name\r\n1,Ana\r\n${tail}`);
    }
    const options = {
      headers: true,
      skipEmptyLines: true,
      skipRows: 5,
      delimiter: ',',
      encoding: 'utf8',
      compression: 'none',
      strict: true,
      expectedHeaders: ['id', 'name'],
    } as const;
    expect(await collect(csv.rows(source('2,Bea\r\n3,Cal'), options))).toEqual([['2', 'Bea'], ['3', 'Cal']]);
    await rejects(
      csv.count(source('2\r\n'), { ...options, where: (column) => column('id').equals('no match') }),
      /column count mismatch at record 6/,
    );
  });

  test('validates required headers and minimum data rows when the output limit is zero', async () => {
    const options = { headers: true, limit: 0, strict: true, requireHeader: true, expectedHeaders: ['id', 'name'] } as const;
    expect(await collect(csv.rows(input('id,name\n1,"invalid'), options))).toEqual([]);
    expect(await csv.count(input('id,name\n1,"invalid'), options)).toBe(0);
    await rejects(collect(csv.rows(input('name,id\n'), options)), /header mismatch/);
    await rejects(csv.count(input('id,name\n1,Ana\n'), { ...options, minDataRows: 1 }), /expected at least 1 data row/);
  });

  test('rejects missing and duplicate names before any row can be returned', async () => {
    await rejects(csv.rows(input(''), { headers: true }).next(), /missing a header record/);
    await rejects(csv.rows(input('id,id\n1,2\n'), { headers: true }).next(), /duplicate header: "id"/);
    await rejects(csv.rows(input('id,name\n1,Ana\n'), { headers: true, columns: ['missing'] }).next(), /unknown header: "missing"/);
    await rejects(
      csv.count(input('id,name\n1,Ana\n'), { headers: true, where: (column) => column('missing').equals('1') }),
      /unknown header/,
    );
  });
});
