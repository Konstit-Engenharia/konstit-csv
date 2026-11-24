import {
  bench,
  summary,
} from 'mitata';
import {
  csv,
  NativeCsvParser,
} from '../src/index.ts';

// Compare native batch writes with prepared maps for short codes and longer labels.
// Reuse the parser so the timed work includes lookup and output writes without map setup.
const rowCount = 8192;
const keyCount = 64;

for (const width of [2, 64]) {
  const keyAt = (index: number) => index.toString(36).padStart(width, '0');
  const entries = new Map(Array.from({ length: keyCount }, (_, index) => {
    const key = keyAt(index);
    return [key, `mapped:${key}`] as const;
  }));

  summary(() => {
    for (const scenario of ['hits', 'misses', 'defaults'] as const) {
      const keys = Array.from({ length: rowCount }, (_, row) => keyAt(row % keyCount + (scenario === 'hits' ? 0 : keyCount)));
      const fallback = scenario === 'defaults' ? 'unknown' : undefined;
      const input = Buffer.from(`${keys.join('\n')}\n`);
      const expected = Buffer.from(keys.map((key) => entries.get(key) ?? fallback ?? key).join(''));
      const transform = [csv.column(0).map(entries, fallback)];

      bench(`map / ${width}-byte keys / ${scenario}`, function*() {
        using parser = new NativeCsvParser({ encoding: 'utf8', transform });
        {
          using batch = parser.writeBatch(input, true);
          if (!batch.data().equals(expected) || batch.rowCount !== rowCount || batch.totalFields !== rowCount) {
            throw new Error('unexpected map output');
          }
        }
        yield () => {
          parser.reset();
          using batch = parser.writeBatch(input, true);
          if (batch.rowCount !== rowCount || batch.totalFields !== rowCount || batch.dataLength !== expected.length) {
            throw new Error('unexpected map batch shape');
          }
          return batch.dataLength;
        };
      });
    }
  });
}
