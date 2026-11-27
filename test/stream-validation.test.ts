import {
  expect,
  test,
} from 'bun:test';
import assert from 'node:assert/strict';
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import {
  csv,
  NativeCsvParser,
} from '../src/index.ts';

async function* bytes(input: Uint8Array, width = 1) {
  for (let i = 0; i < input.length; i += width) {
    yield input.subarray(i, i + width);
  }
}

const format = { delimiter: ',', encoding: 'utf8', compression: 'none' } as const;

test('delimiters must fit the parser encoding', async () => {
  await assert.rejects(csv.parse(Buffer.from('left§right'), { delimiter: '§' }), /one utf8 byte/);
  await assert.rejects(csv.count(bytes(Buffer.from('left,right')), { delimiter: 'Ĭ' }), /one utf8 byte/);
  for (const encoding of ['utf8', 'latin1'] as const) {
    expect(() => new NativeCsvParser({ encoding, delimiter: 'Ĭ' })).toThrow('one');
  }
  const input = Buffer.from('left§right', 'latin1');
  expect((await Array.fromAsync(csv.rows(bytes(input), { delimiter: '§', encoding: 'latin1' }))).flat()).toEqual([['left', 'right']]);
});

test('strict schema requires a non-negative safe integer for minDataRows', async () => {
  const input = Buffer.from('id,name\n1,Ada\n');
  const options = { ...format, strict: true } as const;
  expect(await csv.count(bytes(input), { ...options, minDataRows: 0 })).toBe(2);
  await assert.rejects(
    csv.count(bytes(input), { ...options, minDataRows: Number.MAX_SAFE_INTEGER }),
    /expected at least 9007199254740991 data row\(s\), got 1/,
  );
  await assert.rejects(csv.count(bytes(input), { ...options, minDataRows: Number.MAX_SAFE_INTEGER + 1 }), {
    name: 'RangeError',
    message: 'minDataRows must be a non-negative safe integer: 9007199254740992',
  });
});

test('strict filters validate the physical header and every consumed row', async () => {
  const options = {
    ...format,
    strict: true,
    expectedHeaders: ['id', 'name'],
    minDataRows: 2,
    where: csv.column(0).equals('keep'),
  } as const;
  const data = Buffer.from('id,name\r\ndrop,"two\nlines"\r\nkeep,"a""b"');
  for (const width of [1, 5, data.length]) {
    expect(await csv.count(bytes(data, width), options)).toBe(1);
    const rows = [];
    for await (using batch of csv.batches(bytes(data, width), { ...options, columns: [1] })) {
      rows.push(...batch.rows());
    }
    expect(rows).toEqual([['a"b']]);
  }
  for (const suffix of ['\ndrop,x"y', '\ndrop', '\ndrop,"open']) {
    await assert.rejects(csv.count(bytes(Buffer.concat([data, Buffer.from(suffix)])), options), /record 4, field [12]/);
  }
  await assert.rejects(csv.count(bytes(data), { ...options, expectedHeaders: ['ID', 'name'] }), /record 1, field 1/);
  await assert.rejects(csv.count(bytes(data), { ...options, minDataRows: 3 }), /got 2/);
  using parser = new NativeCsvParser({ strict: true, expectedHeaders: ['a'], filters: [{ column: 0, value: 'x' }] });
  expect(parser.writeCount(Buffer.from('a\nx\n'), true)).toBe(1);
  parser.reset();
  expect(() => parser.writeCount(Buffer.from('b\n'), true)).toThrow('record 1');
  const quoted = Buffer.from('"id","name"\n"skip","a"\n"drop","b"\n"keep","c"\n"drop"\n');
  using filtered = new NativeCsvParser({
    delimiter: ',',
    strict: true,
    expectedHeaders: ['id', 'name'],
    skipRows: 2,
    filters: [{ column: 0, value: 'keep' }],
  });
  expect(() => filtered.write(quoted, true)).toThrow('record 5, field 1');
  expect(() => filtered.endCount()).toThrow('record 5, field 1');
  const latin = Buffer.from('"café","nom"\n"été","élève"\n', 'latin1');
  const latinOptions = {
    strict: true,
    encoding: 'latin1',
    expectedHeaders: ['café', 'nom'],
    where: csv.column(0).equals('été'),
    columns: [1] as const,
    transform: [csv.column(1).upper()],
  } as const;
  expect((await Array.fromAsync(csv.rows(bytes(latin), latinOptions))).flat()).toEqual([['ÉLÈVE']]);
});

test('strict counts validate fully quoted records before skipping, filtering, and limiting', async () => {
  const records = ['"status","city"', '"drop","X"', '"keep","São\nPaulo"', '"keep","EX"', '"keep","A""B"'];
  const options = {
    delimiter: ',',
    strict: true,
    skipRows: 1,
    expectedHeaders: ['status', 'city'],
    minDataRows: 4,
    where: csv.all(csv.column(0).equals('keep'), csv.column(1).doesNotEqual('EX')),
  } as const;
  for (const encoding of ['latin1', 'utf8'] as const) {
    const input = Buffer.from([...records, '"drop"', ''].join('\n'), encoding);
    for (const width of [1, 19, input.length]) {
      expect(await csv.count(bytes(input, width), { ...options, encoding, limit: 2 })).toBe(2);
      await assert.rejects(
        csv.count(bytes(input, width), { ...options, encoding }),
        /strict CSV row column count mismatch at record 6, field 1/,
      );
    }
  }
  using parser = new NativeCsvParser({ delimiter: ',', strict: true, fixedColumns: 2, skipRows: 1 });
  expect(() => parser.writeCount(Buffer.from('"skip"\n'))).toThrow('fixed row column count mismatch at record 1, field 1');
  parser.reset();
  expect(parser.writeCount(Buffer.from('"a","b"\n"c","d"\n"e","f"'), true)).toBe(2);
});

test('strict counts handle long quoted fields and mixed record endings in one write', () => {
  const long = `"keep","${'a'.repeat(65_536)}"\r\n`;
  const short = '"keep","x"\n';
  using parser = new NativeCsvParser({ delimiter: ',', strict: true, filters: [{ column: 0, value: 'keep' }] });
  for (const data of [long + short, short + long]) {
    parser.reset();
    expect(parser.writeCount(Buffer.from(data))).toBe(2);
    expect(() => parser.writeCount(Buffer.from('"drop"\n'), true)).toThrow('record 3, field 1');
  }
});

test('relaxed filtered counts agree across complete and split quoted records', async () => {
  const input = Buffer.from(
    '"keep","skip"\n"keep","São\nPaulo"\n"drop","X"\n"keep","EX"\n"keep","A""B"\n"keep"\n"drop","X"\r\n"keep","last"',
    'latin1',
  );
  const options = {
    ...format,
    encoding: 'latin1',
    skipRows: 1,
    where: csv.all(csv.column(0).equals('keep'), csv.column(1).doesNotEqual('EX')),
  } as const;
  for (const width of [1, 17, input.length]) {
    expect(await csv.count(bytes(input, width), options)).toBe(3);
    expect(await csv.count(bytes(input, width), { ...options, limit: 1 })).toBe(1);
    await assert.rejects(csv.count(bytes(input, width), { ...options, fixedColumns: 2 }), /column count mismatch/);
  }
});

test('complete quoted CRLF records preserve payload and consume both terminator bytes', async () => {
  const input = Buffer.from(
    '"drop","skip"\r\n"keep","abc"\r\n"keep","café"\r\n"keep","a\r\nb"\r\n"keep","c""d"\r\n"keep","lone"\r"keep","last"',
    'latin1',
  );
  const options = {
    ...format,
    encoding: 'latin1',
    fixedColumns: 2,
    where: csv.column(0).equals('keep'),
  } as const;
  const values = ['abc', 'café', 'a\r\nb', 'c"d', 'lone', 'last'];
  const expected = values.map((value) => ['keep', value]);
  const cleanup = [csv.transform().trim().upper().unaccent().on(1)];
  const transformed = ['ABC', 'CAFE', 'A\r\nB', 'C"D', 'LONE', 'LAST'].map((value) => ['keep', value]);
  for (const width of [1, input.indexOf(13) + 1, input.length]) {
    expect(await csv.count(bytes(input, width), options)).toBe(values.length);
    expect(await csv.count(bytes(input, width), { ...options, strict: true })).toBe(values.length);
    expect((await Array.fromAsync(csv.rows(bytes(input, width), options))).flat()).toEqual(expected);
    expect((await Array.fromAsync(csv.rows(bytes(input, width), { ...options, transform: cleanup }))).flat()).toEqual(transformed);
    const rows = [];
    for await (using batch of csv.batches(bytes(input, width), options)) {
      rows.push(...batch.rows());
    }
    expect(rows).toEqual(expected);
  }
});

test.each(['latin1', 'utf8'] as const)('sparse quoted projection preserves field order and missing columns (%s)', async (encoding) => {
  const input = Buffer.from(
    '"keep","café","x"\n"drop","skip","x"\n"keep","été"\n"keep","a""b",""\r\n"keep","last","z"',
    encoding,
  );
  const options = {
    ...format,
    encoding,
    columns: [2, 1, 4, 0] as const,
    where: csv.column(0).equals('keep'),
  } as const;
  const expected: [string, string, string, string][] = [
    ['x', 'café', '', 'keep'],
    ['', 'été', '', 'keep'],
    ['', 'a"b', '', 'keep'],
    ['z', 'last', '', 'keep'],
  ];
  for (const width of [1, 29, input.length]) {
    expect((await Array.fromAsync(csv.rows(bytes(input, width), options))).flat()).toEqual(expected);
    const rows = [];
    for await (using batch of csv.batches(bytes(input, width), options)) {
      rows.push(...batch.rows());
      expect(batch.totalFields).toBe(batch.rowCount * options.columns.length);
      expect(batch.data()).toEqual(Buffer.from(batch.rows().flat().join('')));
    }
    expect(rows).toEqual(expected);
  }
  const invalidWidth = Buffer.from('"keep","a","b"\n"drop","x"\n');
  await assert.rejects(async () => {
    for await (using _batch of csv.batches(bytes(invalidWidth, invalidWidth.length), { ...options, fixedColumns: 3 })) {
      /* Consume all physical rows, including rejected rows. */
    }
  }, /column count mismatch/);
});

test('filtered counts preserve quoted fields across mask positions and line endings', async () => {
  const records = Array.from({ length: 64 }, (_, lane) => {
    const value = lane % 2 === 0 ? 'keep' : 'drop';
    const field = 'x'.repeat(64 + lane) + (lane % 7 === 0 ? '""z' : '');
    return `"${field}","${value}","tail"${lane % 3 === 0 ? '\r\n' : '\n'}`;
  });
  const input = Buffer.from(records.join(''));
  const options = { ...format, fixedColumns: 3, where: csv.column(1).equals('keep') };
  for (const width of [17, 64, 65, input.length]) {
    expect(await csv.count(bytes(input, width), options)).toBe(32);
  }
});

test('maxRecordBytes measures quoted payload, escaped quotes and separators across writes', async () => {
  const record = 'a,"b\n""c"';
  const data = Buffer.from(`${record}\r\n${record}\n${record}`);
  for (const width of [1, 2, 7, data.length]) {
    for (const strict of [false, true]) {
      const options = { ...format, strict, maxRecordBytes: record.length };
      expect(await csv.count(bytes(data, width), options)).toBe(3);
      expect((await Array.fromAsync(csv.rows(bytes(data, width), options))).flat()).toEqual(
        Array.from({ length: 3 }, () => ['a', 'b\n"c']),
      );
      await assert.rejects(
        csv.count(bytes(data, width), { ...options, maxRecordBytes: record.length - 1 }),
        /maxRecordBytes.*record 1, field 2/,
      );
    }
  }
  for (const maxRecordBytes of [0, -1, 1.5, Infinity]) {
    expect(() => new NativeCsvParser({ maxRecordBytes })).toThrow('positive safe integer');
  }
  const input = Buffer.from('a,b\nno,oversize\n');
  for (const options of [{ where: csv.column(0).equals('a') }, { skipRows: 2 }]) {
    await assert.rejects(csv.count(bytes(input), { ...format, ...options, maxRecordBytes: 5 }), /record 2, field 2/);
  }
  expect(await csv.count(bytes(input, input.length), { ...format, maxRecordBytes: 5, limit: 1 })).toBe(1);
  const raw = { ...format, quote: false, recordDelimiter: '\n', output: 'raw-records', maxRecordBytes: 3 } as const;
  for (const width of [1, input.length]) {
    await assert.rejects(async () => {
      for await (using _batch of csv.batches(bytes(input, width), raw)) {
        /* consume each record */
      }
    }, /record 2, field 2/);
  }
  using reusable = new NativeCsvParser({ delimiter: ',', maxRecordBytes: 2 });
  expect(() => reusable.write(Buffer.from('abc'))).toThrow('record 1, field 1');
  reusable.reset();
  expect(reusable.write(Buffer.from('xy'), true)).toEqual([['xy']]);
  const unicode = Buffer.from('é,é\n', 'utf16le');
  expect(await csv.count(bytes(unicode), { encoding: 'utf-16le', maxRecordBytes: 5 })).toBe(1);
  await assert.rejects(csv.count(bytes(unicode), { encoding: 'utf-16le', maxRecordBytes: 4 }), /record 1, field 2/);
});

test('byte streams share probing, decompression, replay and early cancellation', async () => {
  const plain = Buffer.from('\uFEFFid;name\n1;café\n');
  const gzip = gzipSync(plain);
  for (const compression of ['gzip', 'auto'] as const) {
    expect((await Array.fromAsync(csv.rows(bytes(gzip), { compression, delimiter: 'auto' }))).flat()).toEqual([['id', 'name'], [
      '1',
      'café',
    ]]);
  }
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.from('a,b\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  expect(await csv.count(stream, { ...format, limit: 1 })).toBe(1);
  expect(cancelled).toBe(true);
  await assert.rejects(csv.count(bytes(Buffer.from([80, 75, 3, 4]))), /ZIP input requires a regular file/);
  await assert.rejects(csv.count(bytes(plain), { compression: { format: 'zip', entry: '*' } }), /ZIP input requires a regular file/);
  async function* textChunks() {
    yield 'text';
  }
  // @ts-expect-error External iterators must yield bytes.
  await assert.rejects(csv.count(textChunks()), /Uint8Array/);
  const reused = Buffer.alloc(1);
  async function* borrowed() {
    yield new Uint8Array(0);
    for (const value of plain) {
      reused[0] = value;
      yield reused;
    }
  }
  expect((await Array.fromAsync(csv.rows(borrowed(), { delimiter: 'auto' }))).flat()).toEqual([['id', 'name'], ['1', 'café']]);
});

test('delimiter probing treats quotes inside unquoted fields as literal bytes', async () => {
  const data = Buffer.from('a"b,c\nfoo,"a""b\nc"\n');
  const expected = [['a"b', 'c'], ['foo', 'a"b\nc']];
  for (const encoding of ['auto', 'utf8'] as const) {
    const options = { encoding, delimiter: 'auto' } as const;
    expect((await Array.fromAsync(csv.rows(bytes(data), options))).flat()).toEqual(expected);
    expect(await csv.count(bytes(data), options)).toBe(2);
    const records = [];
    for await (using batch of csv.batches(bytes(data), options)) {
      records.push(...batch.rows());
    }
    expect(records).toEqual(expected);
  }
});

test('delimiter probing interprets quotes using each candidate separator', async () => {
  for (const encoding of ['auto', 'utf8'] as const) {
    const options = { encoding, delimiter: 'auto' } as const;
    const literal = Buffer.from('a:"b,c\nfoo,bar\n');
    expect((await Array.fromAsync(csv.rows(bytes(literal), options))).flat()).toEqual([['a:"b', 'c'], ['foo', 'bar']]);

    // Commas inside semicolon-quoted fields have a stable count of their own.
    const quoted = Buffer.from('id;"a,b,c,d"\n1;"x,y,z,w"\n');
    expect((await Array.fromAsync(csv.rows(bytes(quoted), options))).flat()).toEqual([['id', 'a,b,c,d'], ['1', 'x,y,z,w']]);
    const atSign = Buffer.from('id@"a,b"\n1@"x,y"\n');
    expect((await Array.fromAsync(csv.rows(bytes(atSign), options))).flat()).toEqual([['id', 'a,b'], ['1', 'x,y']]);
  }
});

test('explicit UTF-8 skips one BOM across chunks and preserves partial signatures', async () => {
  const cases: [Uint8Array, string[][]][] = [
    [Buffer.from('\uFEFF"first\nsecond",x\n'), [['first\nsecond', 'x']]],
    [Buffer.from('\uFEFF\uFEFFdata\n'), [['\uFEFFdata']]],
    [Buffer.from('ï,data\n'), [['ï', 'data']]],
    [Buffer.from([0xef, 0xbb, 0xbe]), [['\uFEFE']]],
    [Buffer.from([0xef, 0xbb]), [['\uFFFD']]],
  ];
  for (const [input, expected,] of cases) {
    for (const width of [1, input.byteLength]) {
      expect((await Array.fromAsync(csv.rows(bytes(input, width), format))).flat()).toEqual(expected);
    }
  }

  const rawOptions = { ...format, output: 'raw-records', quote: false, recordDelimiter: '\n' } as const;
  const bom = Buffer.from('\uFEFFid,name\n');
  const rawRows: Buffer[] = [];
  for await (using batch of csv.batches(bytes(bom), rawOptions)) {
    rawRows.push(Buffer.from(batch.rowBytes(0)));
  }
  expect(rawRows).toEqual([bom]);
});

test('automatic stream compression distinguishes printable zlib headers from plain CSV', async () => {
  const plain = Buffer.from('H,name\n1,A\vda\n');
  const deflated = deflateSync(plain, { level: 2 });
  expect(deflated.subarray(0, 2).toString()).toBe('x^');
  for (const input of [plain, deflated]) {
    for (const width of [1, input.length]) {
      expect((await Array.fromAsync(csv.rows(bytes(input, width)))).flat()).toEqual([['H', 'name'], ['1', 'A\vda']]);
    }
  }
});

test('automatic stream compression recognizes split Zstandard and ZIP signatures', async () => {
  const zstd = zstdCompressSync(Buffer.from('a,b\n'));
  const skippable = Buffer.from([0x5f, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
  for (const input of [zstd, Buffer.concat([skippable, zstd])]) {
    expect((await Array.fromAsync(csv.rows(bytes(input)))).flat()).toEqual([['a', 'b']]);
  }
  await assert.rejects(csv.rows(bytes(Buffer.from([0x50, 0x4b, 5, 6]))).next(), /ZIP input requires a regular file/);
});

test('automatic stream compression yields a short plain row before pulling again', async () => {
  for (const row of ['', 'a', 'H', 'P', 'PK', 'P*', '(']) {
    const input = Buffer.from(`${row}\n`);
    for (const width of [1, input.length]) {
      let closed = false;
      async function* source() {
        try {
          yield* bytes(input, width);
          throw new Error('read past the requested row');
        } finally {
          closed = true;
        }
      }
      expect((await Array.fromAsync(csv.rows(source(), { delimiter: ',', encoding: 'utf8', limit: 1 }))).flat()).toEqual([[row]]);
      expect(closed).toBe(true);
    }
  }
});

test('compressed stream limits return before pulling more input', async () => {
  for (
    const [compression, compress,] of [
      ['gzip', gzipSync],
      ['auto', gzipSync],
      ['deflate', deflateSync],
      ['deflate-raw', deflateRawSync],
      ['brotli', brotliCompressSync],
      ['zstd', zstdCompressSync],
    ] as const
  ) {
    for (const repeat of [1, 35_000]) {
      let closed = false;
      async function* source() {
        try {
          yield compress(Buffer.from('a,b\n'.repeat(repeat)));
          throw new Error('unexpected read after complete rows');
        } finally {
          closed = true;
        }
      }
      expect(await csv.count(source(), { ...format, compression, limit: 1 })).toBe(1);
      expect(closed).toBe(true);
    }
  }
  await assert.rejects(csv.count(bytes(Buffer.from('broken')), { ...format, compression: 'gzip' }));
});

test('full reads reject trailing bytes from compressed streams regardless of chunk boundaries', async () => {
  const csvBytes = Buffer.from('id,name\n1,Ada\n');
  const suffix = Buffer.from('extra');
  for (
    const [compression, compress,] of [
      ['deflate', deflateSync],
      ['deflate-raw', deflateRawSync],
      ['brotli', brotliCompressSync],
      ['zstd', zstdCompressSync],
    ] as const
  ) {
    const data = compress(csvBytes);
    const withSuffix = Buffer.concat([data, suffix]);
    for (const width of [data.length, withSuffix.length]) {
      await assert.rejects(
        csv.count(bytes(withSuffix, width), { ...format, compression }),
        /Trailing junk/,
      );
    }
    const reused = new Uint8Array(1);
    async function* borrowed() {
      for (const byte of data) {
        reused[0] = byte;
        yield reused;
      }
    }
    expect((await Array.fromAsync(csv.rows(borrowed(), { ...format, compression }))).flat()).toEqual([['id', 'name'], ['1', 'Ada']]);
  }
  const gzip = gzipSync(csvBytes);
  await assert.rejects(
    csv.count(bytes(Buffer.concat([gzip, Buffer.alloc(4)]), gzip.length), { ...format, compression: 'gzip' }),
    /inflate failed/,
  );
  for (const [compression, compress,] of [['gzip', gzipSync], ['zstd', zstdCompressSync]] as const) {
    const member = compress(csvBytes);
    const concatenated = Buffer.concat([member, member]);
    expect(await csv.count(bytes(concatenated), { ...format, compression })).toBe(4);
    const truncated = concatenated.subarray(0, -1);
    for (const width of [member.length, truncated.length]) {
      await assert.rejects(csv.count(bytes(truncated, width), { ...format, compression }), /unexpected end of file/);
    }
  }
});

test('a failing byte source is closed and its read error reaches the caller', async () => {
  for (const compression of ['auto', 'none', 'gzip', 'zstd'] as const) {
    let closed = 0;
    const failure = new Error('read failed');
    const source = {
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(failure),
          return: () => {
            ++closed;
            return Promise.resolve({ done: true, value: undefined } as const);
          },
        };
      },
    };
    await assert.rejects(csv.count(source, { ...format, compression }), (error) => error === failure);
    expect(closed).toBe(1);
  }
});
