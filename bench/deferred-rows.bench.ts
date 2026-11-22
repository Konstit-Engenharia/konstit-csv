import { bench } from 'mitata';
import {
  csv,
  NativeCsvParser,
} from '../src/index.ts';

// Unquoted rows with a transform and implicit columns exercise deferred field storage.
// The short fields fit in a libc++ string. The long fields require backing allocations.
const rows = 2048;
const columns = 8;
const transform = [csv.column(0).trim()];
const cases = ['short', 'mixed', 'long', 'after-wide'] as const;
type Scenario = typeof cases[number];

function inputChunk(scenario: Scenario): Buffer {
  const fields = Array.from({ length: columns }, (_, i) => {
    const width = scenario === 'short' || (scenario === 'mixed' && i < 6) ? 8 : 64;
    const field = String.fromCharCode(97 + i).repeat(width);
    return i === 0 ? ` ${field} ` : field;
  });
  return Buffer.from(`${fields.join(',')}\n`.repeat(rows));
}

function writeChunk(parser: NativeCsvParser, input: Buffer): void {
  using batch = parser.writeBatch(input);
  // Each row loses its delimiters, its newline and the two spaces around the first field.
  if (batch.rowCount !== rows || batch.totalFields !== rows * columns || batch.dataLength !== input.length - rows * (columns + 2)) {
    throw new Error('unexpected narrow batch');
  }
}

// Feed one 32 MiB record in pieces so the input fixture itself stays small.
// Close every batch before measuring recovery with the same parser.
function writeWideRow(parser: NativeCsvParser): void {
  const fieldsPerChunk = 128;
  const chunks = 256;
  const fieldBytes = 1024;
  const input = Buffer.from(`${'w'.repeat(fieldBytes)},`.repeat(fieldsPerChunk));
  for (let i = 0; i < chunks; ++i) {
    const last = i === chunks - 1;
    if (last) {
      input[input.length - 1] = 10;
    }
    using batch = parser.writeBatch(input);
    const expectedFields = last ? fieldsPerChunk * chunks : 0;
    if (batch.rowCount !== Number(last) || batch.totalFields !== expectedFields || batch.dataLength !== expectedFields * fieldBytes) {
      throw new Error('unexpected wide batch');
    }
  }
}

function residentKiB(): number {
  const ps = Bun.spawnSync(['ps', '-o', 'rss=', '-p', String(process.pid)]);
  const rss = Number(ps.stdout.toString().trim());
  if (!ps.success || !Number.isFinite(rss) || rss <= 0) {
    throw new Error('ps could not read the resident set size');
  }
  return rss;
}

function measureMemory(scenario: Scenario): void {
  const input = inputChunk(scenario);
  using parser = new NativeCsvParser({ transform });
  for (let i = 0; i < 32; ++i) {
    writeChunk(parser, input);
  }
  const warmRssKiB = residentKiB();
  if (scenario === 'after-wide') {
    writeWideRow(parser);
  }
  const resumedRssKiB = residentKiB();
  for (let i = 0; i < 128; ++i) {
    writeChunk(parser, input);
  }
  console.log(JSON.stringify({ scenario, warmRssKiB, resumedRssKiB, endRssKiB: residentKiB() }));
}

if (import.meta.main) {
  // On macOS, /usr/bin/time -l bun bench/deferred-rows.bench.ts after-wide also reports peak RSS.
  const scenario = cases.find((value) => value === Bun.argv[2]);
  if (!scenario) {
    throw new Error(`Choose a workload: ${cases.join(', ')}`);
  }
  measureMemory(scenario);
} else {
  for (const scenario of cases) {
    const input = inputChunk(scenario);
    bench(`deferred ${scenario} / ${input.length} bytes`, function*() {
      using parser = new NativeCsvParser({ transform });
      if (scenario === 'after-wide') {
        writeWideRow(parser);
      }
      yield () => writeChunk(parser, input);
    });
  }
}
