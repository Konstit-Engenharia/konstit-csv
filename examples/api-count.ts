import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Read the header for column names and count only data rows.
const total = await csv.count(orders, { headers: true });
console.log(`Total orders: ${total}`);

const saoPauloOrders = await csv.count(orders, {
  headers: true,
  where: (column) => column('order_id').startsWith('SP-'),
});
console.log(`Orders from São Paulo: ${saoPauloOrders}`);
