import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Check the header, quote syntax, and field count before accepting the export.
const count = await csv.count(orders, {
  headers: true,
  strict: true,
  expectedHeaders: ['customer', 'city', 'amount', 'order_id'],
  minDataRows: 1,
});

console.log(`Validated ${count} orders`);
