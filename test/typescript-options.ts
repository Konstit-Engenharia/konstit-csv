import {
  csv,
  type CsvBatchesOptions,
  type CsvCountOptions,
  type CsvDelimiter,
  type CsvParseOptions,
  type CsvRowsOptions,
  defineCountOptions,
  defineRowsOptions,
  NativeCsvParser,
  type NativeCsvParserOptions,
} from '../src/index.ts';

const path = 'corpus/large/example.csv';
const columns = [0, 2] as const;
const parserOptions = { columns, filters: [{ column: 1, value: 'SP' }] } satisfies NativeCsvParserOptions;
using manual = new NativeCsvParser(parserOptions);
// @ts-expect-error projection and filters are constructor options
void manual.writeBatch(new Uint8Array(), parserOptions);
// @ts-expect-error endCount uses the constructor filter
void manual.endCount(parserOptions);
// @ts-expect-error the projected-write method was removed
void manual.writeProjectedBatch;
const commonDelimiter: CsvDelimiter = ';';
const arbitraryDelimiter: CsvDelimiter = '@';
void commonDelimiter;
void arbitraryDelimiter;

// @ts-expect-error delimiters must be strings
const invalidDelimiter: CsvDelimiter = 1;
void invalidDelimiter;

const projectedRowsOptions = {
  chunkSize: 64 * 1024,
  columns,
  delimiter: ';',
  where: csv.column(2).equals('SP'),
} satisfies CsvRowsOptions<typeof columns>;

const projectedTopLevelRows: AsyncGenerator<[string, string][], void> = csv.rows(path, projectedRowsOptions);
void projectedTopLevelRows;
const emptyProjection: AsyncGenerator<[][], void> = csv.rows(path, { columns: [] as const });
void emptyProjection;
// @ts-expect-error Strict validation requires quoted field handling, including with a definite projection.
void csv.rows(path, { columns, strict: true, quote: false });

declare const selectColumns: boolean;
const optionalRows = csv.rows(path, { columns: selectColumns ? columns : undefined });
const optionalOptions = selectColumns ? { columns } : {};
const annotatedOptions: CsvRowsOptions<typeof columns> = {};
const variableWidthRows: AsyncGenerator<string[][], void>[] = [
  optionalRows,
  csv.rows(path, optionalOptions),
  csv.rows(path, annotatedOptions),
];
void variableWidthRows;
// @ts-expect-error An optional projection can return a one-field row.
const optionalTuple: AsyncGenerator<[string, string][], void> = optionalRows;
// @ts-expect-error The options may omit columns altogether.
const conditionalTuple: AsyncGenerator<[string, string][], void> = csv.rows(path, optionalOptions);
// @ts-expect-error A projection type argument alone does not supply columns at runtime.
const annotatedTuple: AsyncGenerator<[string, string][], void> = csv.rows(path, annotatedOptions);
void optionalTuple;
void conditionalTuple;
void annotatedTuple;

const optionalParsed = csv.parse(new Uint8Array(), { columns: selectColumns ? columns : undefined });
const annotatedParseOptions: CsvParseOptions<typeof columns> = {};
const variableWidthParses: Promise<string[][]>[] = [
  optionalParsed,
  csv.parse(new Uint8Array(), annotatedParseOptions),
  csv.parse<typeof columns>(new Uint8Array()),
];
void variableWidthParses;
// @ts-expect-error In-memory parsing only promises a tuple when columns is required.
const optionalParsedTuple: Promise<[string, string][]> = optionalParsed;
// @ts-expect-error An options annotation does not supply a projection.
const annotatedParsedTuple: Promise<[string, string][]> = csv.parse(new Uint8Array(), annotatedParseOptions);
// @ts-expect-error A type argument does not supply a projection.
const omittedParsedTuple: Promise<[string, string][]> = csv.parse<typeof columns>(new Uint8Array());
void optionalParsedTuple;
void annotatedParsedTuple;
void omittedParsedTuple;

const misspelledOptions = { columns, chunkSzie: 1024 };
// @ts-expect-error Reject unknown keys even when options are declared separately.
void defineRowsOptions(misspelledOptions);
// @ts-expect-error Reject unknown keys alongside valid options.
void defineCountOptions({ encoding: 'utf8', chunkSzie: 1024 });
declare const conditionalCountOptions: { encoding: 'utf8'; } | { encoding: 'latin1'; chunkSzie: number; };
// @ts-expect-error Every option branch must use known keys.
void defineCountOptions(conditionalCountOptions);

const reusableOptions = defineRowsOptions({ reuseArrays: true, columns: [0, 2] as const });
const reusableRows: AsyncGenerator<[string, string][], void> = csv.rows(path, reusableOptions);
void reusableRows;

const headers = ['id', 'name', 'state', 'email'] as const;
const namedColumns = ['email', 'name'] as const;
const namedArrayRows: AsyncGenerator<[string, string][], void> = csv.rows(path, {
  headers,
  columns: namedColumns,
  where: (column) => column('state').equals('SP'),
  transform: (column) => [column('email').trim()],
});
const namedAllArrays: AsyncGenerator<string[][], void> = csv.rows(path, { headers });
const namedObjectRows: AsyncGenerator<{ email: string; name: string; }[], void> = csv.rows(path, {
  headers: ['id', 'name', 'state', 'email'],
  columns: ['email', 'name'],
  mapped: true,
});
const allNamedObjectRows: AsyncGenerator<{ id: string; name: string; state: string; email: string; }[], void> = csv.rows(path, {
  headers,
  mapped: true,
});
declare const mapped: boolean;
const eitherNamedOutput: AsyncGenerator<[string, string][] | { email: string; name: string; }[], void> = csv.rows(path, {
  headers,
  columns: namedColumns,
  mapped,
});
declare const runtimeHeaders: string[];
const dynamicObjects: AsyncGenerator<Partial<Record<string, string>>[], void> = csv.rows(path, {
  headers: runtimeHeaders,
  mapped: true,
});
void [
  namedArrayRows,
  namedAllArrays,
  namedObjectRows,
  allNamedObjectRows,
  eitherNamedOutput,
  dynamicObjects,
];
// @ts-expect-error A name outside the supplied headers cannot be projected.
void csv.rows(path, { headers, columns: ['nmae'] });
// @ts-expect-error The filter builder only accepts supplied names.
void csv.rows(path, { headers, where: (column) => column('stat').equals('SP') });
// @ts-expect-error The transform builder only accepts supplied names.
void csv.rows(path, { headers, transform: (column) => [column('eamil').trim()] });
// @ts-expect-error Object rows require header names.
void csv.rows(path, { mapped: true });
// @ts-expect-error Mapped rows are fresh objects.
void csv.rows(path, { headers, mapped: true, reuseArrays: true });
// @ts-expect-error A named projection needs headers.
void csv.rows(path, { columns: ['name'] });
// @ts-expect-error An optional named projection can produce a variable-width row.
const optionalNamedTuple: AsyncGenerator<[string, string][], void> = csv.rows(path, {
  headers,
  columns: selectColumns ? namedColumns : undefined,
});
void optionalNamedTuple;

const fileHeaderOptions = defineRowsOptions({
  headers: true,
  columns: ['email', 'name'],
  mapped: true,
  where: (column) => column('state').equals('SP'),
  transform: (column) => [column('email').lower()],
});
const fileHeaderObjects: AsyncGenerator<{ email: string; name: string; }[], void> = csv.rows(path, fileHeaderOptions);
const fileHeaderArrays: AsyncGenerator<[string, string][], void> = csv.rows(path, { headers: true, columns: ['email', 'name'] });
const implicitHeaderObjects: AsyncGenerator<Partial<Record<string, string>>[], void> = csv.rows(path, { headers: true, mapped: true });
const suppliedHeaderOptions = defineRowsOptions({
  headers: ['id', 'name'],
  columns: ['name'],
  mapped: true,
  where: (column) => column('id').equals('1'),
});
const suppliedHeaderObjects: AsyncGenerator<{ name: string; }[], void> = csv.rows(path, suppliedHeaderOptions);
const namedCount = defineCountOptions({ headers, where: (column) => column('state').equals('SP') });
void [fileHeaderObjects, fileHeaderArrays, implicitHeaderObjects, suppliedHeaderObjects];
void csv.count(path, namedCount);
void csv.count(path, { headers: true, where: (column) => column('state').equals('SP') });
// @ts-expect-error The result cannot promise all keys without a projection.
const unknownHeaderObjects: AsyncGenerator<{ name: string; }[], void> = csv.rows(path, { headers: true, mapped: true });
void unknownHeaderObjects;
// @ts-expect-error Named projections must use names.
void defineRowsOptions({ headers: true, columns: [0] });
// @ts-expect-error A projection name must occur in the supplied headers.
void defineRowsOptions({ headers, columns: ['nmae'] });
// @ts-expect-error Mapped rows cannot reuse arrays.
void defineRowsOptions({ headers: true, mapped: true, reuseArrays: true });
// @ts-expect-error Reject unknown named option keys.
void defineRowsOptions({ headers: true, colums: ['name'] });
declare const conditionalNamedOptions: { headers: true; } | { headers: true; colums: readonly ['name']; };
// @ts-expect-error Reject unknown keys from every branch of a named option union.
void defineRowsOptions(conditionalNamedOptions);
// @ts-expect-error Named count callbacks must use supplied names.
void csv.count(path, { headers, where: (column) => column('stat').equals('SP') });
// @ts-expect-error Count helpers check the supplied header names, too.
void defineCountOptions({ headers, where: (column) => column('stat').equals('SP') });
// @ts-expect-error Strict row options require CSV quoting.
void defineRowsOptions({ headers: true, strict: true, quote: false });
// @ts-expect-error Strict count options require the default record delimiters.
void defineCountOptions({ headers, strict: true, recordDelimiter: '\n' });
declare const conditionalDialect: { headers: true; strict: false; } | { headers: true; strict: true; quote: false; };
// @ts-expect-error Every option branch must use a valid dialect.
void defineRowsOptions(conditionalDialect);

const strictSchema = {
  strict: true,
  requireHeader: true,
  minDataRows: 1,
} as const;

const strictRowsOptions = {
  chunkSize: 64 * 1024,
  delimiter: ';',
  reuseArrays: true,
  ...strictSchema,
} satisfies CsvRowsOptions;

const strictCountOptions = {
  chunkSize: 64 * 1024,
  delimiter: ';',
  ...strictSchema,
} satisfies CsvCountOptions;

const startsWithCountOptions = {
  chunkSize: 64 * 1024,
  delimiter: ';',
  where: csv.column(1).startsWith('A'),
} satisfies CsvCountOptions;

const regexCountOptions = {
  chunkSize: 64 * 1024,
  delimiter: ';',
  where: csv.column(1).hasMatch(/^A/u),
} satisfies CsvCountOptions;

const multipleFilterRowsOptions = {
  columns,
  delimiter: ';',
  where: csv.all(csv.column(1).startsWith('A'), csv.column(2).isOneOf(['SP', 'RJ'])),
} satisfies CsvRowsOptions<typeof columns>;

void csv.rows(path, strictRowsOptions);
void csv.count(path, strictCountOptions);
void csv.count(path, startsWithCountOptions);
void csv.count(path, regexCountOptions);
void csv.rows(path, multipleFilterRowsOptions);

// @ts-expect-error parser options do not support string caching
void csv.rows(path, { stringCache: { columns: [0] } });

const batchOptions = {
  columns,
  delimiter: ';',
} satisfies CsvBatchesOptions;
void csv.batches(path, batchOptions);

const strictCountWhere = { strict: true, where: csv.column(1).isOneOf(['SP']) } satisfies CsvCountOptions;
void strictCountWhere;

const strictCountEquals = { strict: true, where: csv.column(1).equals('SP') } satisfies CsvCountOptions;
void strictCountEquals;

const strictRowsWhere = { strict: true, where: csv.column(1).equals('SP') } satisfies CsvRowsOptions;
void strictRowsWhere;

defineRowsOptions({ strict: true, where: csv.column(1).equals('SP') });

const strictBatchOptions = { columns, strict: true } satisfies CsvBatchesOptions;
void strictBatchOptions;

const strictFilteredBatch = { strict: true, where: csv.column(1).equals('SP') } satisfies CsvBatchesOptions;
void strictFilteredBatch;

const projectedParseOptions = {
  columns,
  where: csv.column(1).equals('SP'),
} satisfies CsvParseOptions<typeof columns>;
const projectedParsedRows: Promise<[string, string][]> = csv.parse(new Uint8Array(), projectedParseOptions);
void projectedParsedRows;

const strictProjectedRows: AsyncGenerator<[string, string][], void> = csv.rows(path, { columns, strict: true });
const strictProjectedParsedRows: Promise<[string, string][]> = csv.parse(new Uint8Array(), { columns, strict: true });
void strictProjectedRows;
void strictProjectedParsedRows;

void csv.parse(new Uint8Array(), { strict: true, where: csv.column(1).equals('SP') });

declare const dynamicStrict: boolean;
void csv.parse(new Uint8Array(), { strict: dynamicStrict, where: csv.column(1).equals('SP') });

// @ts-expect-error automatic encoding detection requires a file operation
void csv.parse(new Uint8Array(), { encoding: 'auto' });

// @ts-expect-error compression requires a file operation
void csv.parse(new Uint8Array(), { compression: 'auto' });
