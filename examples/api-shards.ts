import { join } from 'node:path';
import { csv } from '../src/index.ts';

const orders = join(import.meta.dir, 'orders.csv');
const file = Bun.file(orders);

// Each range starts on a record boundary, so it can be parsed independently.
const shards = csv.findCsvSafeShards(orders, 2, { delimiter: ',' });
for (const { start, end } of shards) {
  // The shard end is inclusive. Blob.slice() takes an exclusive end.
  const bytes = await file.slice(start, end + 1).bytes();
  const orderIds = await csv.parse(bytes, {
    columns: [3], // order_id
    skipRows: start === 0 ? 1 : 0, // Only the first shard has a header.
  });

  console.log(`Bytes ${start}–${end}`, orderIds.flat());
}
