import {
  describe,
  expect,
  test,
} from 'bun:test';
import { parse } from 'csv-parse/sync';
import { rejects } from 'node:assert/strict';
import {
  csv,
  type CsvRow,
} from '../../src/index.ts';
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

const validCases = [
  { name: 'source table', path: `${polluted}/csv/source.csv`, delimiter: ',', skipRows: 0, expected: sourceRows },
  { name: 'semicolon delimiter', path: `${polluted}/csv/file_field_delimiter_0x3B.csv`, delimiter: ';', skipRows: 0, expected: sourceRows },
  { name: 'tab delimiter', path: `${polluted}/csv/file_field_delimiter_0x9.csv`, delimiter: '\t', skipRows: 0, expected: sourceRows },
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
] as const;

const fileOptions = { compression: 'none', encoding: 'utf8', chunkSize: 7 } as const;

describe('Pollock CSV fixtures', () => {
  for (const { name, path, delimiter, skipRows, expected } of validCases) {
    test(`${name} matches the clean table in strict buffer and streaming parses`, async () => {
      const options = { delimiter, skipRows, strict: true } as const;
      expect(parseRows(readCsvFixture(path), options)).toEqual(expected);

      const rows: CsvRow[] = [];
      for await (const batch of csv.rows(csvFixturePath(path), { ...fileOptions, ...options })) {
        rows.push(...batch);
      }
      expect(rows).toEqual(expected);
    });

    test(`${name} counts every expected record`, async () => {
      expect(await csv.count(csvFixturePath(path), { ...fileOptions, delimiter, skipRows })).toBe(expected.length);
    });
  }

  for (const { name, file, error } of invalidCases) {
    test(`strict mode rejects ${name}`, async () => {
      const path = `${polluted}/csv/${file}`;
      const input = readCsvFixture(path);
      expect(() => parseRows(input, { strict: true })).toThrow(error);
      expect(() => parseChunkedRows(input, fileOptions.chunkSize, { strict: true })).toThrow(error);
      await rejects(csv.count(csvFixturePath(path), { ...fileOptions, strict: true }), error);
    });
  }
});
