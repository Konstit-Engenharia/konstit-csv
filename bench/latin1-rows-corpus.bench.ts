import {
  bench,
  summary,
} from 'mitata';
import assert from 'node:assert/strict';
import {
  latin1CorpusChunkSize,
  latin1CorpusPath,
  scanLatin1Corpus,
} from './example/latin1-rows.ts';

// Compare end-to-end row materialization against a default read of the same
// corpus. The validated cases exercise the record scanner and output layout.
const cases = [
  ['default', {}],
  ['strict', { strict: true }],
  ['cap-1mib', { maxRecordBytes: 1024 * 1024 }],
  ['cap-4kib', { maxRecordBytes: 4 * 1024 }],
] as const;
const path = Bun.env['CSV_BENCH_FILE'] ?? latin1CorpusPath;
const corpusBytes = 6_780_467_695;

if (import.meta.main) {
  // One timed scan per process keeps the benchmark comparable across revisions.
  const selected = cases.find(([mode,]) => mode === Bun.argv[2]);
  if (selected === undefined) {
    throw new Error('Expected default, strict, cap-1mib, or cap-4kib');
  }
  const [mode, options,] = selected;
  verifyCorpus();
  await scanLatin1Corpus(path, { ...options, limit: 100_000 });
  Bun.gc(true);
  const start = Bun.nanoseconds();
  const totals = await scanLatin1Corpus(path, options);
  const seconds = (Bun.nanoseconds() - start) / 1e9;
  console.log(JSON.stringify({ mode, bytes: corpusBytes, chunkSize: latin1CorpusChunkSize, seconds, ...totals }));
} else {
  summary(() => {
    for (const [mode, options,] of cases) {
      bench(`Latin-1 csv.rows corpus / ${mode}`, function*() {
        verifyCorpus();
        yield async () => {
          await scanLatin1Corpus(path, options);
        };
      }).baseline(mode === 'default');
    }
  });
}

function verifyCorpus(): void {
  assert.equal(Bun.file(path).size, corpusBytes, `Expected the complete Latin-1 corpus at ${path}`);
}
