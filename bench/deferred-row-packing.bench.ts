import {
  bench,
  summary,
} from 'mitata';
import { NativeCsvParser } from '../src/index.ts';

const fieldsPerIteration = 65_536;
const shortFields = ['', 'a', 'abc', 'abcdefgh', 'abcdefghijklmnop'];

function makeFields(width: number): string[] {
  const fields = Array.from({ length: width }, (_, index) => shortFields[index % shortFields.length] ?? '');
  fields[0] = 'first';
  fields[width - 1] = 'last';
  return fields;
}

summary(() => {
  for (const width of [8, 32, 512, 1024]) {
    // Reordered columns force the parser to hold fields until the row is complete.
    const columns = Array.from({ length: width }, (_, index) => width - index - 1);
    const rows = fieldsPerIteration / width;
    const row = `${makeFields(width).join(',')}\n`;
    const input = Buffer.from(row.repeat(rows));
    bench(`reordered projection / ${width} short fields`, function*() {
      using parser = new NativeCsvParser({ delimiter: ',', encoding: 'utf8', columns });
      yield () => {
        using batch = parser.writeBatch(input);
        if (
          batch.rowCount !== rows || batch.totalFields !== fieldsPerIteration || batch.dataLength !== input.length - fieldsPerIteration
          || batch.fieldString(0, 0) !== 'last' || batch.fieldString(rows - 1, width - 1) !== 'first'
        ) {
          throw new Error('unexpected reordered batch');
        }
      };
    });
  }
});

summary(() => {
  const width = 4096;
  const split = 3584;
  const fields = makeFields(width);
  const prefix = Buffer.from(`${fields.slice(0, split).join(',')},`);
  const suffix = Buffer.from(`${fields.slice(split).join(',')}\n`);
  const rows = fieldsPerIteration / width;
  for (const encoding of ['utf8', 'latin1'] as const) {
    bench(`carried ${encoding} row / ${width} short fields`, function*() {
      using parser = new NativeCsvParser({ delimiter: ',', encoding });
      yield () => {
        for (let index = 0; index < rows; ++index) {
          using pending = parser.writeBatch(prefix);
          using batch = parser.writeBatch(suffix);
          if (
            pending.rowCount !== 0 || pending.totalFields !== 0 || batch.rowCount !== 1 || batch.totalFields !== width
            || batch.dataLength !== prefix.length + suffix.length - width
            || batch.fieldString(0, 0) !== 'first' || batch.fieldString(0, width - 1) !== 'last'
          ) {
            throw new Error('unexpected carried batch');
          }
        }
      };
    });
  }
});
