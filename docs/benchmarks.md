# Benchmarks

[README](../README.md) · [API guide](./api.md) · [Contributing](../CONTRIBUTING.md)

Run benchmarks from a repository checkout after following the [development setup](../CONTRIBUTING.md).
Full-file runs are CPU-bound; run them serially to avoid competing for CPU time when comparing results.

Results below were measured on December 2, 2026 using `0591b53` as the base revision, on an Apple M4 with 16 GiB of RAM,
macOS 27.2.1 arm64 and Bun 1.4.5. The host build at `build/darwin-arm64/libcsv_native.dylib` matched the tracked
prebuild byte for byte. All `@konstit/csv` timings used that binary.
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

After one warmup, the five measured scans averaged **5.657 ± 0.101 s**, with a range of 5.516–5.787 s.

The producer inflates and CRC-checks the next chunk while the CSV parser scans the current one.
Copying each chunk into a reusable parser buffer keeps the background thread's memory independent of Bun's heap.

## ZIP file APIs and CLI

The table shows mean wall time over three full scans per workload. The ZIP reader overlaps decompression
with row and batch parsing. It uses system zlib on macOS arm64 and zlib-ng on Linux x64 and macOS x64.

| Workload              | Mean wall time ± σ | Output check                                                    |
| --------------------- | -----------------: | --------------------------------------------------------------- |
| CLI `count`           |    5.708 ± 0.030 s | 29,093,533 records                                              |
| Filtered `csv.rows()` |    3.553 ± 0.037 s | 11,516,955 rows, 345,508,650 cells and 1,808,786,228 characters |
| Filtered CLI `lines`  |    2.626 ± 0.016 s | Same SHA-256 digest on all three runs                           |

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
Throughput divides the 6,780,467,695-byte uncompressed size by the displayed mean for both inputs.

| Input             | Chunk size | Mean wall time |     Min–max | Throughput |
| ----------------- | ---------: | -------------: | ----------: | ---------: |
| `example.csv`     |      1 MiB |         6.82 s | 6.57–7.08 s |  948 MiB/s |
| `example.csv.zip` |      1 MiB |         6.86 s | 6.72–6.99 s |  943 MiB/s |
| `example.csv`     |    256 KiB |         6.89 s | 6.81–6.96 s |  939 MiB/s |
| `example.csv.zip` |    256 KiB |         6.87 s | 6.73–7.05 s |  941 MiB/s |

The rounded means differed by 0.04 s at 1 MiB and 0.02 s at 256 KiB. The measured ranges overlapped at both chunk sizes.
The native ZIP reader inflates and CRC-checks the next chunk while the current chunk is parsed and materialized.

## Materialize validated Latin-1 rows

```sh
bun run bench -- latin1-rows-corpus.bench.ts
```

The benchmark scans the complete `example.csv` through `csv.rows()` in default mode, strict mode, and with
`maxRecordBytes` set to 1 MiB or 4 KiB. All four cases use 1 MiB chunks by default, reuse row arrays, and
check the row, field, and character totals. Use `--filter` to select a case or set `CSV_BENCH_FILE` to point
to another copy of the corpus.

Each mode ran once to warm up and then 12 times for measurement.

| Mode                          | Mean wall time |     Min–max |
| ----------------------------- | -------------: | ----------: |
| Default                       |         6.80 s | 6.74–7.02 s |
| Strict                        |         6.82 s | 6.73–7.11 s |
| `maxRecordBytes` set to 1 MiB |         6.94 s | 6.76–7.34 s |
| `maxRecordBytes` set to 4 KiB |         6.91 s | 6.75–7.18 s |

Run a single timed scan in a fresh process when comparing revisions. Use the same corpus and the native library
built from each checkout. For older revisions, copy `bench/latin1-rows-corpus.bench.ts` and
`bench/example/latin1-rows.ts` into the matching paths. The mode argument can be `default`, `strict`,
`cap-1mib`, or `cap-4kib`.

```sh
bun run with:native-build bun bench/latin1-rows-corpus.bench.ts strict
```

The fresh-process strict scan took 6.92 s after a 100,000-row warmup.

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
| `@konstit/csv` with `csv.rows()` |    3.320 ± 0.116 s | 1,947.9 MiB/s |   130.2 ± 2.4 MiB |                    30.72× |
| `iconv-lite` + `csv-parser`      |  101.964 ± 0.336 s |    63.4 MiB/s |  161.7 ± 25.5 MiB |                     1.00× |

Throughput is the original corpus size divided by mean wall time.

These are recorded results from two runs on one machine, not a universal performance guarantee. Hardware, runtime,
encoding, filters, output representation, and input shape affect results. Re-run the comparison in your environment
before using these figures to make a performance decision.

## TurboCSV library comparison

Either command runs the same Mitata suite.

```sh
bun run bench:libs-comparison
bun run bench -- comparison/libs-comparison.bench.ts
```

This ports [TurboCSV's file benchmark](https://github.com/bytebrujo/bun-csv/blob/d1217818230788a8a4f48ebc023a71cd1a57feb4/test/benchmark-comparison.ts).
It reads the 1k row UTF-8 fixture from `corpus/bench/benchmark-1k.csv` and generates and reuses the 10k and 100k row
fixtures in `corpus/turbocsv/`. The runner also picks up
[`customers-100.csv`](https://github.com/bytebrujo/bun-csv/blob/d1217818230788a8a4f48ebc023a71cd1a57feb4/samples/customers-100.csv)
and [Datablist's `customers-100000.csv`](https://www.datablist.com/learn/csv/download-sample-csv-files#customers-dataset)
if placed there. TurboCSV fast mode runs only on unquoted inputs.

Each parser uses an explicit comma delimiter, excludes the header, and consumes the first field of each data row. Each run
checks the row count and sum of IDs. Both `@konstit/csv` cases select the ID with `columns: [0]`. TurboCSV and
`@konstit/csv` batches read the ID through row views. The `@konstit/csv` rows case uses `reuseArrays: true`.
PapaParse, csv-parse (sync), csv-parser, and fast-csv parse header-keyed objects.

The quoted customer fixtures were 17,159 bytes (100 rows) and 17,317,579 bytes (100k rows).

The table reports Mitata's mean wall time in milliseconds to read each file and consume its IDs.

| Parser                 | 1k rows | 10k rows | 100k rows | 100 customers | 100k customers |
| ---------------------- | ------: | -------: | --------: | ------------: | -------------: |
| `@konstit/csv batches` |   0.240 |     1.83 |     17.60 |         0.070 |          20.66 |
| `@konstit/csv rows`    |   0.205 |     1.45 |     13.80 |         0.067 |          16.83 |
| TurboCSV               |   0.487 |     4.64 |     47.76 |         0.074 |          50.47 |
| TurboCSV fast          |   0.252 |     2.45 |     26.12 |             — |              — |
| PapaParse              |   0.400 |     4.08 |     40.96 |         0.068 |          53.75 |
| csv-parse (sync)       |    2.02 |    20.10 |    208.20 |         0.346 |         309.87 |
| csv-parser             |    1.02 |    10.21 |    106.57 |         0.212 |         161.78 |
| fast-csv               |    2.20 |    22.36 |    238.69 |         0.315 |         311.84 |

`@konstit/csv rows` had the lowest mean wall time on all five fixtures in this run.

## Run smaller benchmarks

The benchmark runner selects files by name, imports them, and runs `mitata` once:

```sh
bun run bench -- field-access.bench.ts
```

Benchmark files live under `bench/` and use the `*.bench.ts` suffix. They register benchmarks without calling `run()`.
Keep fixture generation and unrelated setup outside measured operations, and validate or consume results.

The field-access benchmark reads one field from 10,000 parsed rows 20 times (200,000 accesses per iteration).
Mean times were 13.97 ms for `fieldBytes`, 19.46 ms for `fieldBuffer`, and 14.54 ms for `fieldString`.

This command compares materialized rows, row views, and columnar batches on the same three columns of the checked-in fixture.

```sh
CSV_BENCH_FILE=corpus/bench/regression-smoke-25000-rows.csv CSV_BENCH_DELIMITER=, CSV_BENCH_COLUMNS=0,2,4 \
  bun run bench -- materialization-serial.bench.ts
```

Each case took one timed scan with 8 MiB chunks. All seven consumed 25,001 rows (including the header),
75,003 fields and 511,068 bytes of field content. Throughput uses the 1,022,473-byte file size.

| Access method                          | Wall time |  Throughput |
| -------------------------------------- | --------: | ----------: |
| `csv.rows()`                           |   3.85 ms | 253.1 MiB/s |
| Native `rowsInto()` with reused arrays |   3.24 ms | 300.7 MiB/s |
| Batch `scanColumns()`                  |   4.02 ms | 242.8 MiB/s |
| Batch column ranges                    |   5.14 ms | 189.8 MiB/s |
| Batch field bytes                      |   8.19 ms | 119.1 MiB/s |
| Row view bytes                         |   4.98 ms | 195.7 MiB/s |
| Row view strings                       |   5.85 ms | 166.7 MiB/s |

For small correctness and performance checks:

```sh
bun run bench:regression-smoke
bun run bench:csv-parser:guard
```

The smoke checks passed on the 25,000-data-row fixture. Medians of three samples:

| Operation                 | Median |
| ------------------------- | -----: |
| Materialize buffer        | 4.0 ms |
| Strict materialize buffer | 3.4 ms |
| Count file                | 2.4 ms |
| Count where equals        | 2.5 ms |
| Stream materialize file   | 6.5 ms |
| Projected filter file     | 3.1 ms |

The count guard returned 100,001 records (including the header) for both parsers. Over five samples,
the native median was 0.66 ms and the `csv-parser` median was 51.57 ms, a ratio of 78.37× against a 3× minimum.

## Select the native library

`bun run bench` and the benchmark and profiling scripts that rebuild `@konstit/csv`
use the host library under `build/<platform>-<arch>/`. They print the selected
path to stderr. Set `CSV_NATIVE_LIBRARY_PATH` to an absolute path to measure a
different build. Direct invocations such as `bun scripts/bench.ts` use the
tracked prebuild by default. See [native development](../CONTRIBUTING.md#develop-the-native-library)
for build and staging instructions.

For custom inputs, see the [example and benchmark environment variables](../CONTRIBUTING.md#example-environment-variables).
Record the dataset, native library, runtime, machine, and repeated-run statistics alongside new measurements.
