import {
  afterAll,
  beforeAll,
  expect,
  test,
} from 'bun:test';
import {
  mkdtemp,
  open,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGzipFileChunks } from '../src/gzip-reader.ts';
import { csv } from '../src/index.ts';

const chunkSize = 1024 * 1024;
const rowSize = 128;
const lastRow = Buffer.from('last record\n');
const nextRow = Buffer.from('next member\n');
let directory: string;
let data: Buffer<ArrayBuffer>;
let member: Uint8Array;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-gzip-parallel-'));
  data = Buffer.alloc(8 * chunkSize + lastRow.length);
  let seed = 14827;
  for (let offset = 0; offset < 8 * chunkSize; offset += rowSize) {
    for (let i = offset; i < offset + rowSize - 1; ++i) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[i] = 0x40 + (seed >>> 26);
    }
    data[offset + rowSize - 1] = 0x0a;
  }
  lastRow.copy(data, 8 * chunkSize);
  member = Bun.gzipSync(data);
  expect(member.byteLength).toBeGreaterThan(2 * chunkSize);
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('streams ordered bytes across a gzip header refill and concatenated members', async () => {
  // FCOMMENT extends beyond the native input buffer and FHCRC covers the full header.
  const header = Buffer.alloc(10 + 300 * 1024 + 1, 0x61);
  header.set(member.subarray(0, 10));
  header[3] = 0x12;
  header[header.length - 1] = 0;
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(Bun.hash.crc32(header) & 0xffff);
  const path = join(directory, 'concatenated.gz');
  const smallMember = Bun.gzipSync(nextRow);
  await Bun.write(path, Buffer.concat([smallMember, header, crc, member.subarray(10), Bun.gzipSync(''), member, smallMember]));

  await using file = await open(path);
  const expected = new Bun.CryptoHasher('sha256').update(nextRow).update(data).update(data).update(nextRow).digest('hex');
  const hasher = new Bun.CryptoHasher('sha256');
  for (const chunk of readGzipFileChunks(file.fd, chunkSize, true)) {
    hasher.update(chunk);
  }
  expect(hasher.digest('hex')).toBe(expected);
  const rows = 2 * ((data.length - lastRow.length) / rowSize + 2);
  const options = { chunkSize, delimiter: ',', encoding: 'utf8' } as const;
  expect(await csv.count(path, options)).toBe(rows);
  expect(await csv.count(path, { ...options, compression: 'gzip' })).toBe(rows);
});

test.each(['CRC32', 'ISIZE', 'truncated'] as const)('reports a large gzip member with a %s trailer after complete chunks', async (kind) => {
  const archive = Buffer.from(member);
  if (kind !== 'truncated') {
    const offset = archive.length - (kind === 'CRC32' ? 8 : 4);
    archive.writeUInt32LE((archive.readUInt32LE(offset) ^ 1) >>> 0, offset);
  }
  const path = join(directory, `${kind}.gz`);
  await Bun.write(path, kind === 'truncated' ? archive.subarray(0, -1) : archive);

  await using file = await open(path);
  let size = 0;
  expect(() => {
    for (const chunk of readGzipFileChunks(file.fd, chunkSize, true)) {
      size += chunk.length;
    }
  }).toThrow(kind === 'truncated' ? 'unexpected end of file' : 'inflate failed');
  expect(size).toBe(8 * chunkSize);
});

test('resumes sequentially after a highly compressed suffix and closes an active reader early', async () => {
  const suffix = Buffer.alloc(48 * chunkSize, 0x61);
  const path = join(directory, 'high-expansion.gz');
  await Bun.write(path, Bun.gzipSync(Buffer.concat([data, suffix])));
  await using file = await open(path);
  const expected = new Bun.CryptoHasher('sha256').update(data).update(suffix).digest('hex');
  const hasher = new Bun.CryptoHasher('sha256');
  for (const chunk of readGzipFileChunks(file.fd, chunkSize, true)) {
    hasher.update(chunk);
  }
  expect(hasher.digest('hex')).toBe(expected);

  const iterator = readGzipFileChunks(file.fd, chunkSize, true);
  try {
    expect(iterator.next().value?.byteLength).toBe(chunkSize);
    expect(iterator.next().value?.byteLength).toBe(chunkSize);
  } finally {
    iterator.return();
  }
});
