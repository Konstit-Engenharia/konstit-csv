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
  truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csv } from '../src/index.ts';
import { native } from '../src/native.ts';
import { createZip } from './zip-fixture.ts';

const chunkSize = 256 * 1024;
const largeFileSize = 32 * 1024 * 1024;
const options = { chunkSize, fixedColumns: 4 } as const;
const where = csv.column(1).equals('02');
const transform = [
  csv.column(0).trim().upper().unaccent(),
  csv.column(2).replace(/[^0-9]+/, '').map({ '': 'S/N' }),
];
let directory: string;
let completePath: string;
let malformedPath: string;
let headerPath: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-latin1-pipeline-'));
  completePath = join(directory, 'complete.csv');
  malformedPath = join(directory, 'malformed.csv');
  headerPath = join(directory, 'header.csv');

  const count = largeFileSize / chunkSize;
  const filler = paddedRecord('Ignorado', '04', '0');
  await Bun.write(
    completePath,
    Buffer.concat([
      Buffer.from('" São ";"02";"17-A";"with ""quotes""\r\nand a newline"\r\n', 'latin1'),
      ...Array.from({ length: count }, () => filler),
      Buffer.from('"João";"02";"S/N";"EOF"', 'latin1'),
    ]),
  );

  await Bun.write(
    malformedPath,
    Buffer.concat([paddedRecord(' Érico ', '02', '3-B'), Buffer.from('"bad width"\n')]),
  );
  await truncate(malformedPath, largeFileSize);
  const mappedRows = '"city";"status";"number";"payload"\r\n"São";"02";"17";"address"\r\n"João";"02";"28";"address"\r\n';
  await Bun.write(headerPath, Buffer.from(mappedRows, 'latin1'));
  await truncate(headerPath, largeFileSize);
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('pipelines auto-detected Latin-1 files through filtered transforms and the final record', async () => {
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  using wideOffsets = spyOn(native.symbols, 'csv_batch_field_offsets_ptr');
  const rows = (await Array.fromAsync(csv.rows(completePath, { ...options, where, transform }))).flat();
  expect(rows).toEqual([
    ['SAO', '02', '17', 'with "quotes"\r\nand a newline'],
    ['JOAO', '02', 'S/N', 'EOF'],
  ]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(wideOffsets).not.toHaveBeenCalled();
});

test('pipelines large Latin-1 ZIP members using their decompressed size', async () => {
  const data = await Bun.file(completePath).bytes();
  const archive = createZip([{ name: 'data.csv', data, method: 8 }]);
  const path = join(directory, 'complete.zip');
  const nested = join(directory, 'nested.zip');
  await Bun.write(path, archive);
  await Bun.write(nested, createZip([{ name: 'inner.zip', data: archive, method: 0 }]));
  expect(archive.byteLength).toBeLessThan(largeFileSize);
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const settings = { ...options, where, transform };
  const expected = [
    ['SAO', '02', '17', 'with "quotes"\r\nand a newline'],
    ['JOAO', '02', 'S/N', 'EOF'],
  ];

  expect((await Array.fromAsync(csv.rows(path, { ...settings, limit: 1 }))).flat()).toEqual(expected.slice(0, 1));
  expect(start).not.toHaveBeenCalled();
  expect((await Array.fromAsync(csv.rows(path, settings))).flat()).toEqual(expected);
  expect(start).toHaveBeenCalledTimes(1);

  const compression = { format: 'zip', entry: 'inner.zip!/data.csv' } as const;
  expect((await Array.fromAsync(csv.rows(nested, { ...settings, compression }))).flat()).toEqual(expected);
  expect(start).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledTimes(2);
});

test('reports a late ZIP CRC error after starting the native pipeline', async () => {
  const data = await Bun.file(completePath).bytes();
  const path = join(directory, 'bad-crc.zip');
  await Bun.write(path, createZip([{ name: 'data.csv', data, method: 8, crc32: (Bun.hash.crc32(data) ^ 1) >>> 0 }]));
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const batches = csv.rows(path, { ...options, encoding: 'latin1', delimiter: ';', where, transform });
  try {
    expect((await batches.next()).value).toEqual([['SAO', '02', '17', 'with "quotes"\r\nand a newline']]);
    await rejects(batches.next(), /CRC32/);
    expect(start).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  } finally {
    await batches.return();
  }
});

test('yields the current batch before reporting an error from the next native write', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  using take = spyOn(native.symbols, 'csv_parser_batch_pipeline_take');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const batches = csv.rows(malformedPath, { ...options, encoding: 'latin1', delimiter: ';', where, transform });
  try {
    const first = await batches.next();
    expect(first.value?.[0]?.slice(0, 3)).toEqual(['ERICO', '02', '3']);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(take).toHaveBeenCalledTimes(1);
    await rejects(batches.next(), /fixed row column count mismatch/);
    expect(first.value?.[0]?.slice(0, 3)).toEqual(['ERICO', '02', '3']);
  } finally {
    await batches.return();
  }
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('early return joins the pending native write and keeps published rows valid', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const batches = csv.rows(completePath, { ...options, encoding: 'latin1', delimiter: ';', where, transform });
  const first = await batches.next();
  try {
    expect(submit).toHaveBeenCalledTimes(2);
    expect(first.value).toHaveLength(1);
  } finally {
    await batches.return();
  }
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(first.value?.[0]).toEqual(['SAO', '02', '17', 'with "quotes"\r\nand a newline']);
});

test('caps owned Latin-1 batches from the native pipeline', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  const batches = await Array.fromAsync(csv.rows(headerPath, {
    ...options,
    encoding: 'latin1',
    compression: 'none',
    delimiter: ';',
    columns: [0, 2],
    skipRows: 1,
    limit: 2,
    maxBatchRows: 1,
  }));
  expect(batches).toEqual([[['São', '17']], [['João', '28']]]);
  expect(submit).toHaveBeenCalledTimes(1);
});

test('a capped mapped read validates the selected prefix before yielding', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  const capped = {
    ...options,
    encoding: 'latin1',
    compression: 'none',
    delimiter: ';',
    headers: true,
    columns: ['city', 'number'],
    mapped: true,
    strict: true,
    expectedHeaders: ['city', 'status', 'number', 'payload'],
    maxBatchRows: 1,
    minDataRows: 2,
    limit: 2,
  } as const;
  expect(await Array.fromAsync(csv.rows(headerPath, capped))).toEqual([
    [{ city: 'São', number: '17' }],
    [{ city: 'João', number: '28' }],
  ]);
  expect(submit).toHaveBeenCalledTimes(1);
  await rejects(csv.rows(headerPath, { ...capped, minDataRows: 3 }).next(), /expected at least 3 data row\(s\), got 2/);
  expect(submit).toHaveBeenCalledTimes(2);
});

test('keeps byte streams, small files, and small ZIP members on the serial reader', async () => {
  const bytes = Buffer.from('"São";"02";"17";"address"\n', 'latin1');
  const smallPath = join(directory, 'small.csv');
  const zipPath = join(directory, 'small.zip');
  await Bun.write(smallPath, bytes);
  await Bun.write(zipPath, createZip([{ name: 'data.csv', data: bytes, method: 0 }]));
  async function* chunks(): AsyncGenerator<Uint8Array, void> {
    yield bytes;
  }
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  const serial = { ...options, encoding: 'latin1', delimiter: ';' } as const;
  for (const input of [smallPath, zipPath, chunks()]) {
    expect(await Array.fromAsync(csv.rows(input, serial))).toEqual([[['São', '02', '17', 'address']]]);
  }
  expect(start).not.toHaveBeenCalled();
});

test('reads serially when the native parsing thread cannot start', async () => {
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start').mockReturnValue(null);
  const rows = await Array.fromAsync(csv.rows(completePath, { ...options, where, transform, limit: 1 }));
  expect(rows).toEqual([[['SAO', '02', '17', 'with "quotes"\r\nand a newline']]]);
  expect(start).toHaveBeenCalledTimes(1);
});

test('counts down a limit across pipeline batches', async () => {
  const rows = await Array.fromAsync(csv.rows(completePath, { ...options, where, transform, limit: 2 }));
  expect(rows.flat()).toEqual([
    ['SAO', '02', '17', 'with "quotes"\r\nand a newline'],
    ['JOAO', '02', 'S/N', 'EOF'],
  ]);
});

test('closes the native pipeline when submission fails', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit').mockReturnValueOnce(false);
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  await rejects(csv.rows(completePath, { ...options, where, transform }).next(), /failed to submit the next native CSV batch/);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledTimes(1);
});

function paddedRecord(city: string, status: string, number: string): Buffer {
  const prefix = `"${city}";"${status}";"${number}";"`;
  const padding = 'x'.repeat(chunkSize - prefix.length - 2);
  return Buffer.from(`${prefix}${padding}"\n`, 'latin1');
}
