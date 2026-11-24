import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// Skip the header and stop after the first data row.
for await (const batch of csv.rows(orders, { skipRows: 1, limit: 1 })) {
  for (const row of batch) {
    console.log(row);
  }
}
