import {
  CommandFailure,
  type HandlerContext,
  type KeyValuePair,
} from '@konstit/cli';
import { csv } from './api.js';
import type {
  CountArguments,
  LinesArguments,
  ProbeArguments,
} from './cli-schema.js';
import { formatBytes } from './format-bytes.js';
import {
  inspectCsvFile,
  ZipProbeError,
} from './inspect-file.js';
import type { ZipTree } from './inspect-zip.js';
import {
  MAX_FILTER_NESTING,
  normalizeFilterColumn,
  validateRegex,
} from './normalize.js';
import { snapshotTransforms } from './transforms.js';
import type {
  CsvColumn,
  CsvColumns,
  CsvCompression,
  CsvCountBaseOptions,
  CsvCountOptions,
  CsvFieldValue,
  CsvFilter,
  CsvHeaderColumn,
  CsvHeaderSource,
  CsvMappedRow,
  CsvOperationDialect,
  CsvRequiredNamedRowsOptions,
  CsvRow,
  CsvRowsOptions,
  CsvTransform,
  CsvTransformMethods,
} from './types.js';
import { AmbiguousZipGlobError } from './zip-entry.js';

const OUTPUT_BUFFER_SIZE = 64 * 1024;

export async function runProbe(args: ProbeArguments, { stdout, stderr }: HandlerContext): Promise<number> {
  try {
    const result = await inspectCsvFile(args.path, {
      zipEntry: args.zipEntry,
      encoding: args.encoding,
      delimiter: args.delimiter,
      compression: args.compression,
      sampleSize: args.sampleSize,
      explain: !args.noExplain,
    });
    if (args.json) {
      await stdout(`${JSON.stringify(result)}\n`);
      return 0;
    }
    const lines = [
      `File size: ${formatBytes(result.fileSizeBytes)}`,
      `Encoding: ${result.encoding}${result.encodingSource === 'explicit' ? ' (explicit)' : ''}`,
      `Delimiter: ${result.delimiter === null ? 'undetermined' : JSON.stringify(result.delimiter)}${
        result.delimiterSource === 'explicit' ? ' (explicit)' : ''
      }`,
      `Line endings: ${result.lineEnding}`,
      `Compression: ${result.compression}${result.compressionSource === 'explicit' ? ' (explicit)' : ''}`,
      `First record columns: ${String(result.firstRecordColumns ?? 'unknown')}`,
      `Sample: ${formatBytes(result.sampleBytes)} of decompressed data (${result.sampleReachedEof ? 'complete' : 'partial'})`,
      `Sampled records: ${String(result.sampledRecords ?? 'unknown')}`,
    ];
    if (result.minRecordColumns !== null && result.maxRecordColumns !== null) {
      const min = String(result.minRecordColumns);
      const max = String(result.maxRecordColumns);
      lines.push(`Sampled columns: ${min === max ? min : `${min}–${max}`}`);
    }
    if (result.zipEntry !== null) {
      lines.push(`ZIP entry: ${JSON.stringify(result.zipEntry)}`);
    }
    if (result.explanation !== undefined) {
      lines.push(`Encoding detail: ${result.explanation.encoding}`);
    }
    const delimiterDetail = result.delimiterReason ?? result.explanation?.delimiter;
    if (delimiterDetail !== undefined) {
      lines.push(`Delimiter detail: ${delimiterDetail}`);
    }
    if (result.zipEntries !== undefined) {
      lines.push(formatZipTree({ zipEntries: result.zipEntries, zipArchives: result.zipArchives }));
    }
    await stdout(`${lines.join('\n')}\n`);
    return 0;
  } catch (error) {
    await stderr(`${formatReadError(error, args.json)}\n`);
    if (error instanceof AmbiguousZipGlobError && args.json) {
      await stdout(`${JSON.stringify({ compression: 'zip', error: error.message, candidates: error.candidates })}\n`);
    }
    if (error instanceof ZipProbeError) {
      if (args.json) {
        const report = {
          fileSizeBytes: error.fileSizeBytes,
          compression: 'zip',
          ...error.archive,
          error: error.message,
        };
        await stdout(`${JSON.stringify(report)}\n`);
      } else {
        const listing = [formatZipTree(error.archive)];
        const nestedPaths = new Set(error.archive.zipArchives?.filter((archive) => 'zipEntries' in archive).map((archive) => archive.path));
        if (error.archive.zipEntries.some((path) => !path.endsWith('/') && !nestedPaths.has(path))) {
          listing.push('Select an archive file with --zip-entry <path>.');
        }
        if (nestedPaths.size > 0) {
          listing.push('Use --zip-entry <archive.zip>/<path> for a nested file. Use !/ to mark the ZIP boundary explicitly.');
        }
        await stdout(`${listing.join('\n')}\n`);
      }
    }
    return 1;
  }
}

function formatZipTree(tree: ZipTree): string {
  const lines = ['ZIP archive entries:'];
  appendZipTree(tree, lines, 1);
  return lines.join('\n');
}

function appendZipTree(tree: ZipTree, lines: string[], depth: number): void {
  const paths = tree.zipEntries.toSorted();
  const treePaths = new Set(paths);
  let previous = '';
  for (const path of paths) {
    // Include immediate parents and shared branches. Longer directory chains can share one line.
    const parent = path.lastIndexOf('/', path.length - (path.endsWith('/') ? 2 : 1));
    if (parent !== -1) {
      treePaths.add(path.slice(0, parent + 1));
    }
    let sharedDirectoryEnd = 0;
    for (let index = 0; index < path.length && path[index] === previous[index]; ++index) {
      if (path[index] === '/') {
        sharedDirectoryEnd = index + 1;
      }
    }
    if (sharedDirectoryEnd !== 0) {
      treePaths.add(path.slice(0, sharedDirectoryEnd));
    }
    previous = path;
  }

  const archives = new Map(tree.zipArchives?.map((archive) => [archive.path, archive]));
  const directories: string[] = [];
  for (const path of [...treePaths].sort()) {
    while (directories.length > 0 && !path.startsWith(directories[directories.length - 1] ?? '')) {
      directories.pop();
    }
    const name = path.slice(directories.at(-1)?.length ?? 0);
    const indent = depth + directories.length;
    lines.push(`${'  '.repeat(indent)}${formatZipLabel(name)}`);
    if (path.endsWith('/')) {
      directories.push(path);
    }
    const archive = archives.get(path);
    if (archive !== undefined) {
      if ('error' in archive) {
        lines.push(`${'  '.repeat(indent + 1)}(${archive.error})`);
      } else if (archive.zipEntries.length === 0) {
        lines.push(`${'  '.repeat(indent + 1)}(empty archive)`);
      } else {
        appendZipTree(archive, lines, indent + 1);
      }
    }
  }
}

function formatZipLabel(name: string): string {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) || name.trim() !== name
    ? JSON.stringify(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`)
    : name;
}

function formatReadError(error: unknown, zipCandidatesAsJson = false): string {
  const message = `csv: ${error instanceof Error ? error.message : String(error)}`;
  if (error instanceof AmbiguousZipGlobError && !zipCandidatesAsJson) {
    return [message, 'Matching ZIP entries:', ...error.candidates.map((entry) => `  ${formatZipLabel(entry)}`)].join('\n');
  }
  return message;
}

function processingFailure(error: unknown): CommandFailure {
  let message = formatReadError(error);
  if (error instanceof Error && error.message === 'native ZIP reader failed: ZIP entry \'*\' requires exactly one file in the archive') {
    message += `\nRun 'csv probe <path>' to list ZIP entries, then choose one with --zip-entry.`;
  }
  return Object.assign(new CommandFailure(message), { cause: error });
}

export async function runCount(args: CountArguments, context: HandlerContext): Promise<void> {
  let options: CsvCountOptions;
  try {
    const where = parseWhereOptions(args, 'count')?.(indexedColumn);
    options = { ...parseFileOptions(args), strict: args.strict, columns: args.columns, where };
  } catch (error) {
    throw usageFailure(error, context.commandPath);
  }

  try {
    const total = await csv.count(args.path === '-' ? context.stdin : args.path, options);
    await context.stdout(`${total}\n`);
  } catch (error) {
    throw processingFailure(error);
  }
}

type LinesOptions =
  | CsvRowsOptions<CsvColumns | undefined>
  | CsvRequiredNamedRowsOptions<CsvHeaderSource, readonly string[] | undefined, false, 'mapped'>
  | CsvRequiredNamedRowsOptions<CsvHeaderSource, readonly string[] | undefined, true, 'mapped'>;

export async function runLines(args: LinesArguments, context: HandlerContext): Promise<void> {
  let options: LinesOptions;
  try {
    options = parseLinesOptions(args);
  } catch (error) {
    throw usageFailure(error, context.commandPath);
  }

  try {
    const input = args.path === '-' ? context.stdin : args.path;
    const serialize = args.json ? serializeJsonRecord : (row: CsvRow) => serializeCsvRecord(row, args.outputDelimiter);
    if (options.headers === undefined) {
      await streamLines(csv.rows(input, options), serialize, context.stdout);
    } else if (options.mapped) {
      await streamLines(csv.rows(input, options), serializeJsonRecord, context.stdout);
    } else {
      await streamLines(csv.rows(input, options), serialize, context.stdout);
    }
  } catch (error) {
    if (!isBrokenPipe(error)) {
      throw processingFailure(error);
    }
  }
}

function parseLinesOptions(args: LinesArguments): LinesOptions {
  const headers = args.headers ? true : args.headersJson;
  const where = parseWhereOptions(args, headers === undefined ? 'lines' : 'named');
  const dialect: CsvOperationDialect = args.strict ? { strict: true } : {
    quote: args.noQuote ? false : undefined,
    recordDelimiter: args.recordDelimiter === 'lf' ? '\n' : undefined,
  };
  const options = { ...parseFileOptions(args), ...dialect };
  const { indexed, named } = parseTransformOptions(args, headers !== undefined);
  if (headers === undefined) {
    return { ...options, columns: args.columns, where: where?.(indexedColumn), transform: indexed, reuseArrays: true };
  }

  const namedOptions = {
    ...options,
    headers,
    columns: args.columnName.length === 0 ? undefined : args.columnName,
    where,
    transform: named.length === 0 ? indexed : (column: CsvHeaderColumn) => [...indexed ?? [], ...named.flatMap((bind) => bind(column))],
  } as const;
  return args.mapped ? { ...namedOptions, mapped: true } : { ...namedOptions, mapped: false, reuseArrays: true };
}

function parseFileOptions(values: CountArguments): Omit<CsvCountBaseOptions, 'columns' | 'where'> {
  return {
    maxRecordBytes: values.maxRecordBytes,
    delimiter: values.delimiter ?? 'auto',
    encoding: values.encoding ?? 'auto',
    skipRows: values.skipRows,
    skipEmptyLines: values.skipEmptyLines,
    limit: values.limit,
    chunkSize: values.chunkSize,
    fixedColumns: values.fixedColumns,
    expectedHeaders: values.expectedHeader.length > 0 ? values.expectedHeader : undefined,
    requireHeader: values.requireHeader || undefined,
    minDataRows: values.minDataRows,
    compression: parseCompression(values),
  };
}

function parseCompression({ compression = 'auto', zipEntry, maxCompressionRatio, maxDecompressedBytes }: CountArguments): CsvCompression {
  if (zipEntry === undefined && compression !== 'zip') {
    return compression;
  }
  if (compression !== 'auto' && compression !== 'zip') {
    throw new Error('--zip-entry requires --compression auto or zip when a format is specified');
  }
  return {
    entry: zipEntry ?? '*',
    format: 'zip',
    ...(maxCompressionRatio === undefined ? {} : { maxCompressionRatio }),
    ...(maxDecompressedBytes === undefined ? {} : { maxDecompressedBytes }),
  };
}

async function streamLines<Row>(
  batches: AsyncIterable<readonly Row[]>,
  serialize: (row: Row) => string,
  stdout: HandlerContext['stdout'],
): Promise<void> {
  for await (const rows of batches) {
    let chunks: string[] = [];
    let chunksLength = 0;
    for (const row of rows) {
      // Keep serialized strings across writes so array rows can be reused by the next batch.
      const record = serialize(row);
      chunks.push(record);
      chunksLength += record.length;

      if (chunksLength >= OUTPUT_BUFFER_SIZE) {
        await stdout(chunks.join(''));
        chunks = [];
        chunksLength = 0;
      }
    }

    if (chunksLength > 0) {
      await stdout(chunks.join(''));
    }
  }
}

function serializeJsonRecord(row: CsvRow | CsvMappedRow): string {
  return `${JSON.stringify(row)}\n`;
}

function serializeCsvRecord(row: readonly string[], delimiter: string): string {
  if (row.length === 1 && row[0] === '') {
    return '""\n';
  }
  return `${row.map((field, index) => serializeCsvField(field, delimiter, index === 0)).join(delimiter)}\n`;
}

function serializeCsvField(field: string, delimiter: string, first: boolean): string {
  // Quoting protects a leading U+FEFF from being read as a file signature.
  if (
    (!first || !field.startsWith('\uFEFF')) && !field.includes(delimiter) && !field.includes('"') && !field.includes('\r')
    && !field.includes('\n')
  ) {
    return field;
  }
  return `"${field.replaceAll('"', '""')}"`;
}

function isBrokenPipe(error: unknown): boolean {
  return isObject(error) && error['code'] === 'EPIPE';
}

type NamedTransforms = (column: CsvHeaderColumn) => readonly CsvTransform[];
type TransformStep = <T>(chain: CsvTransformMethods<T>) => T;

function parseTransformOptions(args: LinesArguments, allowNames: boolean): {
  indexed: readonly CsvTransform[] | undefined;
  named: readonly NamedTransforms[];
} {
  const indexed: CsvTransform[] = [];
  const named: NamedTransforms[] = [];
  for (const [index, { key, value },] of args.transform.entries()) {
    const label = `--transform[${index}]`;
    const columns = key.split(',').map((column) => {
      if (!/^[0-9]+$/.test(column)) {
        throw new Error(`${label} must start with comma-separated decimal column indexes`);
      }
      return parseColumnIndex(column, `${label} column`);
    });
    const steps = value.split(',').map((op) => {
      if (!isCleanupTransform(op)) {
        throw new Error(`${label} expected trim, upper, lower, or unaccent, got ${JSON.stringify(op)}`);
      }
      return { op };
    });
    parseTransformChain({ columns, steps }, label, indexed, named, false);
  }

  const json = args.transformJson;
  if (json !== undefined) {
    if (!Array.isArray(json)) {
      throw new Error('--transform-json must be a JSON array of chains');
    }
    for (const [index, chain,] of json.entries()) {
      parseTransformChain(chain, `--transform-json[${index}]`, indexed, named, allowNames);
    }
  }

  return { indexed: indexed.length === 0 ? undefined : snapshotTransforms(indexed), named };
}

function parseTransformChain(value: unknown, label: string, indexed: CsvTransform[], named: NamedTransforms[], allowNames: boolean): void {
  if (!isObject(value)) {
    throw new Error(`${label} must be an object with columns and steps`);
  }
  requireExactKeys(value, ['columns', 'steps'], label);
  const { columns, steps } = value;
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error(`${label}.columns must be a non-empty array of column indexes`);
  }
  const indexes: number[] = [];
  const names: string[] = [];
  for (const [index, column,] of columns.entries()) {
    if (typeof column === 'number') {
      indexes.push(column);
    } else if (typeof column === 'string' && allowNames) {
      names.push(column);
    } else {
      throw new Error(`${label}.columns[${index}] must be a number`);
    }
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`${label}.steps must be a non-empty array`);
  }
  const firstStep = parseTransformStep(steps[0], `${label}.steps[0]`);
  const laterSteps = steps.slice(1).map((step: unknown, index) => parseTransformStep(step, `${label}.steps[${index + 1}]`));
  function applySteps<T extends CsvTransformMethods<T>>(start: CsvTransformMethods<T>): T {
    let chain = firstStep(start);
    for (const step of laterSteps) {
      chain = step(chain);
    }
    return chain;
  }

  const chain = applySteps(csv.transform());
  const [first, ...rest] = indexes;
  if (first !== undefined) {
    indexed.push(chain.on(first, ...rest));
  }
  if (names.length > 0) {
    named.push((column) => names.map((name) => applySteps(column(name))));
  }
}

function isCleanupTransform(op: unknown): op is 'trim' | 'upper' | 'lower' | 'unaccent' {
  return op === 'trim' || op === 'upper' || op === 'lower' || op === 'unaccent';
}

function parseTransformStep(step: unknown, label: string): TransformStep {
  if (!isObject(step)) {
    throw new Error(`${label} must be an object with an op property`);
  }
  const op = requireString(step['op'], `${label}.op`);
  if (isCleanupTransform(op)) {
    requireExactKeys(step, ['op'], label);
    return (chain) => chain[op]();
  }
  switch (op) {
    case 'replace': {
      requireExactKeys(step, ['op', 'search', 'replacement'], label);
      const search = step['search'];
      const replacement = requireString(step['replacement'], `${label}.replacement`);
      if (!isObject(search)) {
        const literal = requireString(search, `${label}.search`);
        return (chain) => chain.replace(literal, replacement);
      }
      const searchLabel = `${label}.search`;
      requireExactKeys(search, ['source', 'flags'], searchLabel, true);
      const source = requireString(search['source'], `${searchLabel}.source`);
      const flags = optionalString(search['flags'], `${searchLabel}.flags`);
      let regex: RegExp;
      try {
        regex = new RegExp(source, flags);
        // Check RE2 compatibility before opening the CSV, even for unprojected columns.
        validateRegex({ source: regex.source, flags: regex.flags.replace('g', '') });
      } catch (error) {
        throw new Error(`${searchLabel}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      return (chain) => chain.replace(regex, replacement);
    }
    case 'map': {
      requireExactKeys(step, ['op', 'values', 'defaultValue'], label, true);
      const values = step['values'];
      if (!isObject(values)) {
        throw new Error(`${label}.values must be an object of strings`);
      }
      const mapping = new Map<string, string>();
      for (const [key, value,] of Object.entries(values)) {
        mapping.set(key, requireString(value, `${label}.values[${JSON.stringify(key)}]`));
      }
      const defaultValue = optionalString(step['defaultValue'], `${label}.defaultValue`);
      return (chain) => chain.map(mapping, defaultValue);
    }
    case 'date': {
      requireExactKeys(step, ['op', 'format', 'defaultValue'], label, true);
      const format = step['format'];
      if (format !== 'YYYY-MM-DD' && format !== 'DD-MM-YYYY' && format !== 'DD/MM/YYYY') {
        throw new Error(`${label}.format must be YYYY-MM-DD, DD-MM-YYYY, or DD/MM/YYYY`);
      }
      const defaultValue = optionalString(step['defaultValue'], `${label}.defaultValue`);
      return (chain) => chain.date(format, defaultValue);
    }
    default:
      throw new Error(`${label}.op is an unknown transform: ${JSON.stringify(op)}`);
  }
}

type FilterMode = 'count' | 'lines' | 'named';
type FilterBuilder = (column: CsvHeaderColumn) => CsvFilter;

function parseWhereOptions(values: CountArguments, mode: FilterMode): FilterBuilder | undefined {
  const filters: CsvFilter[] = [];

  for (const { key, value } of values.whereEq) {
    const column = parseFilterColumn(key, '--where-eq');
    filters.push(csv.column(column).equals(value));
  }

  for (const { key, value } of values.whereNeq) {
    const column = parseFilterColumn(key, '--where-neq');
    filters.push(csv.column(column).doesNotEqual(value));
  }

  const inValuesByColumn = new Map<number, string[]>();
  for (const { key, value } of values.whereIn) {
    const column = parseFilterColumn(key, '--where-in');
    const columnValues = inValuesByColumn.get(column);
    if (columnValues === undefined) {
      inValuesByColumn.set(column, [value]);
    } else {
      columnValues.push(value);
    }
  }
  for (const [column, inValues,] of inValuesByColumn) {
    filters.push(csv.column(column).isOneOf(inValues));
  }

  const notInValuesByColumn = new Map<number, string[]>();
  for (const { key, value } of values.whereNoin) {
    const column = parseFilterColumn(key, '--where-noin');
    const columnValues = notInValuesByColumn.get(column);
    if (columnValues === undefined) {
      notInValuesByColumn.set(column, [value]);
    } else {
      columnValues.push(value);
    }
  }
  for (const [column, notInValues,] of notInValuesByColumn) {
    filters.push(csv.column(column).isNoneOf(notInValues));
  }

  for (const { key, value } of values.wherePrefix) {
    const column = parseFilterColumn(key, '--where-prefix');
    filters.push(csv.column(column).startsWith(value));
  }
  for (const expression of values.whereRegex) {
    filters.push(parseRegexExpression(expression));
  }

  if (values.where !== undefined) {
    // Friendly filters add an outer conjunction to the JSON expression.
    const advanced = parseWhereFilter(values.where, '--where', mode, filters.length === 0 ? 0 : 1);
    if (mode === 'named') {
      return (column) => filters.length === 0 ? advanced(column) : csv.all(advanced(column), ...filters);
    }
    filters.unshift(advanced(indexedColumn));
  }
  const [first, ...rest] = filters;
  if (first !== undefined) {
    const filter = rest.length === 0 ? first : csv.all(first, ...rest);
    return () => filter;
  }
  return undefined;
}

function parseFilterColumn(key: string, option: string): number {
  return normalizeFilterColumn(parseColumnIndex(key, `${option} column`));
}

function parseRegexExpression({ key, value }: KeyValuePair): CsvFilter {
  const column = parseFilterColumn(key, '--where-regex');
  const closingSlash = value.lastIndexOf('/');
  if (!value.startsWith('/') || closingSlash === 0) {
    throw new Error(`--where-regex must use <column>=/<pattern>/<flags>: ${JSON.stringify(`${key}=${value}`)}`);
  }
  const source = value.slice(1, closingSlash);
  const flags = value.slice(closingSlash + 1);
  return csv.column(column).hasMatch(new RegExp(source, flags));
}

function parseWhereFilter(value: unknown, label: string, mode: FilterMode, depth = 0): FilterBuilder {
  if (depth > MAX_FILTER_NESTING) {
    throw new Error(`--where nesting exceeds ${MAX_FILTER_NESTING}`);
  }
  if (!isObject(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  if ('all' in value) {
    requireExactKeys(value, ['all'], label);
    return parseWhereGroup(value['all'], `${label}.all`, csv.all, mode, depth);
  }
  if ('any' in value) {
    requireExactKeys(value, ['any'], label);
    return parseWhereGroup(value['any'], `${label}.any`, csv.any, mode, depth);
  }
  if ('not' in value) {
    requireExactKeys(value, ['not'], label);
    const filter = parseWhereFilter(value['not'], `${label}.not`, mode, depth + 1);
    return (column) => csv.not(filter(column));
  }
  return parseWherePredicate(value, label, mode);
}

function parseWhereGroup(
  value: unknown,
  label: string,
  combine: (first: CsvFilter, ...rest: readonly CsvFilter[]) => CsvFilter,
  mode: FilterMode,
  depth: number,
): FilterBuilder {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  const first = parseWhereFilter(value[0], `${label}[0]`, mode, depth + 1);
  const rest = value.slice(1).map((filter, index) => parseWhereFilter(filter, `${label}[${index + 1}]`, mode, depth + 1));
  return (column) => combine(first(column), ...rest.map((filter) => filter(column)));
}

function indexedColumn(selector: unknown, label = '--where.column'): CsvColumn {
  if (typeof selector !== 'number') {
    throw new Error(`${label} must be a number`);
  }
  return csv.column(selector);
}

function parseWherePredicate(value: Record<string, unknown>, label: string, mode: FilterMode): FilterBuilder {
  const selector = value['column'];
  let select: (column: CsvHeaderColumn) => CsvColumn;
  if (mode === 'named' && typeof selector === 'string') {
    select = (column) => column(selector);
  } else {
    const column = indexedColumn(selector, `${label}.column`);
    select = () => column;
  }

  if ('equals' in value) {
    requireExactKeys(value, ['column', 'equals'], label);
    const operand = parseWhereOperand(value['equals'], `${label}.equals`, mode);
    return (column) => select(column).equals(operand);
  }
  if ('in' in value) {
    requireExactKeys(value, ['column', 'in'], label);
    if (!Array.isArray(value['in']) || value['in'].length === 0) {
      throw new Error(`${label}.in must be a non-empty string array`);
    }
    const operands = value['in'].map((item, index) => parseWhereOperand(item, `${label}.in[${index}]`, mode));
    return (column) => select(column).isOneOf(operands);
  }
  if ('notEquals' in value) {
    requireExactKeys(value, ['column', 'notEquals'], label);
    const operand = parseWhereOperand(value['notEquals'], `${label}.notEquals`, mode);
    return (column) => select(column).doesNotEqual(operand);
  }
  if ('notIn' in value) {
    requireExactKeys(value, ['column', 'notIn'], label);
    if (!Array.isArray(value['notIn']) || value['notIn'].length === 0) {
      throw new Error(`${label}.notIn must be a non-empty string array`);
    }
    const operands = value['notIn'].map((item, index) => parseWhereOperand(item, `${label}.notIn[${index}]`, mode));
    return (column) => select(column).isNoneOf(operands);
  }
  if ('startsWith' in value) {
    requireExactKeys(value, ['column', 'startsWith'], label);
    const operand = parseWhereOperand(value['startsWith'], `${label}.startsWith`, mode);
    return (column) => select(column).startsWith(operand);
  }
  if ('regex' in value) {
    requireExactKeys(value, ['column', 'regex'], label);
    if (!isObject(value['regex'])) {
      throw new Error(`${label}.regex must contain source and optional flags strings`);
    }
    requireExactKeys(value['regex'], ['source', 'flags'], `${label}.regex`, true);
    const source = requireString(value['regex']['source'], `${label}.regex.source`);
    const flags = value['regex']['flags'] === undefined
      ? ''
      : requireString(value['regex']['flags'], `${label}.regex.flags`);
    const regex = new RegExp(source, flags);
    if (mode === 'named') {
      validateRegex(regex);
    }
    return (column) => select(column).hasMatch(regex);
  }
  throw new Error(`${label} must contain equals, in, notEquals, notIn, startsWith, or regex`);
}

function parseWhereOperand(value: unknown, label: string, mode: FilterMode): CsvFieldValue {
  if (mode !== 'count' && isObject(value) && Object.hasOwn(value, 'hex')) {
    requireExactKeys(value, ['hex'], label);
    const hex = requireString(value['hex'], `${label}.hex`);
    if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
      throw new Error(`${label}.hex must contain complete hexadecimal byte pairs`);
    }
    return Buffer.from(hex, 'hex');
  }
  return requireString(value, label);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireString(value, label);
}

function requireExactKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  label: string,
  allowMissing = false,
): void {
  const keys = Object.keys(value);
  const unknownKey = keys.find((key) => !allowedKeys.includes(key));
  if (unknownKey !== undefined) {
    throw new Error(`${label} contains unknown property: ${unknownKey}`);
  }
  if (!allowMissing) {
    const missingKey = allowedKeys.find((key) => !Object.hasOwn(value, key));
    if (missingKey !== undefined) {
      throw new Error(`${label} is missing property: ${missingKey}`);
    }
  }
}

export function parseColumnIndex(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${label} must be an integer greater than or equal to 0: ${value}`);
  }
  return number;
}

export function formatUsageError(error: unknown, commandPath: readonly string[]): string {
  const message = error instanceof Error ? error.message : String(error);
  return `csv: ${message}\nRun '${commandPath.join(' ')} --help' for usage.`;
}

function usageFailure(error: unknown, commandPath: readonly string[]): CommandFailure {
  return Object.assign(new CommandFailure(formatUsageError(error, commandPath), 2), { cause: error });
}
