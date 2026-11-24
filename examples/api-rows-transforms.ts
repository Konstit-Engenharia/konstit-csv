import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Clean export fields and format the order ID for display.
for await (
  const batch of csv.rows(orders, {
    headers: true,
    mapped: true,
    columns: ['order_id', 'customer', 'city', 'amount'],
    transform: (column) => [
      column('customer').trim().replace(/\s+/, ' '),
      column('city').trim().replace(/\s+/, ' '),
      column('amount').replace(',', '.'),
      column('order_id').replace(/^(?<state>[A-Z]{2})-(\d+)$/, 'Order $2 ($<state>)'),
    ],
  })
) {
  for (const order of batch) {
    console.log(`${order.order_id} | ${order.customer} | ${order.city} | ${order.amount}`);
  }
}
