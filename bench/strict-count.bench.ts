import {
  bench,
  summary,
} from 'mitata';
import { NativeCsvParser } from '../src/index.ts';

// Counting and counting a materialized field batch validate identical CSV records.
// The sparse predicate also exercises validation of the discarded rows.
const total = 16_384;
const source = Buffer.from(Array.from({ length: total }, (_, i) => `${i % 16 === 0 ? 'keep' : 'drop'},"${i}\nvalue",x\r\n`).join(''));
for (const filtered of [false, true]) {
  const expected = filtered ? total / 16 : total;
  const filters = filtered ? [{ column: 0, value: 'keep' }] : undefined;
  summary(() => {
    for (const mode of ['batch', 'count']) {
      bench(`strict ${mode} / ${filtered ? '1 in 16' : 'all rows'}`, function*() {
        using parser = new NativeCsvParser({ strict: true, filters });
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
