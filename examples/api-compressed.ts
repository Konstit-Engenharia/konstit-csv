import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Make a gzip payload from the sample. A download can supply the byte stream directly.
const gzip = Bun.gzipSync(await Bun.file(orders).bytes());
const input = new Blob([gzip]).stream();

const count = await csv.count(input, {
  headers: true,
  delimiter: 'auto',
});

console.log(`Read ${count} orders from gzip`);
