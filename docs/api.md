# TypeScript API

[Back to the README](../README.md) · [`csv.rows()`](#stream-a-local-file) · [CLI usage](../README.md#cli)

`csv.rows(input, options?)` is the main API in `@konstit/csv`. It reads a file path or a byte stream and yields batches
of decoded rows. The package requires Bun `^1.4.5`.

## Stream a local file

The file examples use a UTF-8 file named `data.csv` with these rows.

```csv
id,name,state
1,Ada,SP
2,Grace,RJ
```

`csv.rows()` returns an async generator. Each yielded batch is nonempty, and rows arrive in input order.
The inner loop processes individual records.

```ts
import { csv } from '@konstit/csv';

for await (const batch of csv.rows('data.csv')) {
  for (const row of batch) {
    console.log(row);
  }
}
```

Rows are mutable arrays of decoded strings by default, and the input header is returned as the first row. The parser
detects the delimiter by default, and file readers also detect the encoding. Parsing options accept Bun's `TextDecoder` labels
and `cp949`, a case-insensitive alias for `windows-949`.

By default, you can retain batches and individual rows. Set `reuseArrays: true` on a file stream to let the iterator refill
the batch and its row arrays. Treat both as read-only and finish using them before requesting the next batch.
Use `row.slice()` to keep a row or retain individual field strings directly.

Set `maxBatchRows: 1024` to yield at most 1,024 owned rows per batch. The cap is a positive safe integer and works
independently of the input byte `chunkSize`. The UTF-8 path and the Latin-1 owned-array fast path materialize one slice at a time.
Use `maxBatchRows` with `reuseArrays` disabled.

`columns` preserves the requested output order. It takes zero-based physical input indexes by default.

### Named columns and object rows

Set `headers: true` to read the first logical record and use its names in `columns` and in filter and transform builders.
The header is consumed from the same stream, including when the input is compressed or non-seekable.

```ts
for await (
  const batch of csv.rows('data.csv', {
    headers: true,
    columns: ['name', 'id'],
    where: (column) => column('state').equals('SP'),
    transform: (column) => [column('name').trim()],
    mapped: true,
  })
) {
  for (const row of batch) {
    console.log(row.name, row.id);
  }
}

const matches = await csv.count('data.csv', {
  headers: true,
  where: (column) => column('state').equals('SP'),
}); // 1
```

The header is excluded from emitted rows and counts. With `skipEmptyLines: true`, the first nonempty record provides the
names. `skipRows` counts physical input records, including the header and preceding empty records. A zero output limit
validates the header and leaves data records unparsed. An absent header, duplicate names, or a reference to
a missing name fails before any data rows are emitted. A literal projection supplies the result's tuple positions or object
keys even when the names come from the file.

Pass a header array to assign names in physical input order. Both `csv.rows()` and `csv.count()` accept supplied names.
For files with a header, pass the same names to `expectedHeaders` in strict mode to verify the input order, and use
`skipRows: 1` to omit the header from the result. For headerless input, supply `headers` alone to assign column names.

```ts
const headers = ['id', 'name', 'state'] as const;

for await (
  const batch of csv.rows('data.csv', {
    headers,
    strict: true,
    expectedHeaders: headers,
    skipRows: 1,
    columns: ['name', 'id'],
    where: (column) => column('state').equals('SP'),
    transform: (column) => [column('name').trim()],
    mapped: true,
  })
) {
  for (const row of batch) {
    console.log(row.name, row.id);
  }
}
```

The `where` and `transform` callbacks run once, at invocation for supplied names or after the header is read with
`headers: true`. Their column builders address the original physical record. You can also pass a filter or transform chains
already bound to physical indexes. Header names are case-sensitive. Supplied name errors fail before reading input.

Omit `mapped` or pass `mapped: false` to emit arrays in projection order. Without `columns`, array rows contain every
physical field. Set `mapped: true` with `headers` to emit fresh objects. Their keys come from `columns`, or from all supplied
headers when `columns` is omitted. Missing selected fields are empty strings. `reuseArrays: true` is available in array mode.

Inline header lists give TypeScript autocomplete in `columns`, `where`, and `transform`. Use `as const` for a header list
stored in a separate variable. Header lists loaded dynamically are validated at runtime. Without a literal projection,
mapped rows based on a dynamic list expose optional string keys.

### Skip and limit records

`skipRows` skips the first input records, including any header, before applying filters. `limit` caps the total
number of matching records emitted or counted. Quoted fields containing newlines still belong to one record.
Both options accept non-negative safe integers. The defaults are zero skipped rows and unlimited output.
A zero limit or a skip beyond the end yields no records.

Set `skipEmptyLines: true` to ignore records with no bytes before their terminator. Quoted empty values,
whitespace-only records, and empty lines inside quoted fields are preserved. The first nonempty record is the
header in strict mode. Empty records are ignored for width validation, `minDataRows`, and `limit`. `skipRows`
and error locations still use input record positions, including empty records. The default is `false`.

```ts
for await (const batch of csv.rows('data.csv', { skipRows: 1, limit: 1 })) {
  console.log(batch); // [['1', 'Ada', 'SP']]
}
```

These options apply to buffer parsing, file streams, native batches, counts, and manual parsers.
Strict validation starts at the first input record, including skipped rows. The original header is checked
against `expectedHeaders`, and skipped data rows contribute to `minDataRows`. Parsing stops when the output
limit is reached, so schema requirements must be satisfied within the consumed prefix. The iterator validates
that prefix before yielding the batch that reaches the limit. At a zero limit, the prefix consists of the header with
`headers: true` and is otherwise empty. File format detection and decompression can read ahead.

## Stream input and record sizes

Pass a Web `ReadableStream<Uint8Array>` or an `AsyncIterable<Uint8Array>` to `csv.rows()`, `csv.count()`, or `csv.batches()`.
Each operation consumes the stream once. Ending iteration early closes its iterator. Stream input supports compression
signature detection and explicit streaming compression formats. ZIP reads require a seekable file path.

For live sources with a known encoding, set `encoding` explicitly and use a fixed delimiter to skip the 64 KiB format probe.
Automatic compression detection can return a plain row as soon as its bytes rule out compression.
A printable prefix that resembles a zlib header can require up to 64 bytes or the end of the stream to resolve.

```ts
const input = new Blob(['id,name\n1,Ada\n']).stream();

for await (
  const batch of csv.rows(input, { headers: true, encoding: 'utf8' })
) {
  console.log(batch); // [['1', 'Ada']]
}
```

`maxRecordBytes` accepts a positive safe integer. It counts parser-input bytes after decompression and any transcoding, including field separators, quotes, escaped quotes, and embedded newlines. It excludes the terminating LF, CR, or CRLF according to the selected dialect. The limit applies to skipped and rejected records across chunk boundaries. The default is unlimited.

`chunkSize` accepts whole byte counts from 1 through 64 MiB (67,108,864 bytes) and defaults to 1 MiB.

An explicit delimiter must fit in one parser byte. UTF-8 and transcoded input accept ASCII delimiters. Native Latin-1 also accepts single-byte values through U+00FF.

## Filters

Create filters with `csv.column(index)`. The index is a zero-based physical input column. A column builder can create
many immutable predicates, and the resulting filter can be reused by row and count APIs:

```ts
const state = csv.column(2);
const inSoutheast = state.isOneOf(['SP', 'RJ']);
const startsWithA = csv.column(1).startsWith('A');

const where = csv.all(inSoutheast, startsWithA);

for await (const batch of csv.rows('data.csv', { where })) {
  console.log(batch); // [['1', 'Ada', 'SP']]
}

console.log(await csv.count('data.csv', { where }));
```

Available condition methods are `equals`, `doesNotEqual`, `isOneOf`, `isNoneOf`, `startsWith`, and `hasMatch`. Binary
`Buffer` and `Uint8Array` operands, and the arrays passed to membership filters, are copied when the filter is created.
The `where` option accepts only filters created by this API; object-literal predicates are not accepted. A missing
column does not match, including for `doesNotEqual` and `isNoneOf`.

Compose filters with `csv.all()`, `csv.any()`, and `csv.not()`. A branch can contain up to 128 nested Boolean operators.

```ts
const where = csv.all(
  csv.any(
    csv.column(2).equals('SP'),
    csv.column(2).equals('RJ'),
  ),
  csv.not(csv.column(1).startsWith('G')),
);
```

Groups may be nested, and `all`/`any` require at least one child. Boolean evaluation uses three-valued semantics for a
missing column: `not` preserves the unknown result, while `any` can still match when another child is true.

`hasMatch()` validates a JavaScript `RegExp` against the statically linked RE2 engine and searches within each field.
Supported flags are `i`, `m`, `s`, and `u`; `g`, `d`, `y`, and `v` are rejected. RE2 does not support lookaround or
backreferences. Unicode matching is enabled by default; `u` documents the JavaScript pattern intent. `hasMatch()`
converts JavaScript Unicode escapes and escaped `/` characters before validating the expression. Use `^` and `$` for a
full-field match. Patterns are limited to 4096 UTF-8 bytes, and one operation can contain at most 32 regex predicates.

## Field transforms

Use `transform` with `csv.rows()`, `csv.parse()`, `csv.batches()`, or the `NativeCsvParser` constructor.
Build a reusable chain with `csv.transform()` and bind it to one or more zero-based physical input columns with `.on(...columns)`.
Filters, fixed widths and strict headers use the original record.
Accepted rows emit transformed values in the requested column order, including through native batch byte views.

```ts
const state = csv.column(2);
for await (
  const batch of csv.rows('data.csv', {
    where: state.equals('SP'),
    columns: [2, 0, 1],
    transform: [
      state.map({ SP: 'São Paulo' }),
      csv.column(1).upper(),
    ],
  })
) {
  console.log(batch); // [['São Paulo', '1', 'ADA']]
}
```

| Operation                      | Behavior                                                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trim()`                       | Remove leading and trailing Unicode White_Space.                                                                                                                  |
| `upper()`, `lower()`           | Apply full Unicode default casing. For example, `Straße` uppercases to `STRASSE` and `ΟΣ` lowercases to `ος`.                                                     |
| `unaccent()`                   | Canonically decompose, remove every character with the Unicode Diacritic property, then recompose to NFC. `ã`, `a\u0303`, `a´` and `a^` all become `a`.           |
| `replace(search, replacement)` | Replace every non-overlapping match of a nonempty literal string or an RE2-compatible `RegExp`.                                                                   |
| `map(values, defaultValue?)`   | Look up the whole field once in a map or plain object. An unmatched field emits `defaultValue` when supplied (including `''`), or its current value when omitted. |
| `date(format, defaultValue?)`  | Emit a valid date as `YYYY-MM-DD`, `DD-MM-YYYY`, or `DD/MM/YYYY`. Invalid fields emit the fallback string, which defaults to `''`.                                |

With a string search, both arguments are literal. For example, `.replace('.', '$1')` changes `a.b.c` to `a$1b$1c`.
With a regex search, the parser compiles each active pattern and parses its replacement templates once during setup. Columns, batches and stream resets reuse them.
Patterns follow the same syntax, flags and 4096-byte limit as `hasMatch()`, with `g` also accepted. Every match is replaced with or without `g`.
Regex replacements accept JavaScript capture syntax. For example, `.replace(/(?<code>[A-Z]+)-(\d+)/, '$2/$<code>')` changes `AB-12 CD-34` to `12/AB 34/CD`.
Use `$1` through `$99` for numbered captures, `$<name>` for a named capture, `$&` for the whole match, and `$$` for a dollar sign.
With only one group, `$10` inserts group 1 followed by a literal `0`, and `$2` stays literal. An unmatched optional group inserts an empty string.
An unknown name inserts an empty string if the pattern has named groups. Otherwise `$<name>` stays literal.
All other text, including backslashes and JavaScript’s prefix and suffix references, is literal. Invalid RE2 patterns raise a `SyntaxError` during parser setup.

`date()` accepts `YYYYMMDD`, `YYYY-MM-DD`, `DD-MM-YYYY`, and `DD/MM/YYYY` input with ASCII digits and years 0001 through 9999.
It checks Gregorian month lengths and leap years. For example, `.date('DD/MM/YYYY', 'Unknown')` converts
`20261117` to `17/11/2026` and `29/02/2023` to `Unknown`. Chain `.trim()` first to accept surrounding whitespace.

`unaccent()` uses the Unicode 17.0 Diacritic property. Normalization, case conversion and whitespace use Unicode 15.1.
Literal replacement and mapping operands must be well-formed strings and match exactly.
Steps run left to right. A chain can be reused or extended without mutating it. Supply at most one chain per column.
For example, `const clean = csv.transform().trim().upper()` can be used as `transform: [clean.on(0, 2)]`
for one file and `transform: [clean.on(3)]` for another. Calling `.on()` on an already bound chain selects a new set
of target columns. For a single column, `csv.column(2).trim()` is shorthand for `csv.transform().trim().on(2)`.
`map(values, 'Unknown')` emits `'Unknown'` for an unmatched field. Later steps in the chain receive the mapped value or fallback.
The chain captures map entries or a plain object's own enumerable string keys and values when built. Readers capture the list of chains at invocation.
A present empty field can be mapped with the key `''`. A missing projected field emits `''` padding.
An unselected field receives no transform. Manual parser resets retain transforms, and count writes bypass them.

## Compression and delimiter detection

File operations default to `compression: 'auto'`. They stream gzip, deflate, raw deflate, Brotli, and Zstandard input
into the parser and read recognized plain text files directly. ZIP archives automatically select the only data file,
ignoring directories and OS metadata. Select an entry explicitly for archives containing multiple data files.

Regular gzip files use native read-ahead with either `compression: 'auto'` or `compression: 'gzip'`.
On systems with at least four logical CPUs, the native reader can decompress large gzip members in parallel.
It delivers complete output chunks in file order before reporting an error.
Full reads validate every member's trailer. A limited read can finish before receiving a trailer error.
Gzip from pipes and other non-regular inputs uses Bun's `DecompressionStream`.

```ts
for await (const batch of csv.rows('data.csv.gz')) {
  console.log(batch);
}

for await (
  const batch of csv.rows('export.zip', {
    compression: { format: 'zip', entry: 'data/export.csv' },
  })
) {
  console.log(batch);
}
```

An exact ZIP entry path takes precedence over a nested path or glob. Use `/` or `!/` to cross into a nested ZIP,
for example `entry: 'imports.zip!/data/export.csv'`. A glob such as `entry: 'imports-*.zip!/**/export.csv'` must match
one file. Use `!/` to mark an archive boundary explicitly. An explicit ZIP selector uses the resolved member's filename for delimiter
detection. `entry: '*'` selects the only file after ignoring directories and OS metadata.
Ignored metadata includes files inside `__MACOSX/` or `.AppleDouble/` directories at any depth, filenames starting
with `._`, and `.DS_Store`, `Thumbs.db`, `ehthumbs.db`, `ehthumbs_vista.db`, and `desktop.ini` (case-insensitive).
Explicit entry names can select these files. Automatic selection fails when zero or multiple data files remain.
ZIP input requires a regular file because the native reader seeks through the archive's central directory. Nested ZIPs
can be opened up to 32 levels deep. The reader validates the enclosing entry's size and CRC before opening the inner
archive. Stored inner archives open from their verified byte ranges. Deflated inner archives are read directly from
the outer archive using bounded decoder buffers and checkpoints. The selected CSV member is streamed.
Encrypted entries and methods other than stored and DEFLATE are rejected. Output from each opened entry, including a nested archive, is limited
by default to 64 GiB and a declared compression ratio of 1000; use `maxDecompressedBytes` and `maxCompressionRatio`
to apply stricter limits or to permit a larger trusted entry.

`delimiter: 'auto'` is the default for parsing and byte-boundary operations. With an explicit encoding, the detector
probes at most 64 KiB after any decompression and transcoding. It considers comma, tab, semicolon, pipe, colon, caret,
tilde, and the at sign (`@`).
Each candidate uses its own field boundaries to identify quoted fields. Among candidates with stable positive separator counts,
the probe prefers those that recognize more correctly quoted fields. The at sign is a fallback when other candidates have
equal quoting evidence. File extensions such as `.csv`, `.tsv`, `.tab`, and `.psv` can resolve a choice among candidates with equal quoting evidence,
including before a compression suffix such as `.gz`. A stable filename hint that conflicts with stronger quoting evidence is ambiguous.
An empty payload or a complete payload with no separators uses comma. If the sample ends before the payload does, a
separator-free sample requires an explicit delimiter. A single colon, caret, tilde, or at sign per record requires
stronger quoting evidence for that separator. Pass an explicit delimiter for ambiguous or irregular input, or to keep
interpreting input as comma-separated regardless of the sample.

File readers default to `encoding: 'auto'`, which uses up to the first 64 KiB of decompressed input. It works with a fixed
delimiter or `delimiter: 'auto'`. When both are automatic, the reader uses the same sample for both
decisions. It replays buffered bytes into the parser, so the file is read once.

The probe honors initial UTF-8 and UTF-16LE/BE byte-order marks. Parsed file, stream, and buffer APIs remove a leading UTF-8 BOM
when using UTF-8, including when the encoding is explicit. Raw record batches preserve the original bytes.
Without a mark, a UTF-8-compatible sample (including ASCII) selects UTF-8. Otherwise, a byte in `0x80–0x9F`
selects Windows-1252, and other legacy samples select Latin-1. BOM-less NUL bytes and UTF-32 signatures produce errors.
Detection is a best guess for the entire file. For example, if the sample is all ASCII and later rows use Latin-1 accents,
pass `encoding: 'latin1'` explicitly. Supply an explicit label for other encodings such as Shift_JIS or CP949.

Compression detection checks the signature and the `.gz`, `.gzip`, `.zst`, `.zstd`, `.br`, `.zz`, `.zlib`, `.deflate`,
and `.deflate-raw` suffixes. When neither identifies compression, the reader checks `Bun.file(path).type`.
It reads `text/csv`, `text/tab-separated-values`, and `text/plain` directly, ignoring MIME parameters such as the charset.
It also recognizes `.psv`, `.ssv`, and `.tab` when Bun reports a generic binary type.
Pass `compression: 'none'` for known plain input with an unknown MIME type, such as an extensionless file or stdin.
Signature and extension mismatches and corrupt compressed streams still fail. Full reads reject trailing bytes outside the
compressed stream. A `.deflate` file without a zlib wrapper
requires explicit `compression: 'deflate-raw'`.

The byte-boundary helpers require an uncompressed file. They detect the delimiter from the start of the file before
scanning for record boundaries.

Explicit `encoding: 'utf8'` skips encoding detection. UTF-8 and its aliases use the native UTF-8 parser. `latin1`, `iso88591`, and `iso-8859-1` use the
native Latin-1 parser. With these three labels, byte `0x80` decodes to U+0080. Use `windows-1252` for an export
that uses the same byte for `€`. For the repository's large Latin-1 corpus, pass `encoding: 'latin1'`:

```ts
for await (
  const batch of csv.rows('corpus/large/example.csv', {
    delimiter: ';',
    encoding: 'latin1',
    columns: [0, 1, 2],
  })
) {
  console.log(batch);
}
```

Bun decodes other input encodings, including `windows-1252`, `utf-16le`, and `shift_jis`, before CSV parsing.
Files retain one decoder across chunks. Both file and buffer APIs use an ASCII delimiter for transcoded input.
The decoder replaces malformed sequences with U+FFFD and consumes an initial UTF-16 byte-order mark matching the
selected byte order. In-memory parsing uses the same option:

```ts
const rows = await csv.parse(
  Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0x80, 0x0a]),
  {
    encoding: 'windows-1252',
  },
);
// [['name'], ['€']]
```

## Strict validation

Set `strict: true` to validate quote syntax and physical row widths in `csv.rows()`, `csv.parse()`, `csv.batches()`, or `csv.count()`.
The parser validates each complete row before materializing the selected columns.

Use `fixedColumns` to require a specific number of fields in every input row, including rows rejected by a filter.
For example, `fixedColumns: 3` with `columns: [0]` requires three input fields and returns the first field.

```ts
for await (
  const batch of csv.rows('data.csv', { columns: [0, 2], strict: true })
) {
  console.log(batch); // [['id', 'state'], ['1', 'SP'], ['2', 'RJ']]
}
```

Enable strict mode to check schema metadata.

```ts
for await (
  const batch of csv.rows('data.csv', {
    strict: true,
    expectedHeaders: ['id', 'name', 'state'],
    requireHeader: true,
    minDataRows: 2,
  })
) {
  console.log(batch);
}
```

`expectedHeaders` compares the first row exactly. `requireHeader` rejects empty input when a header row is required.
`minDataRows` accepts a non-negative safe integer and counts records after the first row. By default the header is
included in returned rows and in `csv.count()`.

Filters, projections, and transforms operate on records that pass strict validation. Schema checks use the original header and every physical record consumed up to the output limit. Syntax and width errors report one-based logical record and field positions, including for records with embedded newlines.

```ts
await csv.parse(Buffer.from('id,name,state\n1,"Ada,SP'), { strict: true });
// throws a strict CSV quote-syntax error
```

## Typed options and configuration snapshots

The option factories preserve literal inference for indexed and named row options and check indexed and named count options.

```ts
import {
  csv,
  defineCountOptions,
  defineRowsOptions,
} from '@konstit/csv';

const columns = [0, 2] as const;

const rowOptions = defineRowsOptions({
  columns,
  where: csv.column(2).equals('SP'),
});

const countOptions = defineCountOptions({ strict: true });

for await (const batch of csv.rows('data.csv', rowOptions)) {
  console.log(batch); // rows are typed as [string, string][]
}

console.log(await csv.count('data.csv', countOptions));
```

`csv.rows()` and `csv.parse()` infer a fixed-width tuple when the options guarantee a literal `columns` tuple.
If `columns` is optional or can be `undefined`, each row is typed as `string[]`.
Both option factories reject unknown option keys at type-checking time.
For named options, pass `headers` to either helper. Use `CsvNamedRowsOptions<true>` or `CsvNamedCountOptions<true>` to
annotate options that read a header from the input.

Projection and filter indexes are integers from `0` through `2024`. A
projection may contain at most 2024 unique columns. A filter program may contain at most 2024 predicates and 4096 total
predicates and Boolean operators, with up to 128 nested Boolean operators per branch. Invalid values fail before parsing starts.

File and in-memory operations snapshot their options when called, before asynchronous iteration begins. Projection arrays,
expected headers, and nested ZIP settings are copied, so later mutation of the original options does not affect an active
operation. The option types are readonly, but this is a type-level contract rather than a runtime freeze: caller-owned
objects remain mutable. Filters created by `csv.column()`, `csv.all()`, `csv.any()`, and `csv.not()` are immutable and
reusable. Start a new operation to apply changed settings.

## Count records

Use `csv.count(input, options?)` to count records without allocating row arrays. It accepts the same input sources as
`csv.rows()` and supports [filters](#filters), [named headers](#named-columns-and-object-rows), and
[strict validation](#strict-validation). By default, the count includes the header.

```ts
const totalRecords = await csv.count('data.csv'); // 3
```

## Start with an in-memory buffer

Use `csv.parse(buffer, options?)` when you already have the complete input in memory and want all rows at once.
It returns a promise of row arrays. Buffers default to UTF-8 and comma separation.

```ts
const source = Buffer.from('id,name,state\n1,Ada,SP\n2,Grace,RJ\n');
const rows = await csv.parse(source);

console.log(rows);
// [
//   ['id', 'name', 'state'],
//   ['1', 'Ada', 'SP'],
//   ['2', 'Grace', 'RJ'],
// ]
```

Use `columns` to project and reorder fields. For compression or automatic encoding detection, use a file
path or byte stream with `csv.rows()`.

```ts
const names = await csv.parse(source, { columns: [1] as const });
// [['name'], ['Ada'], ['Grace']]
```

## Native batches and reusable views

Use `csv.batches()` for native-backed row access, byte ranges, or low-allocation materialization.
Each batch owns native memory. The `using` declaration closes it when the iteration ends, including on `break` or error:

```ts
for await (using batch of csv.batches('data.csv')) {
  batch.forEachRow((row) => {
    console.log({
      id: row.get(0),
      name: row.get(1),
      state: row.get(2),
      stateBytes: row.bytes(2),
      stateRange: row.range(2),
    });
  });
}
```

`batch.forEachRow()` reuses one row view and requires a synchronous callback. The view is valid only during
the callback. You can keep decoded strings. Copy borrowed bytes before closing the batch.

`NativeCsvBatch` provides `rowCount`, `totalFields`, `dataLength`, `closed`, `rows()`, `rowsInto(target, columns?)`,
`forEachRow()`, `data()`, `dataView()`, `rowOffsets()`, `fieldOffsets()`, `rowFieldCount()`, `fieldRange()`, `fieldBytes()`,
`fieldBuffer()`, `fieldString()`, `scanColumns()`, `forEachColumnRange()`, `forEachColumnBytes()`,
`countWhereEquals()`, `close()`, and `[Symbol.dispose]`.

In `csv.batches()`, `columns` selects the stored fields in the requested order.
Filters always use physical input indexes. Row accessors, including `get()` and `pick()`,
and batch methods such as `scanColumns()` use positions in the resulting batch. `pick(columns)` captures the indexes
before reading fields. `rowsInto(target, columns)` captures them before filling the target.

```ts
for await (
  using batch of csv.batches('data.csv', {
    columns: [2, 0],
    where: csv.column(2).equals('SP'),
  })
) {
  batch.forEachRow((row) => {
    console.log(row.get(0), row.get(1)); // state (source 2), id (source 0)
  });
}
```

`rowOffsets()` and `fieldOffsets()` return `BigUint64Array`. Convert an offset to `number` only after checking it is within
`Number.MAX_SAFE_INTEGER` and the associated backing data. Columnar `scanColumns()` supplies JavaScript-safe numeric
ranges in a `Float64Array`. Each scan copies the requested column indexes before the first callback, so every row
uses the column order supplied for that call.

### Literal TSV

Set `delimiter: '\t'` for TSV and `quote: false` when the producer uses double quotes as ordinary field data.
Set `recordDelimiter: '\n'` to end records at LF and preserve carriage returns, including a CR before LF.
These options can be set independently in the JavaScript parsing and counting APIs. Strict validation and
byte-offset sharding require the default dialect.

### Raw record batches

Use `output: 'raw-records'` with `quote: false` and `recordDelimiter: '\n'` to stream accepted records
from a file as original decompressed bytes. Filters address zero-based physical columns.

```ts
import { csv } from '@konstit/csv';

for await (
  using batch of csv.batches('training.tsv.gz', {
    compression: 'gzip',
    delimiter: '\t',
    quote: false,
    recordDelimiter: '\n',
    output: 'raw-records',
    where: csv.column(1).isOneOf(['br', 'BR', 'Br', 'bR']),
  })
) {
  for (let i = 0; i < batch.rowCount; ++i) {
    if (batch.rowFieldCount(i) === 3) {
      const record = batch.rowBytes(i);
      // Consume the bytes here or call record.slice() to retain a copy.
    }
  }
}
```

`NativeCsvRawRecordBatch.rowBytes(i)` returns a borrowed `Uint8Array` valid until the batch is closed.
The view includes CRLF or LF when present. An unterminated final record is returned as-is.
`rowFieldCount(i)` includes every physical field, including empty fields. Use it before applying
a caller-defined cap on valid rows. The parser's `limit` counts all filter matches.

Raw batches support native UTF-8 and Latin-1 encodings for filter comparisons and default to UTF-8.
The output preserves every source byte, including any BOM and bytes that are invalid UTF-8.
Projection, field transforms, and strict validation are available with parsed field output.

## Record-safe byte boundaries

Advanced applications that process an uncompressed CSV file in their own pipeline can use the boundary helpers to avoid
starting a range in the middle of a quoted record. `csv.findCsvSafeSplitOffsets()` returns record-safe starts plus the
terminal file boundary. `csv.findCsvSafeShards()` returns the same boundaries as non-empty inclusive `{ start, end }` ranges.
These helpers calculate offsets and ranges. For UTF-8 files, an initial BOM is skipped during boundary detection
and remains part of the first byte range. `csv.parse()` and `parseCsvBuffer()` remove it when parsing that range.

```ts
const offsets = csv.findCsvSafeSplitOffsets('data.csv', 4, { delimiter: ',' });
const shards = csv.findCsvSafeShards('data.csv', 4, { delimiter: ',' });

console.log(offsets);
console.log(shards);
```

These helpers scan source-file bytes and require an uncompressed UTF-8 or Latin-1 file. A small file can produce
fewer non-empty shards than requested. Keep the file unchanged while computing and consuming shard offsets. When
reading shards independently, specify the source delimiter because a shard may contain too few records for a reliable probe.

## Manual parser

Use `NativeCsvParser` when your application already owns input chunking:

```ts
import { NativeCsvParser } from '@konstit/csv';

using parser = new NativeCsvParser({ delimiter: ',' });
const rows: string[][] = [];

using first = parser.writeBatch(
  Buffer.from('id,name,state\n1,Ada,SP\n2,Grace'),
  false,
);
rows.push(...first.rows());

using final = parser.writeBatch(Buffer.from(',RJ\n'), true);
rows.push(...final.rows());

console.log(rows);
```

`writeBatch()` may retain an incomplete final row until the next write. Pass `true` as the final argument on the last
write, or call `endBatch()` to flush it. Returned batches own native memory and must be closed or disposed. The
convenience `write()` and `end()` methods materialize rows and close their temporary batches automatically.

With automatic delimiter detection, writes return empty batches or zero counts until the parser receives more than
64 KiB or reaches the end of input. It then replays the buffered bytes. Supply a fixed delimiter to parse each chunk
as it arrives. After `reset()`, an automatic parser probes the new input again.

Pass `columns` and predicates to the constructor. Filters match physical input columns, and rows contain the selected
fields in the requested order. Use `equalsFilter` for a single equality check, `filters` for predicates combined with
AND, or `filterProgram` for a postfix Boolean expression. Supply one filter form per parser.

```ts
using parser = new NativeCsvParser({
  columns: [1],
  equalsFilter: { column: 2, value: 'SP' },
});
parser.write(Buffer.from('1,Ada,SP\n2,Bob,RJ\n'), true); // [['Ada']]
parser.reset();
parser.writeCount(Buffer.from('1,Ada,SP\n2,Bob,RJ\n'), true); // 1
```

To migrate from per-write settings, move the projection and predicates to `new NativeCsvParser(...)`.
Replace `writeProjectedBatch*` and `endProjectedBatch*` with `writeBatch` and `endBatch`. Replace
`writeCountWhere*` and `endCountWhere*` with `writeCount` and `endCount`. Pass only input bytes and the optional
final flag to writes. The parser owns its configuration across writes, flushes, and resets.

`NativeCsvParser` accepts native UTF-8 and Latin-1 labels. It captures `encoding`, `delimiter`, `strict`,
`fixedColumns`, `skipRows`, `skipEmptyLines`, and `limit` at construction. Record selection applies across writes and restarts on `reset()`.
`NativeCsvParser` reads the supplied bytes directly. For BOM-marked UTF-8, remove the leading BOM before the first write.
`writeCount()` validates and counts records directly. Schema options use the physical header and row count across writes. `maxRecordBytes` applies across writes and resets with the stream. Dispose the parser with `close()` or `using`. Its `closed` property reports whether the native handle has been released.

Switch between counting and materializing at a record boundary once any buffered probe bytes have been parsed. A rejected switch consumes no input. Complete the record
with the current write mode or flush it with the matching end method. A strict schema error persists until `reset()`.
