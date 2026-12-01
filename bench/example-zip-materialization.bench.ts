import {
  bench,
  summary,
} from 'mitata';
import {
  latin1CorpusChunkSize,
  latin1CorpusPath,
  scanLatin1Corpus,
} from './example/latin1-rows.ts';

// Compare the complete read, decode and materialization of the same 30-column
// Latin-1 corpus. Consume every field before the next batch reuses the arrays.
summary(() => {
  for (const path of [latin1CorpusPath, `${latin1CorpusPath}.zip`]) {
    bench(`${path} (${latin1CorpusChunkSize} byte chunks)`, async () => {
      await scanLatin1Corpus(path);
    }).baseline(path === latin1CorpusPath);
  }
});
