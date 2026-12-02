import {
  afterAll,
  beforeAll,
  describe,
  expect,
  spyOn,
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
  type CsvFilter,
  type CsvRowsOptions,
} from '../src/index.ts';
import { native } from '../src/native.ts';

let directory = '';
let bytesPath = '';
let filtersPath = '';
const allBytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('latin1');
const byteRows = [['', allBytes, 'é"\r\nÿ'], ['tail', '\0\x80\x9f', '']];
const filterRows = [
  ['1', 'Érico', 'São', 'quoted "é"'],
  ['2', 'João', 'Rio', 'line\nbreak'],
  ['3', 'Åsa', 'São', '\x80\x9fÿ'],
  ['4', 'Érico'],
];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-latin1-materialization-'));
  bytesPath = join(directory, 'bytes.csv');
  filtersPath = join(directory, 'filters.csv');
  for (const encoding of ['utf8', 'latin1'] as const) {
    await Bun.write(join(directory, `mutation-${encoding}.csv`), Buffer.from('é;ÿ\né;ÿ\né;ÿ\né;ÿ', encoding));
    await Bun.write(join(directory, `reuse-${encoding}.csv`), Buffer.from('é,x,y\nß\nc\nd,e,f\nñ', encoding));
  }
  for (const [path, rows,] of [[bytesPath, byteRows], [filtersPath, filterRows]] as const) {
    const text = rows.map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(';')).join('\r\n');
    await Bun.write(path, Buffer.from(text, 'latin1'));
  }
});

afterAll(async () => {
  await rm(directory, { force: true, recursive: true });
});

describe('serial csv.rows array ownership', () => {
  test('limits owned Latin-1 yields and recycles native storage before the last slice or on return', async () => {
    const input = [['keep', 'è'], ['drop', 'bad'], ['keep', 'µ'], ['keep', 'tail']];
    async function* chunks(): AsyncGenerator<Uint8Array> {
      const text = input.map((row) => row.map((field) => `"${field}"`).join(';')).join('\n');
      yield Buffer.from(`${text}\n`, 'latin1');
    }
    const options = {
      delimiter: ';',
      encoding: 'latin1',
      fixedColumns: 2,
      where: csv.column(0).equals('keep'),
      transform: [csv.column(1).upper()],
      maxBatchRows: 2,
    } as const;
    using recycle = spyOn(native.symbols, 'csv_parser_recycle_batch');
    const batches = csv.rows(chunks(), options);
    try {
      const first = await batches.next();
      expect(first.value).toEqual([['keep', 'È'], ['keep', 'Μ']]);
      expect(recycle).toHaveBeenCalledTimes(0);
      const last = await batches.next();
      expect(last.value).toEqual([['keep', 'TAIL']]);
      expect(recycle).toHaveBeenCalledTimes(1);
      expect(first.value).toEqual([['keep', 'È'], ['keep', 'Μ']]);
    } finally {
      await batches.return();
    }
    const limited = await Array.fromAsync(csv.rows(chunks(), { ...options, limit: 2, maxBatchRows: 1 }));
    expect(limited).toEqual([[['keep', 'È']], [['keep', 'Μ']]]);
    recycle.mockClear();
    const partial = csv.rows(chunks(), options);
    try {
      expect((await partial.next()).value).toHaveLength(2);
      expect(recycle).toHaveBeenCalledTimes(0);
    } finally {
      await partial.return();
    }
    expect(recycle).toHaveBeenCalledTimes(1);
  });

  test('limits projected, mapped, and strict row yields', async () => {
    const path = join(directory, 'row-slices.csv');
    await Bun.write(path, 'id;name\n1;Ada\n2;Grace\n3;Linus');
    expect(
      await Array.fromAsync(csv.rows(path, {
        encoding: 'utf8',
        delimiter: ';',
        headers: true,
        columns: ['name'],
        maxBatchRows: 2,
      })),
    ).toEqual([[['Ada'], ['Grace']], [['Linus']]]);
    for (const encoding of ['latin1', 'utf8'] as const) {
      expect(
        await Array.fromAsync(csv.rows(path, {
          encoding,
          delimiter: ';',
          headers: true,
          mapped: true,
          strict: true,
          maxBatchRows: 1,
          limit: 2,
        })),
      ).toEqual([[{ id: '1', name: 'Ada' }], [{ id: '2', name: 'Grace' }]]);
    }
  });

  test('caps batches from the literal Latin-1 reader', async () => {
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('1;"é"\n2;ÿ\n3;ß\n', 'latin1');
    }

    const batches = await Array.fromAsync(csv.rows(chunks(), {
      delimiter: ';',
      encoding: 'latin1',
      quote: false,
      maxBatchRows: 2,
    }));
    expect(batches).toEqual([[['1', '"é"'], ['2', 'ÿ']], [['3', 'ß']]]);
  });

  test('slices empty and short Latin-1 fields across chunks and at EOF', async () => {
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('"";"é', 'latin1');
      yield Buffer.from('";"ÿß"\n"";"ø";"áñ"', 'latin1');
    }

    const capped = { delimiter: ';', encoding: 'latin1', maxBatchRows: 1 } as const;
    expect(await Array.fromAsync(csv.rows(chunks(), capped))).toEqual([[['', 'é', 'ÿß']], [['', 'ø', 'áñ']]]);
    expect(await Array.fromAsync(csv.rows(chunks(), { ...capped, columns: [0] }))).toEqual([[['']], [['']]]);
  });

  test('rejects invalid batch row caps and caps on reusable rows', () => {
    for (const maxBatchRows of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => csv.rows(bytesPath, { maxBatchRows })).toThrow('maxBatchRows must be a positive safe integer');
    }
    expect(() => csv.rows(bytesPath, { reuseArrays: true, maxBatchRows: 1 })).toThrow('maxBatchRows requires owned rows');
  });

  test('recycles Latin-1 batch storage before yielding arrays and mapped rows', async () => {
    const first = 'São Paulo';
    const second = 'João Pessoa';
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from(`"one";"${first}"\n`, 'latin1');
      yield Buffer.from(`two;${second}\n`, 'latin1');
      yield Buffer.from('three;unused\n', 'latin1');
    }
    const options = { delimiter: ';', encoding: 'latin1', maxRecordBytes: 32, strict: true } as const;
    for (const mapped of [false, true]) {
      using recycle = spyOn(native.symbols, 'csv_parser_recycle_batch');
      using destroy = spyOn(native.symbols, 'csv_parser_destroy');
      const batches = mapped
        ? csv.rows(chunks(), { ...options, headers: ['id', 'city'], mapped: true })
        : csv.rows(chunks(), options);
      try {
        const head = await batches.next();
        expect(recycle).toHaveBeenCalledTimes(1);
        expect(recycle.mock.results[0]?.value).toBe(true);
        const next = await batches.next();
        expect(recycle).toHaveBeenCalledTimes(2);
        expect(recycle.mock.results[1]?.value).toBe(true);
        expect(head.value).toEqual(mapped ? [{ id: 'one', city: first }] : [['one', first]]);
        expect(next.value).toEqual(mapped ? [{ id: 'two', city: second }] : [['two', second]]);
      } finally {
        await batches.return();
      }
      expect(destroy).toHaveBeenCalledTimes(1);
    }
  });

  test('rejects invalid read-ahead sizes before reading the file', async () => {
    for (const chunkSize of [0, -1, 1.5, NaN, Infinity]) {
      await rejects(csv.rows(bytesPath, { chunkSize }).next(), /chunkSize must be a positive safe integer/);
    }
  });

  for (const encoding of ['utf8', 'latin1'] as const) {
    const chunkSize = Buffer.byteLength('é,x,y\nß\n', encoding);

    test(`${encoding} reuses distinct row slots, resizes rows and batches, and includes the final record`, async () => {
      const options = { chunkSize, delimiter: ',', encoding, reuseArrays: true };
      const stream = csv.rows(join(directory, `reuse-${encoding}.csv`), options);
      options.reuseArrays = false;
      let previousBatch: string[][] | undefined;
      let previousFirstRow: string[] | undefined;
      const snapshots: string[][][] = [];
      for await (const batch of stream) {
        if (previousBatch !== undefined) {
          expect(batch).toBe(previousBatch);
          expect(batch[0]).toBe(previousFirstRow);
        }
        previousBatch = batch;
        previousFirstRow = batch[0];
        snapshots.push(batch.map((row) => row.slice()));
      }
      expect(snapshots).toEqual([[['é', 'x', 'y'], ['ß']], [['c'], ['d', 'e', 'f']], [['ñ']]]);
    });

    test(`${encoding} retains independent batches and rows by default`, async () => {
      const batches = await Array.fromAsync(csv.rows(join(directory, `reuse-${encoding}.csv`), { chunkSize, delimiter: ',', encoding }));
      expect(batches).toEqual([[['é', 'x', 'y'], ['ß']], [['c'], ['d', 'e', 'f']], [['ñ']]]);
    });

    test(`${encoding} refills projected rows after chunks with no filter matches`, async () => {
      const options = {
        chunkSize: 1,
        columns: [1, 0] as const,
        delimiter: ',',
        encoding,
        reuseArrays: true,
        where: csv.column(0).isOneOf(['é', 'ñ']),
      };
      const snapshots: string[][] = [];
      for await (const batch of csv.rows(join(directory, `reuse-${encoding}.csv`), options)) {
        for (const row of batch) {
          snapshots.push(row.slice());
        }
      }
      expect(snapshots).toEqual([['x', 'é'], ['', 'ñ']]);
    });

    test(`${encoding} projects reusable rows after strict validation`, async () => {
      const snapshots: string[][] = [];
      const options = { chunkSize, columns: [1, 2, 0], delimiter: ';', encoding, reuseArrays: true, strict: true } as const;
      for await (const batch of csv.rows(join(directory, `mutation-${encoding}.csv`), options)) {
        for (const row of batch) {
          snapshots.push(row.slice());
        }
      }
      expect(snapshots).toEqual([['ÿ', '', 'é'], ['ÿ', '', 'é'], ['ÿ', '', 'é'], ['ÿ', '', 'é']]);
      const ragged = csv.rows(join(directory, `reuse-${encoding}.csv`), { ...options, delimiter: ',' });
      await rejects(Array.fromAsync(ragged), /strict CSV row column count mismatch/);
    });
  }
});

async function collect(path: string, options: CsvRowsOptions<readonly number[] | undefined> = {}): Promise<string[][]> {
  const result: string[][] = [];
  for await (const rows of csv.rows(path, { delimiter: ';', encoding: 'latin1', ...options })) {
    result.push(...rows);
  }
  return result;
}

describe('private Latin1 row materialization compatibility', () => {
  test('copies quoted LF runs across gaps in input without changing row boundaries', async () => {
    const path = join(directory, 'quoted-runs.csv');
    const prefix = '"drop";"skip"\n"keep";"é"\n"keep";"\0ÿ"\n"drop";"gap"\n"keep";"CRLF"\r';
    const text = `${prefix}\n"keep";"line\nbreak"\n"keep";"a""b"\nkeep;plain\n"keep";"next"\n"keep";"last"`;
    await Bun.write(path, Buffer.from(text, 'latin1'));
    const expected = [
      ['keep', 'é'],
      ['keep', '\0ÿ'],
      ['keep', 'CRLF'],
      ['keep', 'line\nbreak'],
      ['keep', 'a"b'],
      ['keep', 'plain'],
      ['keep', 'next'],
      ['keep', 'last'],
    ];
    const where = csv.column(0).equals('keep');
    for (const chunkSize of [1, prefix.length, text.length]) {
      const options = { chunkSize, fixedColumns: 2, where };
      expect(await collect(path, options)).toEqual(expected);
      expect(await collect(path, { ...options, strict: true, maxRecordBytes: 24, skipRows: 1, limit: 6 })).toEqual(
        expected.slice(0, 6),
      );
    }
  });

  test('filters quoted records by ASCII membership, exclusion and prefix', async () => {
    const path = join(directory, 'quoted-membership.csv');
    const source = [
      ['1', 'SP', 'São Paulo'],
      ['2', 'RJ', 'Rio'],
      ['3', 'São', 'accented'],
      ['4', '', 'empty'],
      ['5', 'S\0', 'NUL'],
      ['6', 'S"', 'line\nbreak'],
      ['7'],
    ];
    const records = source.map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(';'));
    const text = `${records.join('\r\n')}\r\n`;
    await Bun.write(path, Buffer.from(text, 'latin1'));

    const key = csv.column(1);
    const cases: readonly [CsvFilter, readonly number[]][] = [
      [key.isOneOf([Buffer.from('SP'), 'RJ', '']), [0, 1, 3]],
      [key.isOneOf(['SP', 'RJ', 'BA', 'CE', 'ES', 'MA', 'MG', 'PA', 'PE']), [0, 1]],
      [key.isNoneOf(['SP', 'RJ', '']), [2, 4, 5]],
      [key.startsWith('S'), [0, 2, 4, 5]],
      [key.startsWith(''), [0, 1, 2, 3, 4, 5]],
      [key.isOneOf(['', 'São']), [2, 3]],
      [csv.all(csv.column(0).startsWith('1'), key.isOneOf(['SP', 'RJ'])), [0]],
    ];
    for (const chunkSize of [11, 63, text.length]) {
      for (const [where, indexes,] of cases) {
        const expected = source.filter((_, index) => indexes.includes(index));
        expect(await collect(path, { chunkSize, where })).toEqual(expected);
        expect(await collect(path, { chunkSize, where, columns: [2, 0] })).toEqual(
          expected.map((row) => [row[2] ?? '', row[0] ?? '']),
        );
      }
    }
  });

  test('packs unquoted records around CRLF, mixed quoting and skipped rows', async () => {
    const path = join(directory, 'unquoted-records.csv');
    const first = ['', 'é'.repeat(17), ''];
    const second = ['São', 'Avenida '.repeat(8), '\0\x80\x9fÿ'];
    const firstRecord = first.join(';');
    const text = `${firstRecord}\r\n${second.join(';')}\rquoted;"a;""b\r\nc";\n\nliteral"quote;é;x\r\nfinal;ñ;`;
    await Bun.write(path, Buffer.from(text, 'latin1'));
    const expected = [first, second, ['quoted', 'a;"b\r\nc', ''], ['literal"quote', 'é', 'x'], ['final', 'ñ', '']];
    const options = { fixedColumns: 3, skipEmptyLines: true };
    for (const chunkSize of [7, firstRecord.length + 1, 64, 4096]) {
      expect(await collect(path, { ...options, chunkSize })).toEqual(expected);
      expect(await collect(path, { ...options, chunkSize, skipRows: 1, limit: 2 })).toEqual(expected.slice(1, 3));
    }
    await Bun.write(path, Buffer.from(`${firstRecord}\r\nbad;row\n`, 'latin1'));
    await rejects(collect(path, options), /fixed row column count mismatch.*record 2, field 2/);
  });

  test('handles unquoted rows across the fast path width and byte limits', async () => {
    const path = join(directory, 'unquoted-record-limits.csv');
    const expected = [
      Array.from({ length: 64 }, (_, index) => index % 2 === 0 ? '' : 'é'),
      Array.from({ length: 65 }, (_, index) => index % 2 === 0 ? 'ñ' : ''),
      ['é'.repeat(0xfffe)],
      ['ÿ'.repeat(0xffff)],
      ['', 'tail'],
    ];
    const text = `${expected.map((row) => row.join(';')).join('\n')}\n`;
    await Bun.write(path, Buffer.from(text, 'latin1'));
    expect(await collect(path, { chunkSize: 256 * 1024 })).toEqual(expected);
  });

  test('strict Latin-1 rows validate the physical header and consumed records', async () => {
    const path = join(directory, 'strict-latin1.csv');
    const records = ['', '"café";"nome"', 'PT;Lisboa', '"SP";"São\nPaulo"', '"RJ";"A""B"', '"EX";"fora"'];
    const text = `${records.join('\r\n')}\r\n`;
    await Bun.write(path, Buffer.from(text, 'latin1'));
    const expectedHeaders = ['café', 'nome'];
    const options = {
      strict: true,
      expectedHeaders,
      minDataRows: 4,
      skipEmptyLines: true,
      skipRows: 3,
      where: csv.column(0).isOneOf(['SP', 'RJ']),
      columns: [1],
    } as const;
    using create = spyOn(native.symbols, 'csv_parser_create_latin1_quoted_rows');
    for (const chunkSize of [1, 17, 4096]) {
      expect(await collect(path, { ...options, chunkSize })).toEqual([['São\nPaulo'], ['A"B']]);
    }
    expect(create).toHaveBeenCalledTimes(3);

    const named = csv.rows(path, {
      delimiter: ';',
      encoding: 'latin1',
      expectedHeaders,
      headers: true,
      limit: 1,
      mapped: true,
      skipEmptyLines: true,
      strict: true,
    });
    expect((await Array.fromAsync(named)).flat()).toEqual([{ café: 'PT', nome: 'Lisboa' }]);
    await rejects(collect(path, { ...options, expectedHeaders: ['café', 'Nom'] }), /header mismatch.*record 2, field 2/);
    await rejects(collect(path, { strict: true, requireHeader: true, limit: 0 }), /missing header row/);
    await rejects(
      csv.rows(path, { ...options, delimiter: ';', encoding: 'latin1', limit: 1 }).next(),
      /expected at least 4 data row\(s\), got 2/,
    );

    await Bun.write(path, Buffer.from(`${text}"EX"\n`, 'latin1'));
    await rejects(collect(path, options), /strict CSV row column count mismatch at record 7, field 1/);
    expect(await collect(path, { ...options, minDataRows: 2, limit: 1 })).toEqual([['São\nPaulo']]);
    await Bun.write(path, Buffer.from(text.replace('PT;Lisboa', 'PT;Li"sboa'), 'latin1'));
    await rejects(collect(path, options), /strict CSV quote syntax error.*record 3, field 2/);
    await Bun.write(path, Buffer.from('café;nome\nLisboa\n', 'latin1'));
    await rejects(collect(path, { strict: true }), /strict CSV row column count mismatch at record 2, field 1/);
  });

  test('bounded Latin-1 rows count record bytes across fast paths and chunk boundaries', async () => {
    const path = join(directory, 'bounded-latin1.csv');
    const short = '"RJ";"é"';
    const quoted = '"SP";"a""b\r\né"';
    const maxRecordBytes = quoted.length;
    const city = 'é'.repeat(maxRecordBytes - 3);
    const sample = `${short}\r\n${quoted}\r\nMG;${city}\r${short}\n${quoted}`;
    await Bun.write(path, Buffer.from(sample, 'latin1'));
    const expected = [['RJ', 'é'], ['SP', 'a"b\r\né'], ['MG', city], ['RJ', 'é'], ['SP', 'a"b\r\né']];
    const options = { maxRecordBytes, fixedColumns: 2 };
    using create = spyOn(native.symbols, 'csv_parser_create_latin1_quoted_rows');
    for (const chunkSize of [1, 7, maxRecordBytes + 1, 4096]) {
      expect(await collect(path, { ...options, chunkSize })).toEqual(expected);
      expect(await collect(path, { ...options, chunkSize, strict: true })).toEqual(expected);
    }
    expect(create).toHaveBeenCalledTimes(8);

    await Bun.write(path, Buffer.from(`${short}\r\nEX;${city}é\r\n`, 'latin1'));
    for (const selection of [{ where: csv.column(0).equals('RJ') }, { skipRows: 2 }]) {
      for (const chunkSize of [3, 4096]) {
        await rejects(collect(path, { ...options, ...selection, chunkSize }), /maxRecordBytes exceeded at record 2, field 2/);
      }
    }
    expect(await collect(path, { ...options, limit: 1 })).toEqual([['RJ', 'é']]);
    await rejects(collect(path, { limit: 0, maxRecordBytes: 0 }), /maxRecordBytes must be a positive safe integer/);

    // Several escaped records exhaust quote speculation within one bounded span.
    const escaped = '"SP";"a""b"';
    const repeated = `${escaped}\r\n`.repeat(6);
    const tail = 'ñ'.repeat(93);
    await Bun.write(path, Buffer.from(`${repeated}${short}\rMG;${tail}\r\n${short}`, 'latin1'));
    expect(await collect(path, { maxRecordBytes: 96, chunkSize: 4096 })).toEqual([
      ...Array.from({ length: 6 }, () => ['SP', 'a"b']),
      ['RJ', 'é'],
      ['MG', tail],
      ['RJ', 'é'],
    ]);
  });

  test('rejects quoted Latin-1 records that exceed the cap before their terminator', async () => {
    const path = join(directory, 'bounded-quoted-overflow.csv');
    const exact = '"ok";"éÿabc"';
    const options = { maxRecordBytes: exact.length, fixedColumns: 2, where: csv.column(0).equals('ok') };
    for (const oversized of ['"no";"éÿabcd"\n', '"no";"éÿabcd"\r\n', '"no";"éÿabcd\r\nfin"\n']) {
      await Bun.write(path, Buffer.from(`${exact}\r\n${oversized}`, 'latin1'));
      for (const chunkSize of [1, exact.length + 1, 4096]) {
        await rejects(collect(path, { ...options, chunkSize }), /maxRecordBytes exceeded at record 2, field 2/);
        await rejects(collect(path, { ...options, chunkSize, strict: true }), /maxRecordBytes exceeded at record 2, field 2/);
      }
      expect(await collect(path, { ...options, limit: 1 })).toEqual([['ok', 'éÿabc']]);
    }
  });

  test('filtered cleanup preserves Latin-1 spans and decodes Unicode fallback across chunk boundaries', async () => {
    const path = join(directory, 'filtered-cleanup.csv');
    const text = '"ok";"aBc";"ÿ"\n"no";"drop";"ñ"\n"ok";" ^çß^ ";"é"\n'
      + '"ok";"µ";"ñ"\n"ok";"a""b";"ø"\r\n"ok";"x\ny";""\n"ok"\n"ok";"eOf";"é"';
    await Bun.write(path, Buffer.from(text, 'latin1'));
    const where = csv.all(csv.column(0).equals('ok'), csv.column(0).doesNotEqual(Buffer.from('no')));
    const transform = [csv.transform().trim().upper().unaccent().on(1, 99), csv.column(0).lower()];
    const expected = [
      ['ok', 'ABC', 'ÿ'],
      ['ok', 'CSS', 'é'],
      ['ok', 'Μ', 'ñ'],
      ['ok', 'A"B', 'ø'],
      ['ok', 'X\nY', ''],
      ['ok'],
      ['ok', 'EOF', 'é'],
    ];
    using create = spyOn(native.symbols, 'csv_parser_create_latin1_cleanup_rows');
    using wideOffsets = spyOn(native.symbols, 'csv_batch_field_offsets_ptr');
    for (const chunkSize of [1, 17, 4096]) {
      for (const reuseArrays of [false, true]) {
        const rows = [];
        for await (const batch of csv.rows(path, { delimiter: ';', encoding: 'latin1', chunkSize, where, transform, reuseArrays })) {
          for (const row of batch) {
            rows.push(reuseArrays ? row.slice() : row);
          }
        }
        expect(rows).toEqual(expected);
      }
    }
    expect(create).toHaveBeenCalledTimes(6);
    expect(wideOffsets).not.toHaveBeenCalled();
  });

  test('keeps packed UTF-8 fields at the short decode boundaries after recycling', async () => {
    const input = [
      ['keep', 'µ', '', 'A', 'é', 'a\0b'],
      ['keep', 'µ', 'é'.repeat(12), `${'é'.repeat(12)}a`, 'é'.repeat(13), 'tail'],
    ];
    async function* chunks(): AsyncGenerator<Uint8Array> {
      for (const fields of input) {
        const record = fields.map((field) => `"${field}"`).join(';');
        yield Buffer.from(`${record}\n`, 'latin1');
      }
    }
    const rows = await Array.fromAsync(csv.rows(chunks(), {
      encoding: 'latin1',
      delimiter: ';',
      fixedColumns: 6,
      where: csv.column(0).equals('keep'),
      transform: [csv.column(1).upper()],
    }));
    expect(rows.flat()).toEqual(input.map((row) => ['keep', 'Μ', ...row.slice(2)]));
  });

  test('mixed transform chains, projected rows and unsupported filters use the generic materializer', async () => {
    const where = csv.column(0).equals('1');
    const clean = csv.column(2).trim().upper().unaccent();
    using create = spyOn(native.symbols, 'csv_parser_create_latin1_cleanup_rows');
    for (
      const step of [
        clean.replace('SAO', '東京'),
        clean.replace(/^SAO$/, '東京'),
        clean.map({ SAO: '東京' }),
        clean.date('YYYY-MM-DD', '東京'),
      ]
    ) {
      expect(await collect(filtersPath, { where, transform: [csv.column(1).upper(), step.lower()] })).toEqual([
        ['1', 'ÉRICO', '東京', 'quoted "é"'],
      ]);
    }
    expect(await collect(filtersPath, { columns: [2, 1], transform: [clean], where })).toEqual([['SAO', 'Érico']]);
    for (const predicate of [csv.column(1).equals('João'), csv.column(0).startsWith('2')]) {
      expect(await collect(filtersPath, { transform: [clean], where: predicate })).toEqual([['2', 'João', 'RIO', 'line\nbreak']]);
    }
    expect(create).not.toHaveBeenCalled();
  });

  test('captures replaced projections before iteration and across split records and final rows', async () => {
    for (const encoding of ['utf8', 'latin1'] as const) {
      // The first chunk ends inside the next record, including a UTF-8 character.
      const chunkSize = Buffer.byteLength('é;ÿ\n', encoding) + 1;
      const options = { chunkSize, columns: [0], delimiter: ';' as const, encoding };
      const stream = csv.rows(join(directory, `mutation-${encoding}.csv`), options);
      options.columns = [1];
      try {
        expect((await stream.next()).value).toEqual([['é']]);
        options.columns = [];
        expect((await stream.next()).value).toEqual([['é']]);
        options.columns = [1, 0];
        expect((await stream.next()).value).toEqual([['é']]);
        expect((await stream.next()).value).toEqual([['é']]);
        expect((await stream.next()).done).toBe(true);
      } finally {
        await stream.return();
      }
    }
  });

  test('copies mutable projection arrays without freezing caller arrays', async () => {
    for (const encoding of ['utf8', 'latin1'] as const) {
      const columns = [0];
      const chunkSize = Buffer.byteLength('é;ÿ\n', encoding) + 1;
      const options = { chunkSize, columns, delimiter: ';' as const, encoding };
      const stream = csv.rows(join(directory, `mutation-${encoding}.csv`), options);
      expect(Object.isFrozen(options)).toBe(false);
      expect(Object.isFrozen(columns)).toBe(false);
      expect(options.columns).toBe(columns);
      columns.push(1);
      try {
        expect((await stream.next()).value).toEqual([['é']]);
        columns.length = 0;
        expect((await stream.next()).value).toEqual([['é']]);
        columns.push(1);
        expect((await stream.next()).value).toEqual([['é']]);
        expect((await stream.next()).value).toEqual([['é']]);
        expect((await stream.next()).done).toBe(true);
      } finally {
        await stream.return();
      }
    }
  });

  test('keeps filter values isolated from caller mutation between chunks', async () => {
    const value = Buffer.from('Érico');
    const values = [value];
    const where = csv.column(1).isOneOf(values);
    const rows: string[][] = [];
    for await (const batch of csv.rows(filtersPath, { chunkSize: 1, delimiter: ';', encoding: 'latin1', where })) {
      rows.push(...batch);
      value.fill(0);
      values.push(Buffer.from('João'));
    }
    expect(rows).toEqual([filterRows[0] ?? [], filterRows[3] ?? []]);
  });

  test('retains every Latin1 code point across quoted chunk boundaries and batch destruction', async () => {
    for (const chunkSize of [1, 2, 7, 64, 1024]) {
      expect(await collect(bytesPath, { chunkSize })).toEqual(byteRows);
      expect(await collect(bytesPath, { chunkSize, fixedColumns: 3 })).toEqual(byteRows);
      expect(await collect(bytesPath, { chunkSize, columns: [2, 0, 1, 9] })).toEqual(
        byteRows.map((row) => [row[2] ?? '', row[0] ?? '', row[1] ?? '', '']),
      );
      expect(await collect(bytesPath, { chunkSize, columns: [] })).toEqual([[], []]);
    }
  });

  test('retains short Latin-1 fields with byte pairs in either order', async () => {
    const path = join(directory, 'short-fields.csv');
    const expected = Array.from({ length: 256 }, (_, byte) => {
      const a = String.fromCharCode(byte);
      const b = String.fromCharCode(255 - byte);
      return ['', a, a + b, b + a, a + b + a, b + a + a + b, (a + b).repeat(4)];
    });
    const records = expected.map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(';'));
    const input = Buffer.from(`${records.join('\n')}\n`, 'latin1');
    await Bun.write(path, input);
    for (const chunkSize of [37, input.length]) {
      const retained: string[][] = [];
      for await (const batch of csv.rows(path, { chunkSize, delimiter: ';', encoding: 'latin1', reuseArrays: true })) {
        for (const row of batch) {
          retained.push(row.slice());
        }
      }
      expect(retained).toEqual(expected);
    }
  });

  test('retains long Latin-1 fields that end at or just past the decode window', async () => {
    // The four-byte first field opens a 1 KiB window. The second field ends at the boundary or one byte past it.
    const expected = [
      ['café', `${'ü'.repeat(1016)}ÿ`, 'first'],
      ['João', `${'ñ'.repeat(1017)}à`, 'second'],
    ];
    async function* chunks(): AsyncGenerator<Uint8Array> {
      for (const row of expected) {
        yield Buffer.from(`"${row.join('";"')}"\n`, 'latin1');
      }
    }
    for (const maxBatchRows of [undefined, 1]) {
      const batches = await Array.fromAsync(csv.rows(chunks(), {
        delimiter: ';',
        encoding: 'latin1',
        fixedColumns: 3,
        maxBatchRows,
      }));
      expect(batches).toEqual(expected.map((row) => [row]));
    }
  });

  test('retains Latin-1 fields across decoding windows, large fields, and reused batches', async () => {
    const path = join(directory, 'latin1-windows.csv');
    const expected = Array.from({ length: 80 }, (_, i) => [
      `é${i}ÿ`,
      'ü'.repeat(64),
      i % 3 === 0 ? 'ñ'.repeat(1100) : 'a"b',
      'à'.repeat(65),
      'x\0\x80',
    ]);
    const input = expected.map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(';')).join('\n');
    await Bun.write(path, Buffer.from(input, 'latin1'));
    for (const chunkSize of [4096, 16_384]) {
      const retained: string[][] = [];
      for await (const batch of csv.rows(path, { encoding: 'latin1', delimiter: ';', chunkSize, reuseArrays: true })) {
        for (const row of batch) {
          retained.push(row.slice());
        }
      }
      expect(retained).toEqual(expected);
    }
  });

  test('keeps mixed quoted-span rows correct through rejection, reuse and iterator completion', async () => {
    const binary = '\0\x80\x9fÿ';
    const path = join(directory, 'quoted-span-mixed.csv');
    const input = [
      `"keep";"first";"${binary}";""\n`,
      '"drop";"rejected";"ignored";"ignored"\n',
      '"keep";"";"";""\n',
      '"keep";"escaped ""quote""";"line\nbreak";"tail"\n',
      '"keep";"ragged"\n',
      '"keep";"crlf";"é";"end"\r\n',
      '"keep";"eof";"\0ÿ";"last"',
    ].join('');
    const expected = [
      ['keep', 'first', binary, ''],
      ['keep', '', '', ''],
      ['keep', 'escaped "quote"', 'line\nbreak', 'tail'],
      ['keep', 'ragged'],
      ['keep', 'crlf', 'é', 'end'],
      ['keep', 'eof', '\0ÿ', 'last'],
    ];

    await Bun.write(path, Buffer.from(input, 'latin1'));
    for (const chunkSize of [1, 17, 64, input.length]) {
      const stream = csv.rows(path, {
        chunkSize,
        delimiter: ';',
        encoding: 'latin1',
        reuseArrays: true,
        where: csv.column(0).equals('keep'),
      });
      const snapshots: string[][] = [];
      for await (const batch of stream) {
        for (const row of batch) {
          snapshots.push(row.slice());
        }
      }
      expect(snapshots).toEqual(expected);
    }
  });

  test('validates physical Latin1 rows before projection and filtering', async () => {
    const path = join(directory, 'fixed.csv');
    const where = csv.column(0).equals('café');
    const data = 'drop;"a;""b\r\nc";x\r\ncafé;ÿ;\r\ncafé;"é;à";z';
    await Bun.write(path, Buffer.from(data, 'latin1'));
    for (const chunkSize of [1, 1024]) {
      const options = { chunkSize, fixedColumns: 3, where };
      expect(await collect(path, options)).toEqual([['café', 'ÿ', ''], ['café', 'é;à', 'z']]);
      expect(await collect(path, { ...options, columns: [1] })).toEqual([['ÿ'], ['é;à']]);
      expect(await collect(path, { ...options, columns: [2, 0] })).toEqual([['', 'café'], ['z', 'café']]);
      expect(await collect(path, { ...options, columns: [] })).toEqual([[], []]);
    }

    for (const invalid of ['drop;"too;short"', '"drop";x;y;"z"\r\n', 'café;x', 'café;x;y;z\n']) {
      await Bun.write(path, Buffer.from(`${data}\r\n${invalid}`, 'latin1'));
      for (const chunkSize of [1, 1024]) {
        await rejects(collect(path, { chunkSize, fixedColumns: 3, columns: [0], where }), /fixed row column count mismatch/);
      }
    }
  });

  test('checks the width of quoted Latin1 records before evaluating ASCII filters', async () => {
    const path = join(directory, 'fixed-quoted.csv');
    const where = csv.all(csv.column(0).equals('keep'), csv.column(2).doesNotEqual('X'));
    const options = { fixedColumns: 3, where };
    const valid = '"keep";"é;à";""\n"drop";"a";"b"\n"keep";"a""b";"y"\n';
    await Bun.write(path, Buffer.from(valid, 'latin1'));
    for (const chunkSize of [1, 1024]) {
      expect(await collect(path, { ...options, chunkSize })).toEqual([['keep', 'é;à', ''], ['keep', 'a"b', 'y']]);
    }

    for (const invalid of ['"drop";"x"', '"keep";"x"', '"keep";"x";"X";"extra"', '"keep";"x";"y";"extra"']) {
      await Bun.write(path, Buffer.from(`${valid}${invalid}\n`, 'latin1'));
      for (const chunkSize of [1, 1024]) {
        await rejects(collect(path, { ...options, chunkSize }), /fixed row column count mismatch/);
      }
    }
  });

  test('rejects invalid Latin1 fixed column counts before native conversion', async () => {
    for (const fixedColumns of [0, 1.5, 0x1_0000_0001]) {
      await rejects(collect(bytesPath, { fixedColumns }), /fixed column count out of range/);
    }
  });

  test('keeps public native batch fields UTF-8 encoded', async () => {
    const rows: string[][] = [];
    for await (const batch of csv.batches(bytesPath, { delimiter: ';', encoding: 'latin1', chunkSize: 7 })) {
      try {
        for (const row of batch.rows()) {
          rows.push(row);
        }
        if (batch.rowCount > 0 && rows.length === 1) {
          expect(batch.fieldBuffer(0, 1)).toEqual(Buffer.from(allBytes, 'utf8'));
        }
      } finally {
        batch.close();
      }
    }
    expect(rows).toEqual(byteRows);
  });

  test('preserves UTF-8 filter values, Unicode regexes, boolean programs and missing columns', async () => {
    const cases: readonly [CsvFilter, readonly number[]][] = [
      [csv.column(1).equals('Érico'), [0, 3]],
      [csv.column(1).equals(Buffer.from('Érico')), [0, 3]],
      [csv.column(1).doesNotEqual('Érico'), [1, 2]],
      [csv.column(1).isOneOf(['Åsa', 'João', 'x', 'y', 'z', 'a', 'b', 'c', 'd', 'e']), [1, 2]],
      [csv.column(1).isNoneOf(['Åsa', 'João']), [0, 3]],
      [csv.column(2).startsWith('Sã'), [0, 2]],
      [csv.column(1).hasMatch(/^érico$/iu), [0, 3]],
      [csv.column(1).equals('€'), []],
      [csv.column(1).equals(Uint8Array.of(0xc9)), []],
      [csv.all(csv.column(2).equals('São'), csv.not(csv.column(1).equals('Åsa'))), [0]],
      [csv.any(csv.column(2).equals('São'), csv.column(1).equals('João')), [0, 1, 2]],
      [csv.not(csv.column(2).equals('São')), [1]],
    ];
    for (const [where, indexes,] of cases) {
      for (const chunkSize of [1, 7, 1024]) {
        const expected = indexes.map((index) => filterRows[index] ?? []);
        expect(await collect(filtersPath, { chunkSize, where })).toEqual(expected);
        expect(await collect(filtersPath, { chunkSize, columns: [3, 1, 9], where })).toEqual(
          expected.map((row) => [row?.[3] ?? '', row?.[1] ?? '', '']),
        );
      }
    }
  });

  test('retains strict, schema and fixed-column validation', async () => {
    expect.assertions(3);
    for (const options of [{ strict: true }, { fixedColumns: 4 }, { strict: true, expectedHeaders: ['wrong'] }] as const) {
      try {
        await collect(filtersPath, options);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
    }
  });
});
