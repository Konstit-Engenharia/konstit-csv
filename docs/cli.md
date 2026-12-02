# Command-line interface

[← Back to the README](../README.md) · [TypeScript API](./api.md)

The `@konstit/csv` package includes a `csv` command for inspecting files,
counting records, and streaming filtered records. The examples use `bunx @konstit/csv`,
so they run without a global installation. From a repository checkout, use `bun run csv`
in place of `bunx @konstit/csv` to run the local CLI.

The examples in this guide use this small UTF-8 fixture. CSV columns are
zero-based, so `id` is column `0`, `name` is column `1`, and `state` is column
`2`.

```csv
id,name,state
1,Ada,SP
2,Grace,RJ
```

Save it as `data.csv` before trying the examples.

## Commands and help

Run `csv` without arguments to list the subcommands. Use the full subcommand name.
Help uses color in interactive terminals. Redirecting stdout, setting `NO_COLOR`, or using `TERM=dumb` produces plain text.

```sh
bunx @konstit/csv --help
bunx @konstit/csv count --help
bunx @konstit/csv lines --help
bunx @konstit/csv probe --help
bunx @konstit/csv help count
```

| Command              | Description                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `count <path>`       | Print the number of CSV records, including the header row.                                  |
| `lines <path>`       | Stream matching records as normalized UTF-8 CSV or newline-delimited JSON (NDJSON).         |
| `probe <path>`       | Inspect the file format and first record width. Use `--json` for a machine-readable report. |
| `completion <shell>` | Print a completion script for Bash, Zsh, Fish, or PowerShell.                               |

`count`, `lines`, and `probe` each take one input path. Pass `-` to `count` or `lines` to read stdin.
Use `csv help <command>` or `csv <command> --help` for command options. Parsing stops when it reaches
`-h` or `--help`, so `csv count --help --unknown` prints help and exits successfully.
An unknown option before `--help` produces a usage error (exit code 2). The same applies to values
checked during argument parsing. For example, `csv lines data.csv --limit=-1 --help` exits with code 2.

Scalar options and flags may be supplied once per invocation. For example, `--limit 2 --limit 1`
exits with code 2. In scripts that append overrides, pass only the intended value.
`--expected-header` and the friendly `--where-*` options accept multiple occurrences.

## Shell completion

With the `csv` executable on your path, load the script for your shell to complete commands,
options, file paths, and values such as encodings and compression formats.

| Shell      | Load into the current session                                  |
| ---------- | -------------------------------------------------------------- |
| Bash       | `source <(csv completion bash)`                                |
| Zsh        | `source <(csv completion zsh)` after `compinit`                |
| Fish       | `csv completion fish \| source`                                |
| PowerShell | `csv completion powershell \| Out-String \| Invoke-Expression` |

## Inspect a file

```sh
bunx @konstit/csv probe data.csv
# File size: 34 B
# Encoding: utf8
# Delimiter: ","
# Line endings: LF
# Compression: none
# First record columns: 3
# Sample: 34 B of decompressed data (complete)
# Sampled records: 3
# Sampled columns: 3
# Encoding detail: ASCII-only sample fits UTF-8, Latin-1, and Windows-1252. Using UTF-8.
# Delimiter detail: Stable separator counts and quoting evidence support the .csv filename hint
```

File size is the size of the regular file on disk. By default, the probe samples up to 64 KiB after decompression
and reports whether the sample covers the whole payload. Use `--sample-size 1MiB` for a wider sample.
`--sample-size` accepts a base-10 byte count or a decimal size with a unit, from 1 byte through 1 MiB.
Compression detection uses a separate prefix of up to 64 bytes from the file on disk.

The probe recognizes the same stream compression signatures and filename hints as `--compression auto`,
plus plain files and ZIP archives. It reads the only file in a ZIP automatically after
ignoring directories and OS metadata. When a ZIP has multiple entries or contains directories, the probe shows
its file tree. Use a file's full path within the archive to select it.

```text
$ csv probe tables.zip
csv: native ZIP reader failed: ZIP entry '*' requires exactly one file in the archive
ZIP archive entries:
  reports/
    june.csv
    may.csv
Select an archive file with --zip-entry <path>.

$ csv probe tables.zip --zip-entry reports/june.csv
```

A successful explicit `--zip-entry` reports the selected file. Use `probe` without `--zip-entry` to see the
archive tree. When entry selection fails, the command exits with code 1, prints the available tree to
stdout, and writes the error message to stderr.
With `--json`, archive listings include `zipEntries`, an array of member paths in central-directory order,
decoded as UTF-8. Directory paths end in `/`. Selection errors also include an `error` field.

The tree expands nested `.zip` files under their member names, up to 32 levels inside the outer archive.
The probe verifies stored inner archives and opens them directly from the containing file. It uses temporary storage for
deflated inner archives and reports any unreadable nested archive
under its name. JSON reports add `zipArchives` with each nested archive's `path`, `zipEntries`, and any
further `zipArchives`. An unreadable member or one beyond the nesting limit has an `error` field.
Use `/` in `--zip-entry` to cross into a nested ZIP and `!/` to mark a boundary explicitly.
At each level, the probe checks for an exact member name first. Then it looks for a ZIP member followed
by `!/` or `/`, preferring an explicit boundary and then the longest matching member name. Reports
use `!/` to show the actual archive boundaries in `zipEntry`.

```sh
csv probe tables.zip --zip-entry 'imports.zip/Delimitado/LOG_BAIRRO.TXT'
csv probe tables.zip --zip-entry 'imports.zip!/reports.zip/june.csv'
```

Pass a quoted [Bun glob](https://bun.com/docs/runtime/glob) to match file paths or nested ZIP names.
Use `!/` after a ZIP name pattern to mark its boundary, or `/` when the pattern ends in `.zip`.
Exact member names take priority. A bare `*` uses automatic single-file selection. A glob must
match one file across the selected archives for the probe to succeed. When several files match,
the command exits with code 1 and lists their full paths. With `--json`, the error report includes a
`candidates` array.

```sh
csv probe tables.zip --zip-entry '**/june.csv'
csv probe tables.zip --zip-entry 'imports.zip!/**/LOG_BAIRRO.TXT'
csv probe tables.zip --zip-entry 'imports-*.zip/Delimitado/LOG_BAIRRO.TXT'
```

The report displays the selected member name as UTF-8. Its extension supplies the same delimiter hint whether the
member was selected automatically or by name. For example, `parts.tsv` favors a tab when tabs and commas
both occur consistently.

Record endings can be LF, CRLF, CR, mixed, or absent. Newlines and separators inside quotes belong to their field.
A complete first record with no candidate separators has one column. An empty file has zero.
The sampled record count and column range cover complete logical records within the sample. They include
blank records, which have one column, and the final record when it ends at EOF outside a quoted field.
When unresolved separators make the record structure uncertain, the sampled statistics are unknown.

An inconclusive sample reports `undetermined` for the delimiter and includes the reason. The probe
distinguishes an empty payload, a sample with no complete non-empty record, records with no supported
separator, inconsistent separator counts, and tied candidates. Ties list the candidate characters.
Delimiter detection uses up to the first 128 complete non-empty records in the sample.

Pass `--delimiter`, `--encoding`, or `--compression` to override detection. Each accepts the same values
as `count` and `lines` and defaults to `auto`. The report marks each override as `(explicit)`. With
`--compression zip`, the probe selects the only eligible archive member by default. For a ZIP with
multiple data files, pass `--zip-entry` to choose one.

```sh
bunx @konstit/csv probe parts.txt --encoding utf-16le --delimiter ';'
bunx @konstit/csv probe mislabeled.zst --compression gzip
bunx @konstit/csv probe wide.csv --sample-size 1MiB
```

The report includes encoding and delimiter evidence, including byte-order marks, ASCII-only samples,
filename hints, and ambiguous separators. JSON reports include this evidence in an `explanation` object
with `encoding` and `delimiter` messages. Use `--no-explain` to hide detection evidence. Undetermined
delimiters still include the reason.

`--json` prints one JSON object followed by a newline. For example, probing a file containing
`id;qty\n1;4\n` produces the following fields (shown indented).

```sh
bunx @konstit/csv probe parts.txt --delimiter ';' --json
```

```json
{
  "fileSizeBytes": 11,
  "sampleBytes": 11,
  "sampleReachedEof": true,
  "compression": "none",
  "compressionSource": "inferred",
  "zipEntry": null,
  "encoding": "utf8",
  "encodingSource": "inferred",
  "delimiter": ";",
  "delimiterSource": "explicit",
  "delimiterReason": null,
  "lineEnding": "LF",
  "firstRecordColumns": 2,
  "sampledRecords": 2,
  "minRecordColumns": 2,
  "maxRecordColumns": 2,
  "explanation": {
    "encoding": "ASCII-only sample fits UTF-8, Latin-1, and Windows-1252. Using UTF-8.",
    "delimiter": "Set by --delimiter"
  }
}
```

`fileSizeBytes` counts bytes on disk, including the entire archive for ZIP input. `sampleBytes` counts
decompressed payload bytes up to the configured sample size before text decoding, including any byte-order mark.
`sampleReachedEof` is true when that sample covers the entire payload or selected ZIP member.
When detection is inconclusive, `delimiter` and `delimiterSource` are null and `delimiterReason`
contains the explanation. `sampledRecords` is null if the sampled record structure is uncertain.
`minRecordColumns` and `maxRecordColumns` are null if the widths are uncertain or the sample has no
complete records. `firstRecordColumns` is null when the width is unknown. `zipEntry` is null
for non-ZIP input. An inconclusive delimiter produces a successful report unless a stable filename hint conflicts with
stronger quoting evidence. That conflict exits with code 1. Invalid options exit
with code 2, and input errors exit with code 1 and a diagnostic on stderr.

## Count records

`count` prints one integer. It counts every record, including a header row when
the file has one:

```sh
bunx @konstit/csv count data.csv
# 3
```

Use `--delimiter` to override detection, and `--chunk-size` to
choose the number of input bytes read per chunk. The chunk size must be from 1
through 67,108,864 bytes and defaults to 1 MiB.

```sh
bunx @konstit/csv count data.csv --delimiter ',' --chunk-size 256KiB
```

`count` also accepts the parser, compression, schema, projection, and filter
options described below. `--columns` validates the requested zero-based
indexes but does not change the count.

Use `--limit N` to stop after counting N records that match the filters.

```sh
bunx @konstit/csv count data.csv --where-eq 2=SP --limit 10
```

## Stream records

`lines` writes records as normalized UTF-8 CSV by default:

```sh
bunx @konstit/csv lines data.csv
```

The output uses comma delimiters, LF record endings, and standard quote
escaping. A record containing one empty field is quoted to preserve it when read with `--skip-empty-lines`.
The output is a new serialization of the parsed records, so it can differ
from the source delimiter, quoting, and line endings. Diagnostics are written
to stderr.

Use `--output-delimiter` to choose another safe ASCII delimiter:

```sh
bunx @konstit/csv lines data.csv --output-delimiter ';'
```

If `lines` fails after emitting records, stdout can contain a partial result, including with `--strict`.
To replace a file only after the entire command succeeds, write to a temporary file in the same directory and then rename it.

```sh
(
  tmp=$(mktemp ./selected.csv.XXXXXXXX) || exit
  trap 'rm -f "$tmp"' EXIT
  bunx @konstit/csv lines data.csv --strict --delimiter ',' --output-delimiter ';' > "$tmp" &&
    mv "$tmp" ./selected.csv
)
```

`--output-delimiter auto` is not supported. Output formatting does not change
the indexes used by filters; filters always refer to the original input
columns.

### NDJSON output

Pass `--json` to stream one JSON array of strings per record as NDJSON.

```sh
bunx @konstit/csv lines data.csv --json
```

```text
["id","name","state"]
["1","Ada","SP"]
["2","Grace","RJ"]
```

Embedded newlines and quotes are escaped according to JSON. `--json` writes
only NDJSON records to stdout and cannot be combined with
`--output-delimiter`.

Add `--mapped` to stream one JSON object per record. This requires `--json`
and names supplied by `--headers` or `--headers-json`.

```sh
bunx @konstit/csv lines people.csv --headers --json --mapped \
  --column-name id --column-name name --where '{"column":"state","equals":"SP"}'
```

```text
{"id":"1","name":"Ada"}
```

### Named columns

Use `--headers` to read and omit the first logical record. With `--skip-empty-lines`, the first nonempty record supplies the names.
Use `--headers-json '["id","name","state"]'` to assign names in input order and keep the first input record eligible for output.
Choose one header source. Header names are unique and case-sensitive.

Repeat `--column-name` to select and order fields by name. Use `--columns` for projection by index when no header source is selected.
With a header source, `--where` and `--transform-json` accept string column selectors for names and numeric selectors for physical indexes.
For example, `{"column":"0","equals":"Ada"}` selects a header named `0`.

### Input dialect

`--no-quote` treats double quotes as literal input data. `--record-delimiter lf` ends input records at LF and retains CR as data.
Both options conflict with `--strict`. CSV output still uses standard CSV escaping.

### Transform fields

Use `--transform <columns>=<steps>` with `lines` to apply `trim`, `upper`,
`lower`, or `unaccent`. Separate column indexes and steps with commas. Steps
run from left to right. Use `--skip-rows 1` to omit the input header.

```sh
bunx @konstit/csv lines data.csv --skip-rows 1 \
  --transform '1,3=trim,unaccent,upper' \
  --transform '2=trim,lower'
```

Use `--transform-json <JSON>` to supply an array of chains. Each chain has a
non-empty `columns` array and a non-empty `steps` array. Each step is an
object with an `op` and any arguments in the table below.
Columns may be header names when `--headers` or `--headers-json` supplies names.

```sh
bunx @konstit/csv lines data.csv --skip-rows 1 \
  --transform-json '[
    {"columns":[2],"steps":[
      {"op":"trim"},
      {"op":"upper"},
      {"op":"map","values":{"SP":"São Paulo","RJ":"Rio de Janeiro"},"defaultValue":"Unknown"}
    ]},
    {"columns":[3],"steps":[{"op":"date","format":"DD/MM/YYYY"}]}
  ]'
```

| `op`                                 | Arguments                                                                                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trim`, `upper`, `lower`, `unaccent` | None                                                                                                                                                     |
| `replace`                            | `search` is a non-empty literal string or a regex object with a string `source` and optional string `flags`. `replacement` is a string.                  |
| `map`                                | `values` is an object whose values are strings. The optional `defaultValue` string replaces unmatched fields. Omit it to output the current field value. |
| `date`                               | `format` is `YYYY-MM-DD`, `DD-MM-YYYY`, or `DD/MM/YYYY`. The optional `defaultValue` string replaces invalid dates and defaults to `""`.                 |

Regex replacement accepts flags `g`, `i`, `m`, `s`, and `u` and replaces every
match. The replacement string can refer to captures, for example
`{"op":"replace","search":{"source":"([A-Z]+)-(\\d+)"},"replacement":"$2/$1"}`.
See [field transforms](./api.md#field-transforms) for the replacement syntax
and date input formats.

Repeat `--transform` as needed and pass `--transform-json` at most once.
Both can appear in the same command. Each zero-based input column can appear
in only one chain. Filters and strict validation see the original records.
Transforms affect emitted fields in both CSV and NDJSON, and `--columns`
determines their output order. Invalid transform arguments produce a
diagnostic on stderr and exit with code 2 before opening the input file.

## Input options

`count` and `lines` accept these file options:

| Option                             | Behavior                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| `--delimiter <value>`              | One single-byte input separator, or `auto` (the default) to infer it.                           |
| `--encoding <value>`               | A `Bun.Encoding` label, `cp949`, or `auto` (the default) to infer the input encoding.           |
| `--chunk-size <bytes>`             | Input chunk size from 1 byte through 64 MiB. Defaults to 1 MiB.                                 |
| `--skip-rows <N>`                  | Skip the first N input records, including any header, before filtering. Defaults to 0.          |
| `--skip-empty-lines`               | Ignore records with no bytes before their terminator, including during strict validation.       |
| `--limit <N>`                      | Stop after N matching records. Accepts a non-negative safe integer.                             |
| `--compression <format>`           | `auto` (default), `none`, `gzip`, `deflate`, `deflate-raw`, `brotli`, `zstd`, or `zip`.         |
| `--zip-entry <path>`               | Exact path, nested path, or unique glob. Implies ZIP input. `*` selects the only eligible file. |
| `--max-compression-ratio <ratio>`  | Maximum ZIP expansion ratio, from 1 through 4,294,967,295. Defaults to 1,000.                   |
| `--max-decompressed-bytes <bytes>` | Maximum decompressed ZIP output size as a positive safe integer. Defaults to 64 GiB.            |

`--skip-rows`, `--fixed-columns`, `--min-data-rows`, `--limit`, and `--max-compression-ratio` take base-10 integers.
For example, write `--limit 100` for one hundred records and `--min-data-rows 0` for a zero minimum.

Byte-size options accept a base-10 byte count or a decimal size immediately followed by a unit.
For example, `256KiB` equals `262144` bytes and `1.5MB` equals `1500000` bytes.
Units are case-sensitive: `B`, `KB`, `MB`, `GB`, `TB`, `KiB`, `MiB`, `GiB`, and `TiB`.
The result must be a whole number of bytes within the option's range.

`csv count --help` and `csv lines --help` list the encoding and compression choices.
Encoding aliases accepted by Bun also work, including `utf-8`, `cp1252`, and `sjis`.

`--delimiter auto` considers comma, tab, semicolon, pipe, colon, caret, tilde, and the at sign (`@`)
from a bounded prefix while ignoring separators inside quoted fields. An empty input or a complete payload with no separators
uses comma. If the sample ends before the payload does, a separator-free sample requires an explicit delimiter.
A single colon, caret, tilde, or at sign per record requires stronger quoting evidence for that separator.
For example, pass `--delimiter ','` to read an email list as one column. Specify the delimiter when detection is inconclusive.

With automatic compression, `csv count data.csv.gz` decompresses gzip, `csv count data.csv` reads plain text,
and `csv count data.csv.zip` reads the archive's only data file after ignoring directories and OS metadata.
Regular gzip files use native read-ahead with automatic detection or `--compression gzip`. The native reader can
decompress large gzip members in parallel. Gzip from pipes and other non-regular inputs uses Bun's `DecompressionStream`.
Plain CSV, TSV, and text MIME types are recognized, as are `.psv`, `.ssv`, and `.tab`. Use `--compression none`
to read a known plain file with an unrecognized name. With `-`, automatic compression reads plain stdin or identifies compression by signature.

```sh
cat data.csv | bunx @konstit/csv count -
gzip -c data.csv | bunx @konstit/csv lines - --json
```

`count` and `lines` accept the same [nested ZIP selectors and globs as `probe`](#inspect-a-file).
For example, count the member reported as `imports.zip!/data/export.csv` with
`csv count tables.zip --zip-entry 'imports.zip!/data/export.csv'`.
If automatic selection fails, run `csv probe tables.zip` to list the entries. Use `--compression zip` to force ZIP input
and select the only eligible member, or add `--zip-entry` to choose a particular member.
The decompression limits require `--zip-entry` and apply to each opened entry, including nested archives.

Automatic ZIP selection skips files inside `__MACOSX/` or `.AppleDouble/` directories at any depth,
filenames starting with `._`, and `.DS_Store`, `Thumbs.db`, `ehthumbs.db`, `ehthumbs_vista.db`, and
`desktop.ini` (case-insensitive). Explicit entry names can select these files. Automatic selection requires
exactly one data file after these exclusions.
ZIP input requires a regular file because the native reader seeks through the archive's central directory.
ZIP supports stored and DEFLATE entries. Encrypted entries and other compression methods fail.
The advanced byte-boundary helpers in the TypeScript API require uncompressed input.

For the repository's large Latin-1 corpus, follow the [dataset setup](./benchmarks.md#prepare-the-datasets),
then pass both the delimiter and encoding explicitly:

```sh
bunx @konstit/csv lines corpus/large/example.csv \
  --delimiter ';' --encoding latin1 --limit 10
bunx @konstit/csv count corpus/large/example.csv \
  --delimiter ';' --encoding latin1
```

Use `--encoding auto` with any input delimiter. For example, these commands detect the encoding of a
semicolon-separated file and infer both settings for an unknown export:

```sh
bunx @konstit/csv lines export.csv --encoding auto --delimiter ';'
bunx @konstit/csv count export.csv --encoding auto --delimiter auto
```

Both settings share a sample of up to 64 KiB after decompression. Automatic encoding covers UTF-8, Latin-1,
Windows-1252 and UTF-16 with a byte-order mark. The [API guide](./api.md) describes the legacy encoding heuristic.

For an export with a known encoding, pass its label explicitly. The decoder stays active
across input chunks, so a multibyte character split at a chunk boundary is decoded as one character:

```sh
bunx @konstit/csv lines windows-export.csv --encoding windows-1252
bunx @konstit/csv lines excel-export.csv --encoding utf-16le
bunx @konstit/csv lines japanese-export.csv --encoding shift_jis
bunx @konstit/csv lines korean-export.csv --encoding cp949
```

`cp949` is a case-insensitive alias for `windows-949`.
`latin1`, `iso88591`, and `iso-8859-1` retain the parser's Latin-1 byte mapping. Use `windows-1252` when the source
uses the Windows mapping for bytes such as `0x80`.

UTF-8 and transcoded inputs use a single ASCII delimiter. With native Latin-1 encoding, `count`, `lines`, and `probe`
also accept single-byte delimiters through U+00FF. With a fallback encoding, decoding happens before parsing.
When given `--delimiter auto` and an explicit encoding, `count` and `lines` probe up to 64 KiB of the transcoded
UTF-8 bytes. Bun's decoder replaces malformed byte sequences and removes an initial UTF-16 byte-order mark
using its default streaming behavior.

## Projection

Pass all zero-based input indexes in one comma-separated `--columns` value, in the desired output order.

```sh
bunx @konstit/csv lines data.csv --columns 2,1,0
```

The header and rows are projected in the same order.

## Friendly filters

Friendly filter options use `column=value`, where `column` is a zero-based
input column index and the value is a string. Quote values that contain spaces
or shell metacharacters.

```sh
# state equals SP
bunx @konstit/csv lines data.csv --where-eq 2=SP

# state is SP or RJ; repeated values on one column form one IN filter
bunx @konstit/csv lines data.csv --where-in 2=SP --where-in 2=RJ

# name starts with A
bunx @konstit/csv lines data.csv --where-prefix 1=A

# name matches an RE2-compatible regular expression
bunx @konstit/csv lines data.csv --where-regex '1=/^A/i'
```

The available friendly options are:

| Option                                  | Meaning                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `--where-eq <column=value>`             | Match one exact value.                                                                             |
| `--where-neq <column=value>`            | Exclude one exact value.                                                                           |
| `--where-in <column=value>`             | Add a value to an `IN` filter. Repeat for multiple values on the same column.                      |
| `--where-noin <column=value>`           | Add a value to a `NOT IN` filter. Repeat for multiple values on the same column.                   |
| `--where-prefix <column=value>`         | Match values beginning with the supplied prefix.                                                   |
| `--where-regex <column=/pattern/flags>` | Match an RE2-compatible JavaScript regular expression. Supported flags are `i`, `m`, `s`, and `u`. |

Different friendly clauses are combined with AND. For example, this selects
Ada because both clauses must match:

```sh
bunx @konstit/csv lines data.csv \
  --where-prefix 1=A --where-eq 2=SP
```

Friendly filter values are strings. `lines --where` also accepts hexadecimal byte operands.

## Advanced JSON filters

Use `--where <json>` when the filter needs nested boolean groups. The JSON
shape is specific to the CLI and is separate from the TypeScript filter API.
Groups use `all`, `any`, and `not`. Predicates contain a zero-based `column` index or, in `lines` with a header source,
a column name. Each predicate specifies one of `equals`, `in`, `notEquals`, `notIn`, `startsWith`, or `regex`.

```sh
bunx @konstit/csv lines data.csv \
  --where '{"all":[{"any":[{"column":2,"equals":"SP"},{"column":2,"equals":"RJ"}]},{"not":{"column":1,"startsWith":"G"}}]}'
```

The equivalent JSON filter can use `in` for the two state values:

```json
{
  "all": [
    { "column": 2, "in": ["SP", "RJ"] },
    { "not": { "column": 1, "startsWith": "G" } }
  ]
}
```

In `lines`, use an object such as `{"hex":"5350"}` as a byte operand in place of a string.
The `hex` string contains complete hexadecimal byte pairs. Latin-1 fields are converted to UTF-8 before comparison.

Regex predicates use an object with `source` and optional `flags` strings:

```json
{
  "column": 1,
  "regex": { "source": "^A", "flags": "i" }
}
```

JSON groups must be non-empty. A filter branch can contain up to 128 Boolean operators, including the outer AND
when combining friendly clauses with `--where`.

## Validation and early stopping

`--fixed-columns N` checks the field count in each input record read, with or without `--strict`.
`--strict` enables RFC-style quote validation and is required for the header and minimum data row checks.

| Option                      | Behavior                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `--fixed-columns <count>`   | Require a positive integer number of fields in every row.                                   |
| `--expected-header <value>` | Require an exact header value; repeat once per header column.                               |
| `--require-header`          | Reject empty input when a header row is required.                                           |
| `--min-data-rows <count>`   | Require at least this many data rows after the header. Accepts a non-negative safe integer. |

A field-count mismatch is a processing error and exits with status 1.
Filters can be combined with validation for both `lines` and `count`.
Skipped and rejected records participate in validation.
Use `--max-record-bytes SIZE` to cap a logical record, including embedded newlines and excluding its terminator.

`count` and `lines` apply `--skip-rows N` before filtering. A quoted field containing
embedded newlines belongs to one input record. Both commands stop after N matching records with
`--limit N`. A zero limit processes no records.

Strict validation starts at the first input record, including skipped rows, and stops when the output limit
is reached. Header checks use the original header. Skipped data rows count toward `--min-data-rows`,
which must be satisfied within the consumed prefix. With a zero limit, schema checks see an empty prefix.
The usual format detection and compression settings apply and can read ahead.

```sh
bunx @konstit/csv lines data.csv --strict --skip-rows 1 --limit 2
```
