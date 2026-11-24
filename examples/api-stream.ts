import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');

// rows() accepts a byte stream as well as a file path.
for await (
  const batch of csv.rows(orderExport(), {
    headers: true,
    columns: ['order_id'],
    skipEmptyLines: true,
    maxRecordBytes: 1024,
  })
) {
  for (const [orderId,] of batch) {
    console.log(orderId);
  }
}

async function* orderExport(): AsyncGenerator<Uint8Array> {
  // Simulate an export with a blank line before the header.
  yield new TextEncoder().encode('\n');
  yield* Bun.file(orders).stream();
}
