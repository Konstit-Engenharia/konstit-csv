# Benchmarks

[README](../README.md) · [API guide](./api.md) · [Contributing](../CONTRIBUTING.md)

Run benchmarks from a repository checkout after following the [development setup](../CONTRIBUTING.md).
Full-file runs are CPU-bound; run them serially to avoid competing for CPU time when comparing results.

Results below were measured on November 22, 2026 at commit `29e29d1`, on an Apple M4 with 16 GiB of RAM,
macOS 27.2.1 arm64 and Bun 1.4.5. All `@konstit/csv` timings used the freshly rebuilt
`prebuilds/darwin-arm64/libcsv_native.dylib`, which matched the tracked binary byte for byte.
The ZIP count, ZIP API and CLI, and full-file filtered comparisons used hyperfine 2.0.0.
Where shown, ± denotes one sample standard deviation.

## Prepare the datasets

The files in `corpus/large/` are too large to commit to the repository. Download and prepare them with Bun:

```sh
bun scripts/download-large-corpus.ts
```

The script requires `unzip` and skips files that already exist.

- `example.csv` is an approximately 6 GB ISO-8859-1-encoded Brazilian government data dump after extraction. The source is
  [Arquivos Receita](https://arquivos.receitafederal.gov.br/public.php/dav/files/gn672Ad4CF8N6TK/Dados/Cadastros/CNPJ/2026-08/Estabelecimentos0.zip).
- `formatted_addresses_tagged.random.tsv.gz` is part of the libpostal training data and remains compressed for the
  benchmarks. The source is the
  [Internet Archive](https://archive.org/download/libpostal-parser-training-data-20170304/formatted_addresses_tagged.random.tsv.gz).

For manual downloads, place both files in `corpus/large/` before running the benchmarks or examples that use them.
`example.csv` is semicolon-delimited and uses Latin-1. When reading it through the API, specify both settings:

```ts
import { csv } from '@konstit/csv';

for await (
  const batch of csv.rows('corpus/large/example.csv', {
    delimiter: ';',
    encoding: 'latin1',
    columns: [0, 1, 2],
  })
) {
  for (const row of batch) {
    console.log(row);
  }
}
```

This example demonstrates the input settings; it is not a benchmark. Printing every row adds substantial I/O work.

## Count a ZIP entry

The ZIP count benchmark uses `corpus/large/example.csv.zip`. Its DEFLATE-compressed `example.csv` entry occupies
2,013,124,420 bytes and expands to 6,780,467,695 bytes. Each scan counts 29,093,533 records.

```sh
CSV_NATIVE_LIBRARY_PATH="$PWD/prebuilds/darwin-arm64/libcsv_native.dylib" \
  hyperfine --warmup 1 --runs 5 --show-output 'bun --silent src/cli.ts count corpus/large/example.csv.zip'
```

After one warmup, the five measured scans averaged **5.868 ± 0.010 s**, with a range of 5.858–5.879 s.

The producer inflates and CRC-checks the next chunk while the CSV parser scans the current one.
Copying each chunk into a reusable parser buffer keeps the background thread's memory independent of Bun's heap.

## ZIP file APIs and CLI

The table shows mean wall time over three full scans per workload. The ZIP reader overlaps decompression
with row and batch parsing. It uses system zlib on macOS arm64 and zlib-ng on Linux x64 and macOS x64.

| Workload              | Mean wall time ± σ | Output check                                                    |
| --------------------- | -----------------: | --------------------------------------------------------------- |
| CLI `count`           |    5.806 ± 0.012 s | 29,093,533 records                                              |
| Filtered `csv.rows()` |    6.473 ± 0.005 s | 11,516,955 rows, 345,508,650 cells and 1,808,786,228 characters |
| Filtered CLI `lines`  |    6.296 ± 0.011 s | Same SHA-256 digest on all three runs                           |

The row benchmark uses the Latin-1 filters and materialization loop described below, reading the `example.csv`
entry in 1 MiB chunks. The CLI output benchmark includes the cost of hashing the projected records.
All three runs produced `81f8eee44ad0d5d85696f3cdc615444a8d2f77389fd7b1d0bda60bb0102aac26`.
Use `hyperfine --shell=default --runs 3 --show-output` to time the commands.

```sh
set -o pipefail
bun bench/csv-parser/example-file.ts konstit-csv-zip
bun --silent src/cli.ts lines corpus/large/example.csv.zip --where-eq 19=EX --columns 0,19 | shasum -a 256
```

## Materialize every row from plain CSV and ZIP

```sh
bun run bench -- example-zip-materialization.bench.ts
CSV_BENCH_CHUNK_SIZE=262144 bun run bench -- example-zip-materialization.bench.ts
```

This benchmark reads `corpus/large/example.csv` and `corpus/large/example.csv.zip` through `csv.rows()`.
Both use automatic compression detection, a semicolon delimiter, Latin-1, `fixedColumns: 30` and
`reuseArrays: true`. Each scan consumes every field before advancing the batch and checks for 29,093,533 rows,
872,805,990 cells and 4,162,040,956 characters. The chunk size defaults to 1 MiB and can be set with
`CSV_BENCH_CHUNK_SIZE`.

At each chunk size, each input ran once to warm up and then 12 times for measurement.
The inputs ran serially, plain CSV first, with the filesystem cache left warm.
Throughput uses the 6,780,467,695-byte uncompressed size for both inputs.

| Input             | Chunk size | Mean wall time |       Min–max | Throughput |
| ----------------- | ---------: | -------------: | ------------: | ---------: |
| `example.csv`     |      1 MiB |        10.09 s |  9.78–10.18 s |  641 MiB/s |
| `example.csv.zip` |      1 MiB |        10.09 s | 10.02–10.25 s |  641 MiB/s |
| `example.csv`     |    256 KiB |        10.24 s | 10.07–10.28 s |  631 MiB/s |
| `example.csv.zip` |    256 KiB |        10.14 s | 10.08–10.17 s |  638 MiB/s |

Both means rounded to 10.09 s at 1 MiB. At 256 KiB, the ZIP mean was 0.10 s lower. The measured ranges overlapped
at both chunk sizes.
The native ZIP reader inflates and CRC-checks the next chunk while the current chunk is parsed and materialized.

## Materialize validated Latin-1 rows

```sh
bun run bench -- latin1-rows-corpus.bench.ts
```

The benchmark scans the complete `example.csv` through `csv.rows()` in default mode, strict mode, and with
`maxRecordBytes` set to 1 MiB or 4 KiB. All four cases use 1 MiB chunks by default, reuse row arrays, and
check the row, field, and character totals. Use `--filter` to select a case or set `CSV_BENCH_FILE` to point
to another copy of the corpus.

Run a single timed scan in a fresh process when comparing revisions. Use the same corpus and the native library
built from each checkout. For older revisions, copy `bench/latin1-rows-corpus.bench.ts` and
`bench/example/latin1-rows.ts` into the matching paths. The mode argument can be `default`, `strict`,
`cap-1mib`, or `cap-4kib`.

```sh
bun run with:native-build bun bench/latin1-rows-corpus.bench.ts strict
```

## Full-file filtered materialization

Each command reads the complete ISO-8859-1 file at `corpus/large/example.csv` and materializes every field in rows
where column 5 equals `02` and column 19 differs from `EX` (zero-based indexes). The input has no header.

- `@konstit/csv` filters in native code and returns matching rows through `csv.rows()` with `reuseArrays: true`.
- `csv-parser` reads a stream decoded by `iconv-lite` and filters the resulting JavaScript rows.

```sh
bun run bench:csv-parser:example
```

`hyperfine` must be available on `PATH`. Each target ran twice, with a fresh process for each scan.
All four runs produced 11,516,955 rows, 345,508,650 cells, and
1,808,786,228 characters from the 6,780,467,695-byte corpus.

| Implementation                   | Mean wall time ± σ |    Throughput | Mean peak RSS ± σ | Throughput vs. csv-parser |
| -------------------------------- | -----------------: | ------------: | ----------------: | ------------------------: |
| `@konstit/csv` with `csv.rows()` |    5.366 ± 0.017 s | 1,205.0 MiB/s |   102.8 ± 0.2 MiB |                    18.47× |
| `iconv-lite` + `csv-parser`      |   99.090 ± 0.225 s |    65.3 MiB/s |  152.1 ± 21.0 MiB |                     1.00× |

Throughput is the original corpus size divided by mean wall time.

These are recorded results from two runs on one machine, not a universal performance guarantee. Hardware, runtime,
encoding, filters, output representation, and input shape affect results. Re-run the comparison in your environment
before using these figures to make a performance decision.

## TurboCSV library comparison

```sh
bun run bench:libs-comparison
```

This ports [TurboCSV's file benchmark](https://github.com/bytebrujo/bun-csv/blob/d1217818230788a8a4f48ebc023a71cd1a57feb4/test/benchmark-comparison.ts).
It reads the 1k row UTF-8 fixture from `corpus/bench/benchmark-1k.csv` and generates and reuses the 10k and 100k row
fixtures in `corpus/turbocsv/`. The runner also picks up
[`customers-100.csv`](https://github.com/bytebrujo/bun-csv/blob/d1217818230788a8a4f48ebc023a71cd1a57feb4/samples/customers-100.csv)
and [Datablist's `customers-100000.csv`](https://www.datablist.com/learn/csv/download-sample-csv-files#customers-dataset)
if placed there. TurboCSV fast mode runs only on unquoted inputs.

Each parser reads the file, excludes the header, and consumes the first field of each data row. Each run checks the row
count and sum of IDs. Both `@konstit/csv` cases use `columns: [0]` to select just the ID. TurboCSV and
`@konstit/csv` batches read the ID through row views. The `@konstit/csv` rows case uses `reuseArrays: true`.
PapaParse, csv-parse (sync), csv-parser, and fast-csv parse header-keyed objects.
After one warmup per parser and file, the runner takes the mean of the middle three of five timed reads.
The multiplier in parentheses is elapsed time divided by the fastest time for that fixture.

| Parser                 | 1k rows (ms) | 1k MiB/s |  10k rows (ms) | 10k MiB/s |  100k rows (ms) | 100k MiB/s |
| ---------------------- | -----------: | -------: | -------------: | --------: | --------------: | ---------: |
| `@konstit/csv batches` | 0.47 (1.27×) |    200.9 |   2.46 (1.48×) |     395.1 |   17.24 (1.37×) |      576.8 |
| `@konstit/csv rows`    | 0.38 (1.01×) |    252.6 |   1.67 (1.00×) |     583.3 |   12.59 (1.00×) |      789.6 |
| TurboCSV               | 0.57 (1.54×) |    166.3 |   5.40 (3.24×) |     180.0 |   45.48 (3.61×) |      218.6 |
| TurboCSV fast          | 0.37 (1.00×) |    255.5 |   3.22 (1.93×) |     301.6 |   26.69 (2.12×) |      372.6 |
| PapaParse              | 0.60 (1.62×) |    157.9 |   5.37 (3.22×) |     180.9 |   52.21 (4.15×) |      190.4 |
| csv-parse (sync)       | 2.78 (7.45×) |     34.3 | 20.77 (12.46×) |      46.8 | 206.90 (16.43×) |       48.1 |
| csv-parser             | 1.92 (5.13×) |     49.8 |  10.81 (6.48×) |      90.0 |  104.96 (8.33×) |       94.7 |
| fast-csv               | 3.27 (8.76×) |     29.1 | 23.77 (14.26×) |      40.9 | 231.15 (18.36×) |       43.0 |

The quoted customer fixtures were 17,159 bytes (100 rows) and 17,317,579 bytes (100k rows).

| Parser                 | 100 customers (ms) | 100 MiB/s | 100k customers (ms) | 100k MiB/s |
| ---------------------- | -----------------: | --------: | ------------------: | ---------: |
| `@konstit/csv batches` |       0.16 (1.84×) |     103.2 |       20.44 (1.43×) |      807.9 |
| `@konstit/csv rows`    |       0.10 (1.18×) |     161.3 |       14.33 (1.00×) |    1,152.1 |
| TurboCSV               |       0.09 (1.00×) |     190.5 |       49.98 (3.49×) |      330.4 |
| PapaParse              |       0.16 (1.82×) |     104.6 |       55.01 (3.84×) |      300.2 |
| csv-parse (sync)       |       0.81 (9.45×) |      20.1 |     312.91 (21.83×) |       52.8 |
| csv-parser             |       0.38 (4.45×) |      42.8 |     159.33 (11.12×) |      103.7 |
| fast-csv               |       0.42 (4.93×) |      38.6 |     312.34 (21.79×) |       52.9 |

`bun run bench -- comparison/libs-comparison.bench.ts` measures the same workloads with mitata.
The values below are mitata's mean milliseconds to read each file and consume its IDs.

| Parser                 | 1k rows | 10k rows | 100k rows | 100 customers | 100k customers |
| ---------------------- | ------: | -------: | --------: | ------------: | -------------: |
| `@konstit/csv batches` |   0.233 |     1.84 |     17.78 |         0.092 |          20.11 |
| `@konstit/csv rows`    |   0.194 |     1.28 |     12.21 |         0.081 |          14.77 |
| TurboCSV               |   0.469 |     4.61 |     47.13 |         0.073 |          49.83 |
| TurboCSV fast          |   0.249 |     2.40 |     25.83 |             — |              — |
| PapaParse              |   0.494 |     4.98 |     51.67 |         0.073 |          54.80 |
| csv-parse (sync)       |    2.02 |    20.15 |    207.23 |         0.345 |         306.95 |
| csv-parser             |    1.07 |    10.55 |    105.80 |         0.214 |         161.23 |
| fast-csv               |    2.15 |    22.17 |    233.31 |         0.311 |         309.06 |

`@konstit/csv rows` had the shortest time on three fixtures in the five-read comparison and on four in mitata.
TurboCSV fast led the 1k-row fixture in the five-read comparison, and TurboCSV led the 100-customer fixture.
For that customer fixture, the mitata means for PapaParse and TurboCSV both rounded to 0.073 ms.

## Run smaller benchmarks

The benchmark runner selects files by name, imports them, and runs `mitata` once:

```sh
bun run bench -- field-access.bench.ts
```

Benchmark files live under `bench/` and use the `*.bench.ts` suffix. They register benchmarks without calling `run()`.
Keep fixture generation and unrelated setup outside measured operations, and validate or consume results.

The field-access benchmark reads one field from 10,000 parsed rows 20 times (200,000 accesses per iteration).
Mean times were 13.73 ms for `fieldBytes`, 19.18 ms for `fieldBuffer`, and 14.41 ms for `fieldString`.

This command compares materialized rows, row views, and columnar batches on the same three columns of the checked-in fixture.

```sh
CSV_BENCH_FILE=corpus/bench/regression-smoke-25000-rows.csv CSV_BENCH_DELIMITER=, CSV_BENCH_COLUMNS=0,2,4 \
  bun run bench -- materialization-serial.bench.ts
```

Each case took one timed scan with 8 MiB chunks. All seven consumed 25,001 rows (including the header),
75,003 fields and 511,068 bytes of field content. Throughput uses the 1,022,473-byte file size.

| Access method                          | Wall time |  Throughput |
| -------------------------------------- | --------: | ----------: |
| `csv.rows()`                           |   3.60 ms | 270.7 MiB/s |
| Native `rowsInto()` with reused arrays |   3.54 ms | 275.2 MiB/s |
| Batch `scanColumns()`                  |   3.67 ms | 265.8 MiB/s |
| Batch column ranges                    |   4.71 ms | 207.2 MiB/s |
| Batch field bytes                      |   8.35 ms | 116.7 MiB/s |
| Row view bytes                         |   5.27 ms | 185.0 MiB/s |
| Row view strings                       |   6.20 ms | 157.3 MiB/s |

For small correctness and performance checks:

```sh
bun run bench:regression-smoke
bun run bench:csv-parser:guard
```

The smoke checks passed on the 25,000-data-row fixture. Medians of three samples:

| Operation                 | Median |
| ------------------------- | -----: |
| Materialize buffer        | 3.4 ms |
| Strict materialize buffer | 3.5 ms |
| Count file                | 2.3 ms |
| Count where equal         | 2.4 ms |
| Stream materialize file   | 5.7 ms |
| Projected filter file     | 2.9 ms |

The count guard returned 100,001 records (including the header) for both parsers. Over five samples,
the native median was 0.71 ms and the `csv-parser` median was 50.98 ms, a ratio of 72.11× against a 3× minimum.

## Select the native library

`bun run bench` and the benchmark and profiling scripts that rebuild `@konstit/csv`
use the host library under `build/<platform>-<arch>/`. They print the selected
path to stderr. Set `CSV_NATIVE_LIBRARY_PATH` to an absolute path to measure a
different build. Direct invocations such as `bun scripts/bench.ts` use the
tracked prebuild by default. See [native development](../CONTRIBUTING.md#develop-the-native-library)
for build and staging instructions.

For custom inputs, see the [example and benchmark environment variables](../CONTRIBUTING.md#example-environment-variables).
Record the dataset, native library, runtime, machine, and repeated-run statistics alongside new measurements.
