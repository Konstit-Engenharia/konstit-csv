import {
  command,
  completionShells,
  flag,
  type Infer,
  option,
  parsers,
  positional,
  type RunParsedOptions,
} from '@konstit/cli';
import packageInfo from '../package.json';
import {
  formatUsageError,
  parseColumnIndex,
  runCount,
  runLines,
  runProbe,
} from './cli-command.js';
import { MAX_INSPECTION_SAMPLE_SIZE } from './inspect-file.js';
import {
  MAX_COLUMN_INDEX,
  normalizeColumns,
  resolveInputEncoding,
} from './normalize.js';

const encodings = parsers.enum([
  'auto',
  { value: 'utf8', aliases: ['utf-8'] },
  { value: 'latin1', aliases: ['iso88591', 'iso-8859-1'] },
  'utf-16le',
  'utf-16be',
  'windows-874',
  'windows-1250',
  'windows-1251',
  { value: 'windows-1252', aliases: ['cp1252'] },
  'windows-1253',
  'windows-1254',
  'windows-1255',
  'windows-1256',
  'windows-1257',
  'windows-1258',
  'iso-8859-2',
  'iso-8859-3',
  'iso-8859-4',
  'iso-8859-5',
  'iso-8859-6',
  'iso-8859-7',
  'iso-8859-8',
  'iso-8859-8-i',
  'iso-8859-10',
  'iso-8859-13',
  'iso-8859-14',
  'iso-8859-15',
  'iso-8859-16',
  'big5',
  'euc-jp',
  'euc-kr',
  'gb18030',
  'gbk',
  'ibm866',
  'iso-2022-jp',
  'koi8-r',
  'koi8-u',
  'macintosh',
  { value: 'shift_jis', aliases: ['sjis'] },
  'x-mac-cyrillic',
  'x-user-defined',
]);
const encodingParser = {
  ...encodings,
  parse(label: string) {
    try {
      return encodings.parse(label);
    } catch {
      // Bun recognizes additional decoder labels, including case and whitespace variants.
      const encoding = resolveInputEncoding(label);
      return encodings.parse(typeof encoding === 'string' ? encoding : encoding.encoding);
    }
  },
};

const positiveUint32 = parsers.range(1, 0xffff_ffff, { integer: true });
const rowCount = parsers.range(0, Number.MAX_SAFE_INTEGER, { integer: true });
const positiveByteSize = parsers.refine(parsers.byteSize, (bytes) => bytes > 0, 'expected at least 1 byte');
const chunkSize = parsers.refine(positiveByteSize, (bytes) => bytes <= 64 * 1024 * 1024, 'expected at most 64 MiB');
const sampleSize = parsers.refine(positiveByteSize, (bytes) => bytes <= MAX_INSPECTION_SAMPLE_SIZE, 'expected at most 1 MiB');
const inputDelimiter = parsers.regex(/^(?:auto|[\p{ASCII}--["\r\n]])$/v);
const linesDelimiter = parsers.regex(/^(?:auto|[[\p{ASCII}\u0080-\u00ff]--["\r\n]])$/v);
const outputDelimiter = parsers.regex(/^[\p{ASCII}--["\r\n]]$/v);
const columns = parsers.custom('INDEXES', (value) => {
  const indexes = value.length === 0 ? [] : value.split(',').map((column) => parseColumnIndex(column, 'columns'));
  normalizeColumns(indexes);
  return indexes;
});
const path = positional('path', parsers.string, { required: true, valueHint: 'file', describe: 'Input file path' });
const zipEntry = option('zip-entry', parsers.refine(parsers.string, (value) => value.length > 0, 'expected a non-empty ZIP entry name'), {
  valueName: 'PATH',
  describe: 'Select a ZIP entry by exact path or glob, using !/ for nested archives',
});

const delimiter = option('delimiter', inputDelimiter, {
  valueName: 'CHAR|auto',
  describe: 'One safe ASCII character or auto (default: auto)',
});
const encoding = option('encoding', encodingParser, {
  valueName: 'ENCODING',
  describe: 'Input encoding or decoder alias (default: auto)',
});

const compression = option('compression', parsers.enum(['auto', 'none', 'gzip', 'deflate', 'deflate-raw', 'brotli', 'zstd', 'zip']), {
  valueName: 'FORMAT',
  describe: 'Input compression (default: auto)',
});

const filePath = positional('path', parsers.string, { required: true, valueHint: 'file', describe: 'Input file path, or - for stdin' });
const fileArgs = [
  option('skip-rows', rowCount, { valueName: 'N', describe: 'Skip the first N input records before filtering, including any header' }),
  flag('skip-empty-lines', { describe: 'Ignore records with no bytes before their terminator' }),
  zipEntry,
  option('max-compression-ratio', positiveUint32, {
    valueName: 'RATIO',
    describe: 'Maximum ZIP expansion ratio, an integer from 1 through 4294967295',
  }),
  option('max-decompressed-bytes', positiveByteSize, { describe: 'Maximum decompressed ZIP size (default: 64GiB)' }),
  option('max-record-bytes', positiveByteSize, { describe: 'Maximum logical record size, excluding its terminator' }),
  flag('strict', { describe: 'Enable strict RFC 4180 validation' }),
  option('fixed-columns', positiveUint32, { valueName: 'COUNT', describe: 'Require this many fields per input record' }),
  option('columns', columns, {
    describe: 'Zero-based column indexes in output order. The count command validates the indexes only',
  }),
  option('expected-header', parsers.string, { repeatable: true, describe: 'Expected header value. Repeat once per column in strict mode' }),
  flag('require-header', { describe: 'Require a header row in strict mode' }),
  option('min-data-rows', rowCount, {
    valueName: 'COUNT',
    describe: 'Require at least this many data rows in strict mode',
  }),
  option('where', parsers.json(), { valueName: 'JSON', describe: 'Advanced JSON can nest all, any, and not.' }),
  option('where-eq', parsers.keyValue, { repeatable: true, valueName: 'COLUMN=VALUE', describe: 'Match an exact value' }),
  option('where-neq', parsers.keyValue, { repeatable: true, valueName: 'COLUMN=VALUE', describe: 'Exclude an exact value' }),
  option('where-in', parsers.keyValue, { repeatable: true, valueName: 'COLUMN=VALUE', describe: 'Match any listed value for this column' }),
  option('where-noin', parsers.keyValue, {
    repeatable: true,
    valueName: 'COLUMN=VALUE',
    describe: 'Exclude all listed values for this column',
  }),
  option('where-prefix', parsers.keyValue, { repeatable: true, valueName: 'COLUMN=VALUE', describe: 'Match a value prefix' }),
  option('where-regex', parsers.keyValue, {
    repeatable: true,
    valueName: 'COLUMN=/RE/FLAGS',
    describe: 'Match an RE2-compatible regex (flags: i, m, s, u)',
  }),
] as const;

const fileRelations = {
  groups: [
    {
      name: 'zip-limits',
      members: ['max-compression-ratio', 'max-decompressed-bytes'],
      multiple: true,
      requires: ['zip-entry'],
    },
    {
      name: 'schema',
      members: ['expected-header', 'require-header', 'min-data-rows'],
      multiple: true,
      requires: ['strict'],
    },
  ],
} as const;

const fileHelp = `ZIP input automatically selects the only data file, ignoring OS metadata.
Use --zip-entry to select a ZIP member. ZIP limits require --zip-entry.
Use / or !/ to reach a nested entry, or a quoted glob to select a unique match.
Filters use original input column indexes. Friendly filter clauses use AND.
Strict mode validates consumed records, including those rejected by filters.

Other Bun TextDecoder labels are also accepted by --encoding.`;
const count = command('count', {
  ...fileRelations,
  about: 'Count CSV records, including the header row',
  args: [
    filePath,
    delimiter,
    encoding,
    compression,
    option('chunk-size', chunkSize, { describe: 'Read 1 B through 64 MiB per chunk (default: 1MiB). Example: 256KiB' }),
    ...fileArgs,
  ],
  camelCaseArgs: true,
  handler: (args, context): Promise<void> => runCount(args, context),
  afterHelp: fileHelp,
  examples: [
    { command: 'cat data.csv | csv count -' },
    { command: 'csv count data.csv --chunk-size 256KiB' },
    { args: { 'path': 'data.csv', 'where-eq': ['2=SP'] } },
    { args: { 'path': 'data.csv', 'where-regex': ['1=/^ana/i'] } },
  ],
});

const lines = command('lines', {
  groups: [...fileRelations.groups, { name: 'header-source', members: ['headers', 'headers-json'] }],
  requires: [['mapped', 'json']],
  requiresGroup: [['mapped', 'header-source'], ['column-name', 'header-source']],
  conflicts: [
    ['json', 'output-delimiter'],
    ['columns', 'column-name'],
    ['columns', 'headers'],
    ['columns', 'headers-json'],
    ['strict', 'no-quote'],
    ['strict', 'record-delimiter'],
  ],
  about: 'Stream matching records as normalized UTF-8 CSV or NDJSON',
  args: [
    filePath,
    option('delimiter', linesDelimiter, {
      valueName: 'CHAR|auto',
      describe: 'One single-byte input separator or auto (default: auto)',
    }),
    encoding,
    compression,
    option('chunk-size', positiveByteSize, { describe: 'Input read size (default: 1MiB). Example: 256KiB' }),
    ...fileArgs,
    flag('headers', { describe: 'Read column names from the input header and omit that record' }),
    option(
      'headers-json',
      parsers.refine(parsers.json(), (value): value is string[] =>
        Array.isArray(value) && value.every((name) => typeof name === 'string')
        && value.length <= MAX_COLUMN_INDEX + 1 && new Set(value).size === value.length, 'expected an array of unique column names'),
      {
        valueName: 'JSON',
        describe: 'Assign a JSON array of unique column names without consuming a record',
      },
    ),
    option('column-name', parsers.string, {
      repeatable: true,
      unique: true,
      describe: 'Select a header name in output order. Repeat for more columns',
    }),
    flag('json', { describe: 'Emit one JSON array per record (NDJSON), or objects with --mapped' }),
    flag('mapped', { describe: 'Emit NDJSON objects keyed by column name. Requires --json and a header source' }),
    flag('no-quote', { describe: 'Treat double quotes in the input as literal data' }),
    option('record-delimiter', parsers.enum(['lf']), { describe: 'End input records at LF and retain CR as data' }),
    option('output-delimiter', outputDelimiter, {
      valueName: 'CHAR',
      default: ',',
      describe: 'One safe ASCII output delimiter (default: comma). Incompatible with --json',
    }),
    option('limit', rowCount, {
      valueName: 'N',
      describe: 'Emit at most N matching records (0 emits none)',
    }),
    option('transform', parsers.keyValue, {
      repeatable: true,
      valueName: 'COLUMNS=STEPS',
      describe: 'Apply comma-separated trim, upper, lower, or unaccent steps to zero-based input columns',
    }),
    option('transform-json', parsers.json(), {
      valueName: 'JSON',
      describe: 'Apply transform chains by index or header name, including replace, map, and date',
    }),
  ],
  camelCaseArgs: true,
  handler: (args, context): Promise<void> => runLines(args, context),
  afterHelp: `${fileHelp}

With a header source, --where and --transform-json also accept column names.
Strict validation includes skipped records and stops when the output limit is reached.
Header and minimum data row checks apply to the consumed input prefix.`,
  examples: [
    { command: 'cat data.csv | csv lines - --json' },
    { args: { 'path': 'data.csv', 'json': true, 'skip-rows': 1, 'limit': 10 } },
    { args: { 'path': 'data.csv', 'columns': '0,2', 'where-eq': ['3=active'] } },
    { args: { 'path': 'data.csv', 'skip-rows': 1, 'transform': ['1,2=trim,upper'] } },
  ],
});

const probe = command('probe', {
  about: 'Inspect CSV format and sampled record widths',
  args: [
    path,
    delimiter,
    encoding,
    compression,
    zipEntry,
    option('sample-size', sampleSize, { describe: 'Sample 1 B through 1 MiB of decompressed CSV (default: 64KiB)' }),
    flag('explain', { describe: 'Show the evidence used to choose the encoding and delimiter (default)' }),
    flag('no-explain', { describe: 'Hide encoding and delimiter evidence' }),
    flag('json', { describe: 'Emit the inspection as one JSON object' }),
  ],
  camelCaseArgs: true,
  handler: (args, context): Promise<number> => runProbe(args, context),
  conflicts: [['explain', 'no-explain']],
  afterHelp:
    'Omit --zip-entry to see the ZIP tree. Select by exact path or Bun glob. For a nested ZIP, use nested.zip/path or nested.zip!/path.',
});

type CamelCaseOptionName<Name extends string> = Name extends `${infer First}-${infer Rest}`
  ? `${First}${Capitalize<CamelCaseOptionName<Rest>>}`
  : Name;

// Infer describes parsed values. CSV handlers receive camelCase keys for the declared kebab-case names.
type HandlerArguments<Parsed> = {
  [Name in keyof Parsed as Name extends string ? CamelCaseOptionName<Name> : Name]: Parsed[Name];
};

export type CountArguments = HandlerArguments<Infer<typeof count>>;
export type LinesArguments = HandlerArguments<Infer<typeof lines>>;
export type ProbeArguments = HandlerArguments<Infer<typeof probe>>;

export const csvCommand = command('csv', {
  about: 'Inspect, count, and stream CSV records',
  version: packageInfo.version,
  defaultToHelp: true,
  subcommandRequired: true,
  subcommands: [
    count,
    lines,
    probe,
    command('completion', {
      about: 'Print a shell completion script for csv',
      args: [positional('shell', parsers.enum(completionShells), { required: true })],
      handler: async ({ shell }, { stdout }): Promise<void> => {
        const { generateCompletion } = await import('@konstit/cli/completion');
        await stdout(`${generateCompletion(csvCommand, shell).trimEnd()}\n`);
      },
    }),
  ],
  afterHelp: 'Run without installing: bunx @konstit/csv <command> <path>',
});

export async function runCli(argv: readonly string[], options?: Pick<RunParsedOptions, 'stdin' | 'stdout' | 'stderr'>): Promise<number> {
  const result = csvCommand.tryParse(argv);
  if (result.type === 'error') {
    const { commandPath, exitCode, message } = result.error;
    const stderr = options?.stderr ?? ((chunk) => Bun.write(Bun.stderr, chunk));
    await stderr(`${formatUsageError(message, commandPath)}\n`);
    return exitCode;
  }
  return csvCommand.runParsed(result, options);
}
