import {
  bench,
  summary,
} from 'mitata';
import { NativeCsvParser } from '../src/index.ts';

const ROWS = Number(Bun.env['CSV_LATIN1_DECODE_ROWS'] ?? 50_000);
const kinds = ['ascii-heavy', 'mixed', 'high-byte'] as const;

// An unaligned width exercises the decoder's tail as well as full SIMD blocks.
for (const width of [31, 128]) {
  summary(() => {
    for (const kind of kinds) {
      const { input, utf8Bytes } = makeLatin1Fixture(ROWS, width, kind);
      const first = input.toString('latin1', 0, width);
      const last = input.toString('latin1', (ROWS - 1) * (width + 1), input.length - 1);
      bench(`native latin1 decode / ${kind} / ${width} bytes`, () => {
        using parser = new NativeCsvParser({ delimiter: ',', encoding: 'latin1' });
        using batch = parser.writeBatch(input, true);
        if (
          batch.rowCount !== ROWS || batch.totalFields !== ROWS || batch.dataLength !== utf8Bytes
          || batch.fieldString(0, 0) !== first || batch.fieldString(ROWS - 1, 0) !== last
        ) {
          throw new Error('unexpected Latin-1 batch');
        }
      });
    }
  });
}

function makeLatin1Fixture(rows: number, width: number, kind: typeof kinds[number]): { input: Buffer; utf8Bytes: number; } {
  const input = Buffer.alloc(rows * (width + 1));
  let utf8Bytes = rows * width;
  let offset = 0;
  for (let row = 0; row < rows; ++row) {
    const sparseIndex = row % width;
    for (let index = 0; index < width; ++index) {
      const high = kind === 'high-byte' || (kind === 'mixed' ? (row + index) % 2 === 0 : index === sparseIndex);
      input[offset++] = high ? 0x80 + ((row + index) % 128) : 0x41 + ((row + index) % 26);
      utf8Bytes += Number(high);
    }
    input[offset++] = 0x0a;
  }
  return { input, utf8Bytes };
}
