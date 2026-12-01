import { bench } from 'mitata';
import {
  csv,
  type CsvRowsOptions,
} from '../src/index.ts';

// Use the same fields for plain and quoted records. Both filters select the same two states.
const fixedColumns = 30;
const chunkSize = 1024 * 1024;
const repeats = 64;
const states = ['SP', 'RJ', 'SC', 'BA', 'MG', 'AM', 'CE', 'ES'];
const values = ['', 'Érico', 'X', 'São Paulo', 'Avenida Central', '17'];
const plain: string[] = [];
const quoted: string[] = [];
let allChars = 0;
let selectedChars = 0;
let selectedRows = 0;
for (let index = 0; index < 128; ++index) {
  for (const state of states) {
    const row = Array.from({ length: fixedColumns }, (_, column) => values[column % values.length] ?? '');
    row[0] = String(plain.length);
    row[19] = state;
    plain.push(row.join(';'));
    quoted.push(row.map((field) => `"${field}"`).join(';'));
    const chars = row.reduce((total, field) => total + field.length, 0);
    allChars += chars;
    if (state === 'SP' || state === 'SC') {
      selectedChars += chars;
      ++selectedRows;
    }
  }
}

const plainBytes = Buffer.from(`${plain.join('\r\n')}\r\n`.repeat(repeats), 'latin1');
const quotedBytes = Buffer.from(`${quoted.join('\r\n')}\r\n`.repeat(repeats), 'latin1');
registerRows('Latin-1 csv.rows / unquoted', plainBytes, plain.length, allChars);
registerRows('Latin-1 csv.rows / quoted', quotedBytes, quoted.length, allChars);
registerRows('Latin-1 csv.rows / quoted membership', quotedBytes, selectedRows, selectedChars, {
  where: csv.column(19).isOneOf(['SP', 'SC']),
});
registerRows('Latin-1 csv.rows / quoted prefix', quotedBytes, selectedRows, selectedChars, { where: csv.column(19).startsWith('S') });
registerRows('Latin-1 csv.rows / quoted strict', quotedBytes, quoted.length, allChars, { strict: true });
registerRows('Latin-1 csv.rows / quoted maxRecordBytes 4 KiB', quotedBytes, quoted.length, allChars, { maxRecordBytes: 4096 });

async function* chunks(input: Buffer): AsyncGenerator<Uint8Array> {
  for (let start = 0; start < input.length; start += chunkSize) {
    yield input.subarray(start, start + chunkSize);
  }
}

function registerRows(
  name: string,
  input: Buffer,
  seedRows: number,
  seedChars: number,
  validationAndFilter: Pick<CsvRowsOptions, 'where' | 'strict' | 'maxRecordBytes'> = {},
): void {
  const expectedRows = seedRows * repeats;
  const expectedChars = seedChars * repeats;
  const options = { chunkSize, delimiter: ';', encoding: 'latin1', fixedColumns, reuseArrays: true, ...validationAndFilter } as const;
  bench(name, async () => {
    let rows = 0;
    let fields = 0;
    let chars = 0;
    for await (const batch of csv.rows(chunks(input), options)) {
      rows += batch.length;
      for (const row of batch) {
        fields += row.length;
        for (const field of row) {
          chars += field.length;
        }
      }
    }
    if (rows !== expectedRows || fields !== expectedRows * fixedColumns || chars !== expectedChars) {
      throw new Error('unexpected Latin-1 materialization totals');
    }
  });
}
