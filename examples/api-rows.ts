import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Select Espírito Santo orders with amounts written like "9,90".
for await (
  const batch of csv.rows(orders, {
    headers: true,
    columns: ['order_id', 'amount'],
    where: (column) =>
      csv.all(
        column('order_id').startsWith('ES-'),
        column('amount').hasMatch(/^\d+,\d{2}$/),
      ),
    mapped: true,
  })
) {
  for (const order of batch) {
    console.log(order);
  }
}
