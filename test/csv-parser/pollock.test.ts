import {
  describe,
  expect,
  test,
} from 'bun:test';
import { parse } from 'csv-parse/sync';
import { rejects } from 'node:assert/strict';
import { csv } from '../../src/index.ts';
import {
  csvFixturePath,
  readCsvFixture,
} from '../fixtures.ts';
import {
  parseChunkedRows,
  parseRows,
} from './helpers.ts';

const polluted = 'pollock/polluted_files';
const survey = 'pollock/survey_sample';
const surveyFile = 'public-toilet-borough-grid.csv';
// Decode Pollock's clean tables independently of the parser under test.
const sourceRows = parse(readCsvFixture(`${polluted}/clean/source.csv`), { bom: true });
const surveyRows = parse(readCsvFixture(`${survey}/clean/${surveyFile}`), { bom: true });

const delimiterCases = [
  { name: 'semicolon delimiter', path: `${polluted}/csv/file_field_delimiter_0x3B.csv`, delimiter: ';', skipRows: 0, expected: sourceRows },
  { name: 'tab delimiter', path: `${polluted}/csv/file_field_delimiter_0x9.csv`, delimiter: '\t', skipRows: 0, expected: sourceRows },
] as const;

const validCases = [
  { name: 'source table', path: `${polluted}/csv/source.csv`, delimiter: ',', skipRows: 0, expected: sourceRows },
  ...delimiterCases,
  {
    name: 'CR record terminators',
    path: `${polluted}/csv/file_record_delimiter_0xD.csv`,
    delimiter: ',',
    skipRows: 0,
    expected: sourceRows,
  },
  {
    name: 'missing final newline',
    path: `${polluted}/csv/file_no_trailing_newline.csv`,
    delimiter: ',',
    skipRows: 0,
    expected: sourceRows,
  },
  { name: 'two-record preamble', path: `${polluted}/csv/file_preamble.csv`, delimiter: ',', skipRows: 2, expected: sourceRows },
  { name: 'public toilets survey', path: `${survey}/csv/${surveyFile}`, delimiter: ',', skipRows: 0, expected: surveyRows },
] as const;

const invalidCases = [
  {
    name: 'unescaped quote',
    file: 'row_extra_quote4_col5.csv',
    error: /unescaped quote in quoted field at record 5, field 6/,
  },
  {
    name: 'missing field delimiter',
    file: 'row_less_sep_row4_col5.csv',
    error: /strict CSV row column count mismatch at record 5, field 8/,
  },
  {
    name: 'extra field delimiter',
    file: 'row_more_sep_row4_col5.csv',
    error: /strict CSV row column count mismatch at record 5, field 10/,
  },
  {
    name: 'trailing blank record',
    file: 'file_double_trailing_newline.csv',
    error: /strict CSV row column count mismatch at record 85, field 1/,
  },
] as const;

const fileOptions = { compression: 'none', encoding: 'utf8', chunkSize: 7 } as const;

describe('Pollock CSV fixtures', () => {
  for (const { name, path, delimiter, skipRows, expected } of validCases) {
    test(`${name} matches the clean table in strict buffer and streaming parses`, async () => {
      const options = { delimiter, skipRows, strict: true } as const;
      expect(parseRows(readCsvFixture(path), options)).toEqual(expected);

      const batches = await Array.fromAsync(csv.rows(csvFixturePath(path), { ...fileOptions, ...options }));
      expect(batches.flat()).toEqual(expected);
    });

    test(`${name} counts every expected record`, async () => {
      expect(await csv.count(csvFixturePath(path), { ...fileOptions, delimiter, skipRows })).toBe(expected.length);
    });
  }

  for (const { name, file, error } of invalidCases) {
    test(`strict mode rejects ${name}`, async () => {
      const path = `${polluted}/csv/${file}`;
      const input = readCsvFixture(path);
      expect(() => parseRows(input, { delimiter: ',', strict: true })).toThrow(error);
      expect(() => parseChunkedRows(input, fileOptions.chunkSize, { delimiter: ',', strict: true })).toThrow(error);
      await rejects(csv.count(csvFixturePath(path), { ...fileOptions, delimiter: ',', strict: true }), error);
    });
  }

  for (const { name, path } of delimiterCases) {
    test(`automatically detects the ${name}`, async () => {
      const options = { ...fileOptions, delimiter: 'auto' } as const;
      const batches = await Array.fromAsync(csv.rows(csvFixturePath(path), options));
      expect(batches.flat()).toEqual(sourceRows);
      expect(await csv.count(csvFixturePath(path), options)).toBe(sourceRows.length);
    });
  }

  test('detects UTF-8 survey text and the comma delimiter', async () => {
    const path = `${survey}/csv/fr_RG65_pageid.csv`;
    const input = readCsvFixture(path);
    const expected = parse(input, { bom: true });
    expect(parseChunkedRows(input, 1, { strict: true })).toEqual(expected);

    const options = { ...fileOptions, delimiter: 'auto', encoding: 'auto', chunkSize: 1, strict: true } as const;
    const batches = await Array.fromAsync(csv.rows(csvFixturePath(path), options));
    expect(batches.flat()).toEqual(expected);
  });

  test('preserves a quoted multiline field in an uneven semicolon table', async () => {
    const file = 'Resultsgk06.datInfos.csv';
    const path = csvFixturePath(`${survey}/csv/${file}`);
    const expected = parse(readCsvFixture(`${survey}/clean/${file}`), { relax_column_count: true });
    const options = { ...fileOptions, delimiter: ';', chunkSize: 1 } as const;
    const batches = await Array.fromAsync(csv.rows(path, options));
    expect(batches.flat()).toEqual(expected);

    await rejects(csv.count(path, { ...options, strict: true }), /strict CSV row column count mismatch at record 2, field 17/);
    await rejects(csv.count(path, { ...options, delimiter: 'auto' }), /no supported delimiter has a stable positive count/);
  });

  test('preserves and counts a trailing blank record in permissive mode', async () => {
    const path = `${polluted}/csv/file_double_trailing_newline.csv`;
    expect(parseRows(readCsvFixture(path))).toEqual([...sourceRows, ['']]);
    expect(await csv.count(csvFixturePath(path), fileOptions)).toBe(sourceRows.length + 1);
  });

  test('requires a data record after the header when minDataRows is one', async () => {
    const headerOnly = `${polluted}/csv/file_header_only.csv`;
    const oneDataRow = `${polluted}/csv/file_one_data_row.csv`;
    const headerOptions = { strict: true, requireHeader: true } as const;
    const minimumOptions = { ...headerOptions, minDataRows: 1 };
    const missingData = /expected at least 1 data row\(s\), got 0/;

    expect(parseRows(readCsvFixture(headerOnly), headerOptions)).toEqual(sourceRows.slice(0, 1));
    expect(() => parseRows(readCsvFixture(headerOnly), minimumOptions)).toThrow(missingData);
    await rejects(csv.count(csvFixturePath(headerOnly), { ...fileOptions, ...minimumOptions }), missingData);

    expect(parseRows(readCsvFixture(oneDataRow), minimumOptions)).toEqual(sourceRows.slice(0, 2));
    expect(await csv.count(csvFixturePath(oneDataRow), { ...fileOptions, ...minimumOptions })).toBe(2);
  });
});
