import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

for await (
  using batch of csv.batches(orders, {
    skipRows: 1,
    columns: [3, 2], // Store order_id and amount in that order.
  })
) {
  // Read the projected fields by their positions in the batch.
  batch.forEachRow((row) => {
    console.log(`${row.get(0)} costs ${row.get(1)}`);
  });
}
