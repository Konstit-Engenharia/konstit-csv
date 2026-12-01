import {
  afterAll,
  beforeAll,
  expect,
  spyOn,
  test,
} from 'bun:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {
  appendFile,
  mkdtemp,
  open,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { csv } from '../src/api.ts';
import {
  FILE_PROBE_SIZE,
  prepareCsvFileInput,
  probeCompression,
  probeCsvFileFormat,
  readCsvFileChunks,
} from '../src/file-stream.ts';
import { parseCsvFile } from '../src/files.ts';
import { readGzipFileChunks } from '../src/gzip-reader.ts';
import { inspectCsvFile } from '../src/inspect-file.ts';
import { native } from '../src/native.ts';
import { CsvStrictSchemaValidator } from '../src/strict-schema.ts';
import { readZipEntryChunks } from '../src/zip-entry.ts';
import {
  NativeZipReader,
  readZipDirectory,
} from '../src/zip-reader.ts';
import { createZip } from './zip-fixture.ts';

let directory: string;
let zip: string;
const zipOptions = { format: 'zip', entry: 'rows.csv' } as const;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-input-boundaries-'));
  zip = join(directory, 'rows.zip');
  await Bun.write(zip, createZip([{ name: zipOptions.entry, data: Buffer.from('x,y\n'), method: 0 }]));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

test('a rejected header closes its native batch, including an unterminated final record', async () => {
  const path = join(directory, 'header.csv');
  for (const header of ['x,y\n', 'x,y']) {
    await Bun.write(path, header);
    const iterator = csv.batches(path, { strict: true, expectedHeaders: ['a', 'b'] });
    using validate = spyOn(CsvStrictSchemaValidator.prototype, 'validateHeader');
    await assert.rejects(iterator.next(), /header mismatch at column 0/);
    expect(validate.mock.calls[0]?.[0].closed).toBe(true);
  }
});

test('file input with an explicit format can only be opened once', async () => {
  const path = join(directory, 'fixed.csv');
  await Bun.write(path, 'a,b\n');
  await using input = await prepareCsvFileInput(path, { encoding: 'utf8', delimiter: ',' });
  expect(Buffer.concat(await Array.fromAsync(input.chunks())).toString()).toBe('a,b\n');
  expect(() => input.chunks()).toThrow('can only be read once');
});

const inputOptions = { compression: 'none', delimiter: ',' } as const;
const completeProbe = Buffer.alloc(FILE_PROBE_SIZE, 'a,b\n');

function trackedByteSource(chunks: Iterable<Uint8Array>, closeError?: Error) {
  const calls = { opened: 0, pulled: 0, closed: 0 };
  const source = {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array, void> {
      ++calls.opened;
      const iterator = chunks[Symbol.iterator]();
      return {
        next() {
          ++calls.pulled;
          return Promise.resolve(iterator.next());
        },
        return() {
          ++calls.closed;
          iterator.return?.();
          return closeError === undefined ? Promise.resolve({ done: true, value: undefined }) : Promise.reject(closeError);
        },
      };
    },
  };
  return { source, calls };
}

test('a second prefix read is rejected and leaves the first prefix available for replay', async () => {
  const prefix = Buffer.from('a,b\n');
  const rest = Buffer.from('c,d\n');
  const { source, calls } = trackedByteSource([prefix, rest]);
  await using input = await prepareCsvFileInput(source, { ...inputOptions, encoding: 'utf8' });

  const inspected = await input.readPrefix(async (next) => {
    const chunk = await next();
    assert(chunk.done !== true);
    return { value: chunk.value, replay: [chunk.value][Symbol.iterator]() };
  });
  expect(inspected).toEqual(prefix);
  await assert.rejects(input.readPrefix(() => assert.fail('second inspector ran')), /CSV input prefix has already been read/);
  expect(await Array.fromAsync(input.chunks())).toEqual([prefix, rest]);
  expect(calls).toEqual({ opened: 1, pulled: 3, closed: 1 });
});

test('closing during prefix inspection rejects the prefix read and closes the source once', async () => {
  const { source, calls } = trackedByteSource([Buffer.from('a,b\n')]);
  await using input = await prepareCsvFileInput(source, { ...inputOptions, encoding: 'utf8' });

  await assert.rejects(
    input.readPrefix(async (next) => {
      const chunk = await next();
      assert(chunk.done !== true);
      await input[Symbol.asyncDispose]();
      return { value: chunk.value, replay: [chunk.value][Symbol.iterator]() };
    }),
    /CSV file input is closed/,
  );
  expect(() => input.chunks()).toThrow('CSV file input can only be read once');
  expect(calls).toEqual({ opened: 1, pulled: 1, closed: 1 });
});

test.each(['utf8', 'auto'] as const)('disposing %s input before claiming chunks prevents reads', async (encoding) => {
  const { source, calls } = trackedByteSource([completeProbe]);
  await using input = await prepareCsvFileInput(source, { ...inputOptions, encoding });
  await input[Symbol.asyncDispose]();
  await input[Symbol.asyncDispose]();
  expect(() => input.chunks()).toThrow();
  const probed = Number(encoding === 'auto');
  expect(calls).toEqual({ opened: probed, pulled: probed, closed: probed });
});

test.each(['utf8', 'auto'] as const)('disposing claimed %s input before its first pull ends the iterator', async (encoding) => {
  const { source, calls } = trackedByteSource([completeProbe]);
  await using input = await prepareCsvFileInput(source, { ...inputOptions, encoding });
  const iterator = input.chunks()[Symbol.asyncIterator]();
  await input[Symbol.asyncDispose]();
  expect((await iterator.next()).done).toBe(true);
  const probed = Number(encoding === 'auto');
  expect(calls).toEqual({ opened: probed, pulled: probed, closed: probed });
});

test('return before the first consumer pull releases a probed source', async () => {
  const { source, calls } = trackedByteSource([completeProbe, Buffer.from('c,d\n')]);
  await using input = await prepareCsvFileInput(source, inputOptions);
  const iterator = input.chunks()[Symbol.asyncIterator]();
  await iterator.return?.();
  expect(calls).toEqual({ opened: 1, pulled: 1, closed: 1 });
  expect((await iterator.next()).done).toBe(true);
});

test.each(['return', 'dispose'] as const)('early %s closes the source while replay is suspended', async (action) => {
  const first = completeProbe.subarray(0, FILE_PROBE_SIZE / 2);
  const second = completeProbe.subarray(first.length);
  const { source, calls } = trackedByteSource([first, second, Buffer.from('c,d\n')]);
  await using input = await prepareCsvFileInput(source, inputOptions);
  const iterator = input.chunks()[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual(first);
  if (action === 'return') {
    await iterator.return?.();
  } else {
    await input[Symbol.asyncDispose]();
  }
  expect((await iterator.next()).done).toBe(true);
  await input[Symbol.asyncDispose]();
  expect(calls).toEqual({ opened: 1, pulled: 2, closed: 1 });
});

test('disposal and early return share cleanup while a pull is pending', async () => {
  const pulling = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Uint8Array>();
  let closed = 0;
  async function* source(): AsyncGenerator<Uint8Array, void> {
    try {
      pulling.resolve();
      yield await pending.promise;
    } finally {
      ++closed;
    }
  }
  await using input = await prepareCsvFileInput(source(), { ...inputOptions, encoding: 'utf8' });
  const iterator = input.chunks();
  const next = iterator.next();
  await pulling.promise;
  const disposal = input[Symbol.asyncDispose]();
  const returned = iterator.return?.();
  pending.resolve(Buffer.from('a,b\n'));
  expect((await next).done).toBe(true);
  await disposal;
  await returned;
  expect(closed).toBe(1);
});

test.each(['rows', 'count'] as const)('a rejected %s header closes the live source and reports the header error', async (operation) => {
  const { source, calls } = trackedByteSource([completeProbe, Buffer.from('c,d\n')], new Error('cancel failed'));
  const options = { ...inputOptions, headers: true, strict: true, expectedHeaders: ['id', 'name'] } as const;
  const result = operation === 'rows' ? csv.rows(source, options).next() : csv.count(source, options);
  await assert.rejects(result, /header mismatch at column 0/);
  expect(calls).toEqual({ opened: 1, pulled: 1, closed: 1 });
});

test('format and header replay survive a reused source buffer through EOF', async () => {
  const payload = Buffer.from(`\uFEFF\r\n"id","display\nname"\r\n1,Ada\r\n${'2,Béa\r\n'.repeat(10_000)}3,Cleo`);
  function* borrowedChunks(): Generator<Uint8Array, void> {
    const buffer = Buffer.alloc(4096);
    let offset = 0;
    while (offset < payload.length) {
      const length = payload.copy(buffer, 0, offset, offset + (offset < 20 ? 2 : buffer.length));
      yield buffer.subarray(0, length);
      offset += length;
    }
  }
  const { source, calls } = trackedByteSource(borrowedChunks());
  const rows = (await Array.fromAsync(csv.rows(source, {
    ...inputOptions,
    headers: true,
    skipEmptyLines: true,
    strict: true,
    expectedHeaders: ['id', 'display\nname'],
    columns: ['display\nname', 'id'],
  }))).flat();
  expect(rows).toHaveLength(10_002);
  expect(rows[0]).toEqual(['Ada', '1']);
  expect(rows.slice(1, -1).every(([name, id,]) => name === 'Béa' && id === '2')).toBe(true);
  expect(rows.at(-1)).toEqual(['Cleo', '3']);
  expect(calls.opened).toBe(1);
  expect(calls.closed).toBe(1);
});

test('rows and batches read a small plain file with either compression setting', async () => {
  const path = join(directory, 'small.csv');
  const source = '\uFEFFid;name\r\n1;"Ana; Maria"\r\n2;Belém';
  const expected = [['1', 'Ana; Maria'], ['2', 'Belém']];
  await Bun.write(path, source);

  for (const compression of ['auto', 'none'] as const) {
    for (const chunkSize of [5, Buffer.byteLength(source)]) {
      const options = { chunkSize, compression, delimiter: 'auto', skipRows: 1 } as const;
      expect((await Array.fromAsync(csv.rows(path, options))).flat()).toEqual(expected);
      const rows = [];
      for await (using batch of csv.batches(path, options)) {
        rows.push(...batch.rows());
      }
      expect(rows).toEqual(expected);
    }
  }
});

test('a small-file read falls back to streaming when the file grows after stat', async () => {
  const path = join(directory, 'growing.csv');
  for (const compression of ['auto', 'none'] as const) {
    await Bun.write(path, 'id,name\n1,Ana\n');
    await using file = await open(path, 'r');
    const beforeAppend = await file.stat();
    await appendFile(path, '2,Beto');
    using openFile = spyOn(fsPromises, 'open');
    openFile.mockResolvedValueOnce(file);
    using stat = spyOn(file, 'stat');
    stat.mockResolvedValueOnce(beforeAppend);

    expect((await Array.fromAsync(csv.rows(path, { compression, encoding: 'utf8', skipRows: 1 }))).flat()).toEqual([
      ['1', 'Ana'],
      ['2', 'Beto'],
    ]);
  }
});

test('auto-detected decompression starts at byte zero after reading a small file', async () => {
  const path = join(directory, 'small.csv.zlib');
  await Bun.write(path, zlib.deflateSync('id,name\n1,Ana\n2,Beto'));
  const options = { encoding: 'utf8', skipRows: 1 } as const;
  const expected = [['1', 'Ana'], ['2', 'Beto']];

  expect((await Array.fromAsync(csv.rows(path, options))).flat()).toEqual(expected);
  const rows = [];
  for await (using batch of csv.batches(path, options)) {
    rows.push(...batch.rows());
  }
  expect(rows).toEqual(expected);
});

test('file counts replay probed bytes across repeated reads into the same buffers', async () => {
  const path = join(directory, 'count-probe.csv');
  const discarded = '"drop";"Lima"\n'.repeat(6_000);
  const source = `"status";"city"\n"keep";"São Paulo"\n${discarded}"keep";"Belém"`;
  await Bun.write(path, Buffer.from(source, 'latin1'));
  for (const compression of ['none', 'auto'] as const) {
    const count = await csv.count(path, {
      chunkSize: 1024,
      compression,
      delimiter: 'auto',
      expectedHeaders: ['status', 'city'],
      skipRows: 1,
      strict: true,
      where: csv.column(0).equals('keep'),
    });
    expect(count).toBe(2);
  }
});

test('empty input chunks do not end the probe and a cancellation error does not mask its failure', async () => {
  const path = join(directory, 'probe.csv');
  await Bun.write(path, 'a,b\n');
  await using stream = fs.createReadStream(path);
  using openStream = spyOn(fs, 'createReadStream');
  openStream.mockReturnValueOnce(stream);
  using chunks = spyOn(stream, Symbol.asyncIterator);
  async function* sample(): AsyncGenerator<Buffer, undefined> {
    yield Buffer.alloc(0);
    yield Buffer.alloc(FILE_PROBE_SIZE, 0x61);
  }
  const iterator = sample();
  using cancel = spyOn(iterator, 'return');
  cancel.mockRejectedValueOnce(new Error('cancel failed'));
  chunks.mockReturnValueOnce(iterator);
  await assert.rejects(
    prepareCsvFileInput(path, { compression: 'none' }, 'parse', (_path, prefix) => {
      expect(prefix.length).toBe(FILE_PROBE_SIZE);
      throw new Error('invalid sample');
    }),
    /invalid sample/,
  );
  expect(cancel).toHaveBeenCalledTimes(1);
});

test('the UTF-8 probe reads past its limit only for a possibly incomplete sequence', async () => {
  const path = join(directory, 'boundary.csv');
  for (
    const [suffix, chunkSize, needsEof,] of [
      ['x', FILE_PROBE_SIZE, false],
      ['😀', FILE_PROBE_SIZE, false],
      ['é', FILE_PROBE_SIZE - 1, true],
    ] as const
  ) {
    const bytes = Buffer.concat([Buffer.alloc(FILE_PROBE_SIZE - Buffer.byteLength(suffix), 0x61), Buffer.from(suffix)]);
    await Bun.write(path, bytes);
    let eof: boolean | undefined;
    await using input = await prepareCsvFileInput(
      path,
      { chunkSize, compression: 'none', delimiter: ',' },
      'parse',
      (name, prefix, ended, delimiter) => {
        eof = ended;
        return probeCsvFileFormat(name, prefix, ended, delimiter);
      },
    );
    expect(eof).toBe(needsEof);
    expect(input.parserEncoding).toBe('utf8');
  }
});

test('live compression sniffing stops once the prefix resolves or reaches 64 bytes', async () => {
  const lookalike = Buffer.from(`H,name\n${'x'.repeat(57)}`);
  for (
    const { chunks, firstRow } of [
      { chunks: [Buffer.from('id,name\n')], firstRow: ['id', 'name'] },
      { chunks: Array.from(lookalike, (byte) => Uint8Array.of(byte)), firstRow: ['H', 'name'] },
    ]
  ) {
    let reads = 0;
    let closed = false;
    async function* input() {
      try {
        for (const chunk of chunks) {
          reads++;
          yield chunk;
        }
        throw new Error('read beyond the compression prefix');
      } finally {
        closed = true;
      }
    }
    const rows = await Array.fromAsync(csv.rows(input(), { delimiter: ',', encoding: 'utf8', limit: 1 }));
    expect(rows.flat()).toEqual([firstRow]);
    expect(reads).toBe(chunks.length);
    expect(closed).toBe(true);
  }
});

test('read-ahead streams a FIFO and detects compressed input', async () => {
  const pipe = join(directory, 'rows.csv');
  const mkfifo = Bun.spawnSync(['mkfifo', pipe]);
  assert.equal(mkfifo.exitCode, 0, mkfifo.stderr.toString());
  async function send(data: Buffer) {
    await using writer = await open(pipe, 'w');
    await writer.writeFile(data);
  }
  const raw = readCsvFileChunks(pipe, { compression: 'none', chunkSize: 2 }, 'read-ahead');
  const [chunks,] = await Promise.all([Array.fromAsync(raw, (chunk) => Buffer.from(chunk)), send(Buffer.from('a,b\n'))]);
  expect(Buffer.concat(chunks).toString()).toBe('a,b\n');

  // The zlib stream starts with four printable bytes (x^KL), so detection needs a longer sample.
  const deflate = Buffer.from('785e4b4cd449e2020004c0015b', 'hex');
  for (const [data, expected,] of [[Buffer.from('a\n'), 'a\n'], [deflate, 'aa,b\n']] as const) {
    const auto = readCsvFileChunks(pipe, { compression: 'auto', chunkSize: 4 }, 'read-ahead');
    const [decoded,] = await Promise.all([Array.fromAsync(auto, (chunk) => Buffer.from(chunk)), send(data)]);
    expect(Buffer.concat(decoded).toString()).toBe(expected);
  }

  const archive = readCsvFileChunks(pipe, { compression: 'auto', chunkSize: 4 }, 'read-ahead');
  await Promise.all([assert.rejects(Array.fromAsync(archive), /ZIP input requires a regular file/), send(Buffer.from([0x50, 0x4b, 3, 4]))]);
});

test('explicit and detected gzip use the decompression stream for a FIFO', async () => {
  const pipe = join(directory, 'rows.csv.gz');
  const mkfifo = Bun.spawnSync(['mkfifo', pipe]);
  assert.equal(mkfifo.exitCode, 0, mkfifo.stderr.toString());
  const compressed = Buffer.concat([Bun.gzipSync('id,name\n'), Bun.gzipSync('1,Ana\n')]);
  async function send(): Promise<void> {
    await using writer = await open(pipe, 'w');
    await writer.writeFile(compressed);
  }
  using create = spyOn(native.symbols, 'csv_gzip_reader_create');
  for (const compression of ['gzip', 'auto'] as const) {
    const options = { compression, chunkSize: 2 } as const;
    const [rows,] = await Promise.all([Array.fromAsync(csv.rows(pipe, options)), send()]);
    expect(rows.flat()).toEqual([['id', 'name'], ['1', 'Ana']]);
    const [records,] = await Promise.all([csv.count(pipe, options), send()]);
    expect(records).toBe(2);
  }
  await assert.rejects(csv.count('/dev/null', { compression: 'gzip' }));
  expect(create).not.toHaveBeenCalled();
});

test('file APIs accept a 64 MiB chunk size and reject larger requests before reading', async () => {
  const path = join(directory, 'chunk-size.csv');
  await Bun.write(path, 'a,b\n1,2\n');
  expect((await Array.fromAsync(csv.rows(path, { chunkSize: 67_108_864 }))).flat()).toEqual([['a', 'b'], ['1', '2']]);

  const missingPath = join(directory, 'missing.csv');
  const options = { chunkSize: 67_108_865, delimiter: ',', encoding: 'utf8' } as const;
  const error = { name: 'RangeError', message: 'chunkSize must be at most 64 MiB' };
  await assert.rejects(csv.rows(missingPath, { ...options, limit: 0 }).next(), error);
  await assert.rejects(parseCsvFile(missingPath, { ...options, compression: 'none' }).next(), error);
  await assert.rejects(csv.batches(missingPath, { ...options, compression: 'brotli' }).next(), error);
  await assert.rejects(csv.count(missingPath, { ...options, compression: 'gzip' }), error);
  await assert.rejects(csv.count(missingPath, { ...options, compression: zipOptions }), error);

  const input = {
    [Symbol.asyncIterator](): never {
      throw new Error('stream must not be read');
    },
  };
  await assert.rejects(csv.rows(input, options).next(), error);
});

test('native gzip validates chunk sizes before creating a reader', async () => {
  const path = join(directory, 'invalid-gzip-chunk-size.csv.gz');
  await Bun.write(path, Bun.gzipSync('a,b\n'));
  await using file = await open(path, 'r');
  using create = spyOn(native.symbols, 'csv_gzip_reader_create');
  create.mockReturnValue(null);
  for (const chunkSize of [0, 1.5, 67_108_865]) {
    assert.throws(() => readGzipFileChunks(file.fd, chunkSize, false).next(), RangeError);
  }
  expect(create).not.toHaveBeenCalled();
});

test('native gzip reports failed creation and closes the reader on an invalid output length', async () => {
  const path = join(directory, 'gzip-reader-errors.csv.gz');
  await Bun.write(path, Bun.gzipSync('a,b\n'));
  const options = { compression: 'gzip', chunkSize: 4 } as const;
  using create = spyOn(native.symbols, 'csv_gzip_reader_create');
  using read = spyOn(native.symbols, 'csv_gzip_reader_read');
  using destroy = spyOn(native.symbols, 'csv_gzip_reader_destroy');

  create.mockReturnValueOnce(null);
  await assert.rejects(Array.fromAsync(readCsvFileChunks(path, options)), /failed to create native gzip reader/);
  expect(read).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();

  read.mockReturnValueOnce(5n);
  await assert.rejects(Array.fromAsync(readCsvFileChunks(path, options)), /native gzip reader returned an invalid output length/);
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('a read-ahead failure is delivered after the preceding chunk', async () => {
  const path = join(directory, 'prefetch.csv');
  await Bun.write(path, 'a,b\n');
  await using file = await open(path, 'r');
  using openFile = spyOn(fsPromises, 'open');
  openFile.mockResolvedValueOnce(file);
  const readFile = file.read.bind(file);
  const failure = new Error('read failed');
  using read = spyOn(file, 'read');
  read.mockImplementationOnce(readFile).mockRejectedValueOnce(failure);
  const iterator = readCsvFileChunks(path, { compression: 'none', chunkSize: 2 }, 'read-ahead')[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual(Buffer.from('a,'));
  await assert.rejects(iterator.next(), (error) => error === failure);
});

test('a small-file close failure is reported when the consumer stops after the chunk', async () => {
  const path = join(directory, 'close-failure.csv');
  const bytes = Buffer.from('a,b\n');
  await Bun.write(path, bytes);
  await using file = await open(path, 'r');
  using openFile = spyOn(fsPromises, 'open');
  openFile.mockResolvedValueOnce(file);
  const failure = new Error('close failed');
  using close = spyOn(file, 'close');
  close.mockRejectedValueOnce(failure);

  await assert.rejects(async () => {
    for await (const chunk of readCsvFileChunks(path, { compression: 'none', chunkSize: bytes.length }, 'read-ahead')) {
      expect(chunk).toEqual(bytes);
      expect(close).toHaveBeenCalledTimes(1);
      break;
    }
  }, (error) => error === failure);
});

test('file input disposal suppresses a close failure that iterator return reports', async () => {
  const path = join(directory, 'dispose-failure.csv');
  await Bun.write(path, 'a,b\n');
  await using file = await open(path, 'r');
  using openFile = spyOn(fsPromises, 'open');
  openFile.mockResolvedValueOnce(file);
  const dispose = file[Symbol.asyncDispose].bind(file);
  const failure = new Error('close failed');
  using close = spyOn(file, Symbol.asyncDispose);
  close.mockImplementationOnce(async () => {
    await dispose();
    throw failure;
  });

  await using input = await prepareCsvFileInput(path, { ...inputOptions, encoding: 'utf8', chunkSize: 2 }, 'read-ahead');
  const iterator = input.chunks();
  expect((await iterator.next()).value).toEqual(Buffer.from('a,'));
  await input[Symbol.asyncDispose]();
  await assert.rejects(async () => iterator.return?.(), (error) => error === failure);
  expect(close).toHaveBeenCalledTimes(1);
});

test('the .tab extension breaks a delimiter tie and unexpected inflation errors propagate', async () => {
  const path = join(directory, 'mixed.tab');
  await Bun.write(path, 'a,b\tc\n1,2\t3\n');
  await using input = await prepareCsvFileInput(path, { delimiter: 'auto' });
  expect(input.delimiter).toBe('\t');
  const failure = new Error('out of memory');
  using inflate = spyOn(zlib, 'inflateSync');
  inflate.mockImplementationOnce(() => {
    throw failure;
  });
  expect(() => probeCompression(Buffer.from('H,name\n'), true, { kind: 'file', path: 'header.csv' })).toThrow(failure);
});

test('file inspection distinguishes false deflate signatures from corrupt binary data', async () => {
  const path = join(directory, 'unmarked');
  await Bun.write(path, 'H,name\n1,Ada\n');
  expect((await inspectCsvFile(path)).compression).toBe('none');
  await assert.rejects(inspectCsvFile(path, { zipEntry: 'data.csv' }), /requires a ZIP archive/);
  await assert.rejects(inspectCsvFile(directory), /requires a regular file/);
  await assert.rejects(inspectCsvFile(path, { sampleSize: 0 }), /sample size must be between 1 byte and 1 MiB/);
  await Bun.write(path, Buffer.from([0x48, 0x2c, 0xff, 0x01]));
  await assert.rejects(inspectCsvFile(path), TypeError);
});

test('ZIP directory listing rejects invalid central directories and releases its native reader', async () => {
  const path = join(directory, 'invalid-central-directory.zip');
  const archive = Buffer.from(createZip([{ data: Buffer.from('a,b\n'), method: 0, name: 'rows.csv' }]));
  const centralDirectoryOffset = archive.readUInt32LE(archive.length - 6);
  archive[centralDirectoryOffset] = 0;
  await Bun.write(path, archive);
  using destroy = spyOn(native.symbols, 'csv_zip_reader_destroy');
  expect(() => readZipDirectory(path)).toThrow('ZIP central directory header is invalid');
  expect(destroy).toHaveBeenCalledTimes(1);
  await assert.rejects(inspectCsvFile(path, { zipEntry: 'nested.zip!/rows.csv' }), /ZIP central directory header is invalid/);

  using openDirectory = spyOn(native.symbols, 'csv_zip_directory_open');
  openDirectory.mockReturnValueOnce(null);
  expect(() => readZipDirectory(path)).toThrow('failed to open native ZIP directory');
  expect(destroy).toHaveBeenCalledTimes(3);
});

test('ZIP probe reports nested reader failures alongside the outer directory', async () => {
  const path = join(directory, 'nested-reader-failure.zip');
  await Bun.write(
    path,
    createZip([
      { data: createZip([]), method: 0, name: 'nested.zip' },
      { data: Buffer.from('a,b\n'), method: 0, name: 'rows.csv' },
    ]),
  );
  using create = spyOn(native.symbols, 'csv_zip_reader_create');
  create.mockReturnValueOnce(null).mockReturnValueOnce(null);
  await assert.rejects(inspectCsvFile(path, { zipEntry: 'rows.csv' }), {
    message: 'failed to create native ZIP reader',
    archive: {
      zipEntries: ['nested.zip', 'rows.csv'],
      zipArchives: [{ path: 'nested.zip', error: 'Failed to read nested ZIP archive' }],
    },
  });
});

test('explicit ZIP probes open only the selected archive chain', async () => {
  const path = join(directory, 'selected-chain.zip');
  const data = Buffer.from('a,b\n');
  await Bun.write(
    path,
    createZip([
      { data, method: 0, name: 'reports/outer.csv' },
      { data: createZip([{ data, method: 0, name: 'inner.csv' }]), method: 8, name: 'nested.zip' },
      { data: createZip([]), method: 0, name: 'unrelated.zip' },
    ]),
  );
  using create = spyOn(native.symbols, 'csv_zip_reader_create');
  using createNested = spyOn(native.symbols, 'csv_zip_reader_create_nested');
  using openDirectory = spyOn(native.symbols, 'csv_zip_directory_open');
  expect(await inspectCsvFile(path, { zipEntry: 'reports/outer.csv' })).toMatchObject({ zipEntry: 'reports/outer.csv' });
  expect(create).toHaveBeenCalledTimes(1);
  expect(createNested).not.toHaveBeenCalled();
  expect(openDirectory).not.toHaveBeenCalled();
  expect(await inspectCsvFile(path, { zipEntry: 'nested.zip/inner.csv' })).toMatchObject({ zipEntry: 'nested.zip!/inner.csv' });
  expect(create).toHaveBeenCalledTimes(2);
  expect(createNested).toHaveBeenCalledTimes(1);
  expect(openDirectory).toHaveBeenCalledTimes(1);
});

test('probe reports an explicit Latin-1 encoding even when the sample is ASCII', async () => {
  const path = join(directory, 'ascii.csv');
  await Bun.write(path, 'id,name\n1,Ada\n');
  expect(await inspectCsvFile(path, { encoding: 'iso-8859-1' })).toMatchObject({
    encoding: 'latin1',
    encodingSource: 'explicit',
    firstRecordColumns: 2,
  });
});

test('compressed probe stops at its sample limit without counting a partial CRLF', async () => {
  const path = join(directory, 'long.csv.gz');
  const text = `${'a'.repeat(FILE_PROBE_SIZE - 1)}\r\nb\n`;
  await Bun.write(path, Bun.gzipSync(Buffer.from(text)));
  const format = await inspectCsvFile(path);
  expect(format.lineEnding).toBe('unknown');
  expect(format.compression).toBe('gzip');
});

test('ZIP reader rejects invalid paths and limits before opening an archive', async () => {
  await assert.rejects(readZipEntryChunks(zip, zipOptions, 67_108_865).next(), /chunkSize must be at most 64 MiB/);
  await assert.rejects(readZipEntryChunks('bad\0path', zipOptions, 8).next(), /null byte/);
  await assert.rejects(readZipEntryChunks(zip, { ...zipOptions, maxDecompressedBytes: 0 }, 8).next(), /positive safe integer/);
  await assert.rejects(readZipEntryChunks(zip, { ...zipOptions, maxCompressionRatio: 2 ** 32 }, 8).next(), /4294967295/);
  using create = spyOn(native.symbols, 'csv_zip_reader_create');
  create.mockReturnValueOnce(null);
  await assert.rejects(readZipEntryChunks(zip, zipOptions, 8).next(), /failed to create native ZIP reader/);
});

test('closing a ZIP reader is idempotent and prevents further reads', () => {
  using reader = new NativeZipReader(zip, zipOptions);
  using destroy = spyOn(native.symbols, 'csv_zip_reader_destroy');
  reader.close();
  reader.close();
  expect(() => reader.read(new Uint8Array(4))).toThrow('native ZIP reader is closed');
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('ZIP streaming rejects impossible byte counts and a stalled native reader', async () => {
  using read = spyOn(native.symbols, 'csv_zip_reader_read');
  read.mockReturnValueOnce(5n);
  await assert.rejects(readZipEntryChunks(zip, zipOptions, 4).next(), /invalid output length/);
  read.mockReturnValueOnce(0n);
  await assert.rejects(readZipEntryChunks(zip, zipOptions, 4).next(), /made no progress/);
});
