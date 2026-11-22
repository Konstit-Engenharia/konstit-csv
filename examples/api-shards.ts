import { csv } from '../src/index.ts';
import {
  DELIMITER,
  FILE,
} from './config.ts';

/**
 * Find record-safe byte ranges for an application-owned processing pipeline.
 * Dividing a file at arbitrary byte positions would be incorrect when fields
 * contain embedded newlines.
 */
const SHARDS = Number(Bun.env['CSV_SHARD_COUNT'] ?? 4);

// Offsets contain record-safe starts plus the terminal file boundary. The API
// validates the requested count and requires a one-character delimiter.
const offsets = csv.findCsvSafeSplitOffsets(FILE, SHARDS, { delimiter: DELIMITER });

// Shards are the convenient range form. `start` and `end` are inclusive byte
// positions, and empty ranges are omitted. These helpers only calculate ranges
// so the caller can decide how to process them.
const shards = csv.findCsvSafeShards(FILE, SHARDS, { delimiter: DELIMITER });

console.log({
  delimiter: DELIMITER,
  file: FILE,
  offsets,
  shardCount: SHARDS,
  shards,
});
