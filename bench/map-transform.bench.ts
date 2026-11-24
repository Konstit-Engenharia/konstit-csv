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
const chains = [
  ['map', csv.column(0)],
  ['trim + map', csv.column(0).trim()],
] as const;

for (const width of [2, 64]) {
  const keyAt = (index: number) => index.toString(36).padStart(width, '0');
  const entries = new Map(Array.from({ length: keyCount }, (_, index) => {
    const key = keyAt(index);
    return [key, `mapped:${key}`] as const;
  }));

  for (const [name, chain,] of chains) {
    summary(() => {
      for (const scenario of ['hits', 'misses', 'defaults'] as const) {
        const keys = Array.from({ length: rowCount }, (_, row) => keyAt(row % keyCount + (scenario === 'hits' ? 0 : keyCount)));
        const fallback = scenario === 'defaults' ? 'unknown' : undefined;
        // Include both ASCII and Unicode whitespace around the keys before trimming.
        const fields = name === 'map' ? keys : keys.map((key, row) => row % 4 === 0 ? `\u00a0${key}\u2003` : ` \t${key} `);
        const input = Buffer.from(`${fields.join('\n')}\n`);
        const expected = Buffer.from(keys.map((key) => entries.get(key) ?? fallback ?? key).join(''));
        const transform = [chain.map(entries, fallback)];

        bench(`${name} / ${width}-byte keys / ${scenario}`, function*() {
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
}
