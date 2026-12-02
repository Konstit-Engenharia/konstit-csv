# @konstit/csv

`@konstit/csv` is a Bun-native CSV parser accelerated with AVX2 and NEON. Its main API, `csv.rows()`, streams CSV files
and byte streams in batches of string arrays or objects keyed by column name.

[Quick start](#quick-start) · [Test corpus](#test-corpus) · [Choose an API](#choose-an-api) · [CLI](#cli) · [Documentation](#documentation)

- **Named columns and typed object rows.** Read headers from the input or supply your own. Select, filter, and transform
  columns by name, and set `mapped: true` to emit objects.
- **Native filters and field transforms.** Filter source records before creating JavaScript rows, then trim, change
  case, replace text, map values, or format dates in the accepted rows.
- **Compressed and legacy inputs.** Stream gzip, Brotli, Zstandard, deflate, and ZIP, including nested ZIP members selected
  by path or glob. Detect compression, encoding, and delimiters automatically. UTF-8 and Latin-1
  use native fast paths. Windows-1252, UTF-16, Shift_JIS, and CP949 are also supported.
- **Validation and format diagnostics.** Skip empty records with `skipEmptyLines`, cap logical record size with
  `maxRecordBytes`, and validate quotes, field counts, and headers with strict mode. The CLI's `probe` command explains
  format detection and can display a nested ZIP archive tree.

## Test corpus

The compatibility suite covers valid and malformed CSV, including multiline fields, alternate delimiters, missing final
newlines, and uneven record widths. It uses [RFC 4180 fixtures](https://github.com/Konstit-Engenharia/csv-parser/tree/main/corpus/rfc4180),
selected [Pollock fixtures](https://github.com/Konstit-Engenharia/csv-parser/tree/main/corpus/pollock),
[csv-spectrum](https://github.com/maxogden/csv-spectrum), selected [W3C CSVW cases](https://w3c.github.io/csvw/tests/),
and fixtures derived from [csvkit](https://github.com/wireservice/csvkit).

## Installation

Requires **Bun `^1.4.5`**. Published packages include native libraries for these targets:

| Operating system | Architecture | CPU requirement |
| ---------------- | ------------ | --------------- |
| macOS 13+        | ARM64        | NEON            |
| macOS 13+        | x64          | AVX2            |
| Linux            | x64          | AVX2            |

```sh
bun add @konstit/csv
```

No native build is needed on supported targets. For building from source, see
[Contributing](https://github.com/Konstit-Engenharia/csv-parser/blob/main/CONTRIBUTING.md).

## Quick start

### Stream a file

Create `data.csv` with these rows.

```csv
id,name,state
1,Ada,SP
2,Grace,RJ
```

Save the code below as `rows.ts`. Run it with `bun rows.ts`.

```ts
import { csv } from '@konstit/csv';

for await (const batch of csv.rows('data.csv')) {
  for (const row of batch) {
    console.log(row);
  }
}
```

Each iteration yields a **batch of rows** in file order. The first row is the header, and every field is returned as a
string. Process batches as they arrive to avoid collecting the complete file in memory.

`csv.rows()`, `csv.batches()`, and `csv.count()` also accept a byte stream, such as a non-null `Response.body` or an async generator of `Uint8Array` chunks. Set `maxRecordBytes` to bound the size of an individual logical record.

Pass `{ skipRows: 1, limit: 10 }` to skip the header and emit up to ten rows. With a filter, `skipRows` counts
input records and `limit` counts matches across all batches.

## Common operations

These examples read the `data.csv` shown above.

### Filter records and select columns

Set `headers: true` to read and consume the input header. Use `mapped: true` to get objects keyed by the selected names.

```ts
import { csv } from '@konstit/csv';

for await (
  const batch of csv.rows('data.csv', {
    headers: true,
    columns: ['name', 'id'],
    where: (column) => column('state').equals('SP'),
    mapped: true,
  })
) {
  console.log(batch); // [{ name: 'Ada', id: '1' }]
}
```

You can also supply column names in input order, use them in transforms, or build named filters for `csv.count()`.
[Named columns and object rows](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#named-columns-and-object-rows)

Column indexes are zero-based **source column indexes**: `id` is `0`, `name` is `1`, and `state` is `2`.
Filters use source indexes even when output columns are reordered.

```ts
import { csv } from '@konstit/csv';

for await (
  const batch of csv.rows('data.csv', {
    columns: [1, 0],
    where: csv.column(2).equals('SP'),
  })
) {
  console.log(batch); // [['Ada', '1']]
}
```

The filter also applies to the header, which does not match `'SP'` here. Combine conditions with `csv.all()`,
`csv.any()`, and `csv.not()`. Filters support equality, membership, prefixes, and RE2 regular expressions.

See [Filters](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#filters) for matching rules
and supported regex syntax.

### Transform accepted rows

To print each person's name and state from `data.csv`, expand the state abbreviation in column 2. If you also supply `where`, it checks the original fields before the transforms run.

```ts
import { csv } from '@konstit/csv';

const stateName = csv.column(2).map({ SP: 'São Paulo', RJ: 'Rio de Janeiro' });
for await (
  const batch of csv.rows('data.csv', {
    skipRows: 1,
    columns: [1, 2],
    transform: [stateName],
  })
) {
  for (const [name, state,] of batch) {
    console.log(`${name}, ${state}`);
  }
}
// Ada, São Paulo
// Grace, Rio de Janeiro
```

Run `bun run examples/api-rows-transforms.ts` from a checkout to clean customer names, cities, and amounts by column name and format order IDs using regex captures. [Order transforms](https://github.com/Konstit-Engenharia/csv-parser/blob/main/examples/api-rows-transforms.ts)

See [field transforms](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#field-transforms) for Unicode rules, replacement, value mapping, and date formatting.

### Read compressed files

Create a gzip copy of the sample file:

```sh
gzip -c data.csv > data.csv.gz
```

```ts
import { csv } from '@konstit/csv';

for await (
  const batch of csv.rows('data.csv.gz', {
    delimiter: 'auto',
  })
) {
  for (const row of batch) {
    console.log(row);
  }
}
```

File APIs and the CLI detect compression by default and read plain CSV, TSV, and text files directly.
For a plain file with an unrecognized name, use `compression: 'none'` or `--compression none`.
Regular gzip files use native read-ahead and can decompress large members in parallel with automatic or explicit gzip selection.
Gzip from pipes and other non-regular inputs uses Bun's `DecompressionStream`.

ZIP archives automatically select the only data file, ignoring directories and OS metadata.
For archives with multiple data files, select an entry with `compression: { format: 'zip', entry: 'data.csv' }`.
Use a selector such as `imports.zip!/data.csv` to read through a nested ZIP. See
[Compression](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#compression-and-delimiter-detection)
for supported formats, detection rules, and limits.

For TSV exports with quoting disabled, use `quote: false` and `recordDelimiter: '\n'`.
Use `csv.batches()` with `output: 'raw-records'` to filter these files and access each record's original
decompressed bytes, including its line ending. See
[Raw record batches](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#raw-record-batches).

### Validate input

```ts
import { csv } from '@konstit/csv';

for await (
  const batch of csv.rows('data.csv', {
    headers: true,
    strict: true,
    expectedHeaders: ['id', 'name', 'state'],
    minDataRows: 1,
  })
) {
  console.log(batch); // [['1', 'Ada', 'SP'], ['2', 'Grace', 'RJ']]
}
```

Strict mode validates quote syntax and physical row widths before applying filters or projections. Header and minimum-row checks use the consumed input records. Syntax and width errors identify the one-based record and field. See [strict validation](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md#strict-validation).

## Choose an API

| Task                         | API                                                         | Result or lifecycle                                 |
| ---------------------------- | ----------------------------------------------------------- | --------------------------------------------------- |
| Stream a file or byte stream | `csv.rows(input, options)`                                  | Async stream of row batches                         |
| Count records                | `await csv.count(input, options)`                           | Record count, optionally filtered                   |
| Parse an in-memory buffer    | `await csv.parse(buffer, options)`                          | All rows as arrays of strings                       |
| Access native batches        | `csv.batches(input, options)`                               | Use `using` to close each batch after its iteration |
| Visit rows or scan columns   | `batch.forEachRow()` / `batch.scanColumns()`                | Read projected fields by position within the batch  |
| Supply your own input chunks | `NativeCsvParser`                                           | Manual parser and batch disposal                    |
| Find record-safe boundaries  | `csv.findCsvSafeSplitOffsets()` / `csv.findCsvSafeShards()` | Advanced byte-range processing                      |

```ts
import { csv } from '@konstit/csv';

const total = await csv.count('data.csv'); // 3, including the header
const rows = await csv.parse(
  Buffer.from('id,name,state\n1,Ada,SP\n2,Grace,RJ\n'),
);
```

The parsing and sharding APIs detect the delimiter by default. Pass a delimiter such as `','` to skip detection.
Buffers default to UTF-8.
File readers detect encoding from the first 64 KiB after decompression and use the same sample for `delimiter: 'auto'`. See the
[API guide](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md) for options and resource lifetimes.

## CLI

Inspect a file, count its records, or emit the first records as newline-delimited JSON:

```sh
bunx @konstit/csv probe data.csv
bunx @konstit/csv probe tables.zip --zip-entry parts.tsv --json

bunx @konstit/csv count data.csv
# 3

bunx @konstit/csv lines data.csv --json --skip-rows 1 --limit 2
# ["1","Ada","SP"]
# ["2","Grace","RJ"]
```

The CLI detects input encoding and delimiter by default. `probe --json` reports the file size in bytes,
how much of the decompressed payload it inspected, the sampled column range, and the detection evidence.
Use `--sample-size` to inspect a larger prefix, or `--compression`, `--delimiter`, and `--encoding` to
inspect a known format. Use `-` as the input path to read stdin with `count` or `lines`.
Without `--json`, `lines` writes normalized UTF-8 CSV.
`count` and `lines` support column filters; `lines` also supports
column selection. Use `bunx @konstit/csv lines --help` or read the
[CLI guide](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/cli.md) for flags and output behavior.
From a checkout, use `bun run csv --help` to try the local CLI.

## Documentation

- [Runnable examples](https://github.com/Konstit-Engenharia/csv-parser/blob/main/CONTRIBUTING.md#run-examples) for the API, all using the bundled orders CSV.
- [API guide](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/api.md): filters, encoding, compression,
  validation, typed options, batches, views, advanced byte boundaries, and manual parsing.
- [CLI guide](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/cli.md): commands, filters, output formats,
  and option constraints.
- [Benchmarks](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/benchmarks.md): datasets, commands,
  recorded measurements, and their limitations.
- [Contributing](https://github.com/Konstit-Engenharia/csv-parser/blob/main/CONTRIBUTING.md): repository setup, examples,
  validation, native development, and releases.

## Performance

The parser uses native C++ with AVX2 on x64 and NEON on ARM64. Filtering and counting can avoid creating JavaScript
rows for records you do not need. The [benchmark guide](https://github.com/Konstit-Engenharia/csv-parser/blob/main/docs/benchmarks.md)
records a full-file comparison, including memory use and reproduction commands. Results depend on the workload,
hardware, and selected API.

## Contributing

See [Contributing](https://github.com/Konstit-Engenharia/csv-parser/blob/main/CONTRIBUTING.md) to run the project locally,
validate changes, or rebuild the native libraries.

## License

MIT © 2026 KONSTIT ENGENHARIA E TECNOLOGIA LTDA. See
[LICENSE](https://github.com/Konstit-Engenharia/csv-parser/blob/main/LICENSE) and
[third-party notices](https://github.com/Konstit-Engenharia/csv-parser/blob/main/THIRD_PARTY_NOTICES.md).
