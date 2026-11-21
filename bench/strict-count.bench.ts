import {
  bench,
  summary,
} from 'mitata';
import { NativeCsvParser } from '../src/index.ts';

// Compare count-only validation with materializing a batch for the same records.
// A sparse filter measures the cost of validating records it discards.
const total = 16_384;
const mixed = Buffer.from(Array.from({ length: total }, (_, i) => `${i % 16 === 0 ? 'keep' : 'drop'},"${i}\nvalue",x\r\n`).join(''));
// The large Latin-1 import has 30 individually quoted fields per LF-delimited record.
const quotedTail = ';"São Paulo"'.repeat(28);
const quoted = Buffer.from(
  Array.from({ length: total }, (_, i) => `"${i % 16 === 0 ? 'keep' : 'drop'}";"${i}"${quotedTail}\n`).join(''),
  'latin1',
);
for (
  const [label, source, encoding, delimiter,] of [
    ['mixed UTF-8', mixed, 'utf8', ','],
    ['fully quoted Latin-1', quoted, 'latin1', ';'],
  ] as const
) {
  for (const filtered of [false, true]) {
    const expected = filtered ? total / 16 : total;
    const filters = filtered ? [{ column: 0, value: 'keep' }] : undefined;
    summary(() => {
      for (const mode of ['batch', 'count']) {
        bench(`strict ${mode} / ${label} / ${filtered ? '1 in 16' : 'all rows'}`, function*() {
          using parser = new NativeCsvParser({ strict: true, filters, encoding, delimiter });
          yield () => {
            parser.reset();
            if (mode === 'count') {
              if (parser.writeCount(source, true) !== expected) {
                throw new Error('unexpected count');
              }
            } else {
              using batch = parser.writeBatch(source, true);
              if (batch.rowCount !== expected) {
                throw new Error('unexpected batch size');
              }
            }
          };
        });
      }
    });
  }
}
