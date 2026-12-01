import {
  bench,
  summary,
} from 'mitata';
import { NativeCsvParser } from '../src/index.ts';

const ROWS = Number(Bun.env['CSV_QUOTED_CLOSE_BENCH_ROWS'] ?? 20_000);
const DENSE_ESCAPES = Number(Bun.env['CSV_QUOTED_CLOSE_ESCAPES'] ?? 64);

// Keep the encoded field width fixed so each workload scans the same number of bytes.
for (const [density, escapes,] of [['sparse', 1], ['dense', DENSE_ESCAPES]] as const) {
  const padding = 'a'.repeat(Math.max(0, DENSE_ESCAPES - escapes));
  const encoded = `left ${padding}${'""'.repeat(escapes)}${padding} right`;
  const decoded = `left ${padding}${'"'.repeat(escapes)}${padding} right`;
  const input = Buffer.from(makeQuotedCloseFixture(ROWS, encoded));

  summary(() => {
    for (const destination of ['arena', 'field buffer'] as const) {
      // Filtering on the escaped field forces it to be decoded into the parser's field buffer.
      const filters = destination === 'field buffer' ? [{ column: 1, prefix: 'left ' }] : undefined;
      bench(`native quoted close / ${density} (${escapes}) / ${destination}`, () => {
        using parser = new NativeCsvParser({ delimiter: ';', encoding: 'utf8', filters });
        using batch = parser.writeBatch(input, true);
        if (
          batch.rowCount !== ROWS || batch.totalFields !== 3 * ROWS
          || batch.fieldString(0, 1) !== decoded || batch.fieldString(ROWS - 1, 2) !== `tail ${ROWS - 1}`
        ) {
          throw new Error('unexpected escaped-quote batch');
        }
      });
    }
  });
}

function makeQuotedCloseFixture(rows: number, encoded: string): string {
  let output = '';
  for (let i = 0; i < rows; ++i) {
    output += `${i};"${encoded}";tail ${i}\n`;
  }
  return output;
}
