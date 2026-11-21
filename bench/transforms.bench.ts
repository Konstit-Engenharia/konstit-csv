import {
  bench,
  summary,
} from 'mitata';
import {
  csv,
  NativeCsvParser,
} from '../src/index.ts';

// Compare complete parse, filter, projection and cleanup. The plain parser measures
// the cost floor for emitting the same rows without cleaning their fields.
const cases = [
  ['ASCII', 'utf8', '  Sao Joao  '],
  ['multilingual', 'utf8', '\u00a0Αθήνα Straße São João ❤️\u202f'],
  ['Latin-1', 'latin1', '\u00a0São João Straße\u00a0'],
] as const;
const transform = [csv.column(1).trim().unaccent().upper()];
const whitespace = /^\p{White_Space}+|\p{White_Space}+$/gu;

function cleanup(value: string): string {
  return value.replace(whitespace, '').normalize('NFD')
    .replace(/\p{Diacritic}/gu, '').normalize('NFC').toUpperCase();
}

for (const [label, encoding, name,] of cases) {
  const input = Buffer.from(Array.from({ length: 4096 }, (_, i) => `${i % 4},${name},${i}\n`).join(''), encoding);
  const options = { columns: [1] as const, encoding, where: csv.column(0).equals('0') };
  const transformed = { ...options, transform };
  const expected = cleanup(name);
  summary(() => {
    for (const mode of ['plain', 'native', 'JS'] as const) {
      bench(`${label} / ${mode}`, async () => {
        const rows = await csv.parse(input, mode === 'native' ? transformed : options);
        let total = 0;
        for (const [value,] of rows) {
          total += (mode === 'JS' ? cleanup(value) : value).length;
        }
        if (rows.length !== 1024 || total !== 1024 * (mode === 'plain' ? name : expected).length) {
          throw new Error('unexpected transform benchmark output');
        }
        return total;
      });
    }
  });
}

// Projected fields use the buffered parser. Compare ordinary ASCII, a single accent
// in a long field, and a filter that also emits its original non-ASCII value.
for (const width of [32, 8192]) {
  const ascii = 'aBcD'.repeat(width / 4);
  const accented = `\u00a0${'a'.repeat(width - 3)}É\u0085`;
  const key = 'É'.repeat(width);
  for (
    const [name, field, expected, step, filter,] of [
      ['ASCII upper', ascii, ascii.toUpperCase(), csv.column(0).upper(), false],
      ['ASCII trim', ascii, ascii, csv.column(0).trim(), false],
      ['accented trim', accented, accented.slice(1, -1), csv.column(0).trim(), false],
      ['filter and emit', key, key, csv.column(1).lower(), true],
    ] as const
  ) {
    const input = Buffer.from(`${field},${filter ? 'É' : 'x'}\n`.repeat(256), 'latin1');
    const options = {
      encoding: 'latin1',
      columns: filter ? [0, 1] : [0],
      transform: [step],
      ...(filter ? { equalsFilter: { column: 0, value: key } } : {}),
    } as const;
    const expectedBytes = 256 * (Buffer.byteLength(expected) + (filter ? 2 : 0));
    bench(`Latin-1 buffered / ${width} bytes / ${name}`, () => {
      using parser = new NativeCsvParser(options);
      using batch = parser.writeBatch(input, true);
      if (batch.rowCount !== 256 || batch.dataLength !== expectedBytes) {
        throw new Error('unexpected buffered transform output');
      }
      return batch.dataLength;
    });
  }
}

// Measure the cost of calendar validation and formatting over the same projected rows.
const dates = ['20000229', '30-04-2026', '00000000', '2026-04-31', '2026-12-01', '17/11/2026'];
const formatted = ['2000-02-29', '2026-04-30', '', '', '2026-12-01', '2026-11-17'];
const dateInput = Buffer.from(Array.from({ length: 4096 }, (_, i) => `${i},${dates[i % dates.length]}\n`).join(''));
const projection = { columns: [1] as const };
const dateOptions = { ...projection, transform: [csv.column(1).date('YYYY-MM-DD')] };
summary(() => {
  for (const [label, options, expected,] of [['plain', projection, dates], ['native', dateOptions, formatted]] as const) {
    bench(`dates / ${label}`, async () => {
      const rows = await csv.parse(dateInput, options);
      if (rows.length !== 4096 || !rows.every(([value,], i) => value === expected[i % expected.length])) {
        throw new Error('unexpected date benchmark output');
      }
      return rows.length;
    });
  }
});

// Compare the same global edit with literal search and RE2. Small inputs include
// a larger share of parser setup; larger inputs reuse the regex over more fields.
for (const size of [16, 4096]) {
  const input = Buffer.from('id,BR/São/Paulo\nid,Brasília\n'.repeat(size / 2));
  summary(() => {
    for (
      const [label, search, replacement,] of [
        ['literal', '/', '-'],
        ['RE2', /\//u, '-'],
        ['RE2 capture', /(?<letter>.)\//u, '$<letter>-'],
      ] as const
    ) {
      const options = { ...projection, transform: [csv.column(1).replace(search, replacement)] };
      bench(`replace / ${size} rows / ${label}`, async () => {
        const rows = await csv.parse(input, options);
        if (rows.length !== size || !rows.every(([value,], i) => value === (i % 2 === 0 ? 'BR-São-Paulo' : 'Brasília'))) {
          throw new Error('unexpected replacement benchmark output');
        }
        return rows.length;
      });
    }
  });
}
