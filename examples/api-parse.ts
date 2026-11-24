import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Use parse() when the complete input fits in memory.
const bytes = await Bun.file(orders).bytes();
const rows = await csv.parse(bytes, {
  skipRows: 1,
  columns: [3, 2], // order_id, amount
});

console.log(rows);
