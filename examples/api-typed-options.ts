import { join } from 'node:path';
import {
  csv,
  type CsvNamedCountOptions,
  type CsvNamedRowsOptions,
  defineCountOptions,
  defineRowsOptions,
} from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');
const headers = ['customer', 'city', 'amount', 'order_id'] as const;

// Supplying names lets TypeScript check column references against this list.
// Skip the first record because the file also contains a header.
const summaryOptions = defineRowsOptions(
  {
    headers,
    skipRows: 1,
    columns: ['order_id', 'amount'] as const,
  } satisfies CsvNamedRowsOptions<typeof headers>,
);

const countOptions = defineCountOptions({ headers, skipRows: 1 } satisfies CsvNamedCountOptions<typeof headers>);

for await (const batch of csv.rows(orders, summaryOptions)) {
  // Each row is inferred as [string, string] in projection order.
  for (const [orderId, amount,] of batch) {
    console.log(`${orderId} costs ${amount}`);
  }
}

const count = await csv.count(orders, countOptions);
console.log(`Total orders: ${count}`);
