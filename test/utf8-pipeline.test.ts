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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csv } from '../src/index.ts';
import { native } from '../src/native.ts';
import { createZip } from './zip-fixture.ts';

const chunkSize = 256 * 1024;
const minimumFileSize = 32 * 1024 * 1024;
const header = 'city,status,payload';
const first = 'São,keep,"hello ""world""\r\nsecond line"\r\n';
const second = '東京,keep,"';
const padding = 'x'.repeat(chunkSize - Buffer.byteLength(`\ufeff${header}\r\n${first}${second}`) - 1);
const filler = Buffer.from(`skipped,drop,${'x'.repeat(chunkSize - 14)}\n`);
const options = { chunkSize, delimiter: ',', fixedColumns: 3, skipRows: 1 } as const;
let directory: string;
let path: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csv-utf8-pipeline-'));
  path = join(directory, 'data.csv');
  await Bun.write(
    path,
    Buffer.concat([
      Buffer.from(`\ufeff${header}\r\n${first}${second}${padding}🙂"\n`),
      ...Array.from({ length: minimumFileSize / chunkSize }, () => filler),
      Buffer.from('München,keep,EOF'),
    ]),
  );
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('pipelines explicit UTF-8 and preserves a scalar split across reused read buffers', async () => {
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const rows = (await Array.fromAsync(csv.rows(path, {
    ...options,
    encoding: 'utf8',
    compression: 'none',
    limit: 2,
  }))).flat();
  expect(rows).toEqual([
    ['São', 'keep', 'hello "world"\r\nsecond line'],
    ['東京', 'keep', `${padding}🙂`],
  ]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('pipelines auto-detected UTF-8 with projection, filtering, and an unterminated final row', async () => {
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  const where = csv.column(1).equals('keep');
  const transform = [csv.column(0).upper()];
  const rows = (await Array.fromAsync(csv.rows(path, { ...options, where, transform, columns: [0] }))).flat();
  expect(rows).toEqual([['SÃO'], ['東京'], ['MÜNCHEN']]);
  expect(start).toHaveBeenCalledTimes(1);
});

test('pipelines large UTF-8 ZIP members and flushes their final row', async () => {
  const zipPath = join(directory, 'data.zip');
  const data = await Bun.file(path).bytes();
  await Bun.write(zipPath, createZip([{ name: 'data.csv', data, method: 8 }]));
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start');
  const where = csv.column(0).equals('München');
  const rows = await Array.fromAsync(csv.rows(zipPath, { ...options, encoding: 'utf8', where, columns: [2] }));
  expect(rows).toEqual([[['EOF']]]);
  expect(start).toHaveBeenCalledTimes(1);
});

test('validates the strict UTF-8 prefix before yielding the capped mapped batch', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  const settings = {
    ...options,
    encoding: 'utf8',
    headers: true,
    columns: ['city'],
    mapped: true,
    strict: true,
    expectedHeaders: ['city', 'status', 'payload'],
    limit: 1,
  } as const;
  expect(await Array.fromAsync(csv.rows(path, { ...settings, minDataRows: 1 }))).toEqual([[{ city: 'São' }]]);
  await rejects(csv.rows(path, { ...settings, minDataRows: 2 }).next(), /expected at least 2 data row\(s\), got 1/);
  expect(submit).toHaveBeenCalledTimes(2);
});

test('joins a pending UTF-8 write on early return and keeps published rows valid', async () => {
  using submit = spyOn(native.symbols, 'csv_parser_batch_pipeline_submit');
  using destroy = spyOn(native.symbols, 'csv_parser_batch_pipeline_destroy');
  const batches = csv.rows(path, { ...options, encoding: 'utf8', reuseArrays: true });
  const batch = await batches.next();
  try {
    expect(submit).toHaveBeenCalledTimes(2);
  } finally {
    await batches.return();
  }
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(batch.value).toEqual([['São', 'keep', 'hello "world"\r\nsecond line']]);
});

test('falls back to synchronous UTF-8 parsing when the native worker cannot start', async () => {
  using start = spyOn(native.symbols, 'csv_parser_batch_pipeline_start').mockReturnValue(null);
  const rows = await Array.fromAsync(csv.rows(path, { ...options, encoding: 'utf8', limit: 1 }));
  expect(rows).toEqual([[['São', 'keep', 'hello "world"\r\nsecond line']]]);
  expect(start).toHaveBeenCalledTimes(1);
});
