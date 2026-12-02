import {
  afterAll,
  beforeAll,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import {
  cpus,
  tmpdir,
} from 'node:os';
import { join } from 'node:path';
import { csv } from '../src/index.ts';
import { native } from '../src/native.ts';
import { NativeZipReader } from '../src/zip-reader.ts';
import { createZip } from './zip-fixture.ts';

const chunkSize = 2 * 1024 * 1024;
const name = 'data.csv';
const compression = { format: 'zip', entry: name } as const;
const options = {
  chunkSize,
  encoding: 'latin1',
  delimiter: ';',
  fixedColumns: 4,
  where: csv.column(1).equals('02'),
  transform: [
    csv.column(0).trim().upper().unaccent(),
    csv.column(2).replace(/[^0-9]+/, ''),
  ],
} as const;
const expected = [['SAO', '02', '17'], ['JOAO', '02', '42']];
const canUseWorkers = cpus().length >= 4;
let directory: string;
let path: string;
let corruptPath: string;
let highExpansionPath: string;
let expectedHash: string;
let highExpansionHash: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-zip-parallel-'));
  path = join(directory, 'parallel.zip');
  corruptPath = join(directory, 'corrupt.zip');
  highExpansionPath = join(directory, 'high-expansion.zip');
  const rowSize = 1024;
  const bytes = Buffer.alloc(34 * 1024 * 1024, 0x61);
  const first = Buffer.from('" São ";"02";"17-A";"', 'latin1');
  const last = Buffer.from('"João";"02";"42-B";"', 'latin1');
  const ignored = Buffer.from('"Ignored";"04";"0";"');
  let seed = 14827;
  for (let offset = 0; offset < bytes.length; offset += rowSize) {
    const end = offset + rowSize;
    const prefix = offset === 0 ? first : end === bytes.length ? last : ignored;
    const payload = offset + prefix.copy(bytes, offset);
    // Mix incompressible fields with long matches to exercise several DEFLATE windows.
    for (let i = payload; i < payload + 384; ++i) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      bytes[i] = 0x40 + (seed >>> 26);
    }
    bytes[end - 2] = 0x22;
    bytes[end - 1] = 0x0a;
  }
  expectedHash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const crc32 = Bun.hash.crc32(bytes);
  const entry = { name, data: bytes, method: 8, dataDescriptor: true } as const;
  const archive = createZip([entry]);
  expect(archive.byteLength).toBeGreaterThan(2 * 1024 * 1024);
  await Bun.write(path, archive);
  await Bun.write(corruptPath, createZip([{ ...entry, crc32: (crc32 ^ 1) >>> 0 }]));

  // The final compressed chunk expands beyond the speculative decoder's per-chunk limit.
  const highExpansion = Buffer.concat([bytes, Buffer.alloc(48 * 1024 * 1024, 0x61)]);
  highExpansionHash = new Bun.CryptoHasher('sha256').update(highExpansion).digest('hex');
  await Bun.write(highExpansionPath, createZip([{ ...entry, data: highExpansion }]));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('streams the full DEFLATE member into rotating buffers', () => {
  using start = spyOn(native.symbols, 'csv_zip_reader_start_parallel');
  using reader = new NativeZipReader(path, compression);
  const hash = new Bun.CryptoHasher('sha256');
  const buffers = new Set<ArrayBufferLike>();
  for (const chunk of reader.chunks(chunkSize, true, true)) {
    buffers.add(chunk.buffer);
    hash.update(chunk);
  }
  expect(hash.digest('hex')).toBe(expectedHash);
  expect(start).toHaveBeenCalledTimes(canUseWorkers ? 1 : 0);
  expect(buffers.size).toBe(canUseWorkers ? 3 : 1);
});

test('replays the emitted prefix when a later DEFLATE chunk exceeds the parallel output budget', () => {
  using reader = new NativeZipReader(highExpansionPath, compression);
  const hash = new Bun.CryptoHasher('sha256');
  for (const chunk of reader.chunks(chunkSize, true, true)) {
    hash.update(chunk);
  }
  expect(hash.digest('hex')).toBe(highExpansionHash);
});

test('feeds transformed rows through the native batch pipeline and checks the final CRC', async () => {
  using start = spyOn(native.symbols, 'csv_zip_reader_start_parallel');
  using pipeline = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  const rows = (await Array.fromAsync(csv.rows(path, options))).flat();
  expect(rows.map((row) => row.slice(0, 3))).toEqual(expected);
  expect(pipeline).toHaveBeenCalledTimes(1);

  const batches = csv.rows(corruptPath, { ...options, compression });
  try {
    const first = await batches.next();
    expect(first.value?.[0]?.slice(0, 3)).toEqual(expected[0]);
    await rejects(Array.fromAsync(batches), /CRC32/);
  } finally {
    await batches.return();
  }
  expect(start).toHaveBeenCalledTimes(canUseWorkers ? 2 : 0);
});

test('closes parallel reads early and reads serially when the parallel producer cannot start', async () => {
  using start = spyOn(native.symbols, 'csv_zip_reader_start_parallel');
  using close = spyOn(native.symbols, 'csv_zip_reader_destroy');
  const first = csv.rows(path, { ...options, compression });
  try {
    expect((await first.next()).value?.[0]?.slice(0, 3)).toEqual(expected[0]);
  } finally {
    await first.return();
  }
  expect(close).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledTimes(canUseWorkers ? 1 : 0);

  start.mockReturnValueOnce(false);
  const rows = (await Array.fromAsync(csv.rows(path, { ...options, compression }))).flat();
  expect(rows.map((row) => row.slice(0, 3))).toEqual(expected);
  expect(close).toHaveBeenCalledTimes(2);
});
