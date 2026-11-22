import type {
  CompletionShell,
  KeyValuePair,
} from '@konstit/cli';
import { csv } from './api.js';
import {
  type CountArguments,
  csvCommand,
  type LinesArguments,
  parseColumnIndex,
  type ProbeArguments,
} from './cli-schema.js';
import { formatBytes } from './format-bytes.js';
import {
  inspectCsvFile,
  ZipProbeError,
} from './inspect-file.js';
import type { ZipTree } from './inspect-zip.js';
import {
  normalizeFilterColumn,
  validateRegex,
} from './normalize.js';
import { snapshotTransforms } from './transforms.js';
import type {
  CsvColumns,
  CsvCompression,
  CsvCountOptions,
  CsvFilter,
  CsvInput,
  CsvRowsOptions,
  CsvTransform,
  CsvTransformChain,
  CsvTransformMethods,
} from './types.js';
import { AmbiguousZipGlobError } from './zip-entry.js';

const MAX_FILTER_NESTING = 128;
const OUTPUT_BUFFER_SIZE = 64 * 1024;

interface CliOutput {
  log(message: string | number): void;
  error(message: string): void;
  write(chunk: string): Promise<number>;
}

export async function runCli(arguments_: readonly string[], customOutput?: CliOutput): Promise<number> {
  const result = csvCommand.tryParse(arguments_);
  if (result.type === 'display') {
    return csvCommand.runParsed(result, customOutput && { stdout: (text) => customOutput.log(text.trimEnd()) });
  }
  const output: CliOutput = customOutput ?? {
    log: console.log,
    error: console.error,
    write: (chunk) => Bun.write(Bun.stdout, chunk),
  };
  if (result.type === 'error') {
    return usageError(output, result.error.message, `${result.error.commandPath.join(' ')} --help`);
  }
  const { subcommand } = result.value;
  switch (subcommand.name) {
    case 'count':
      return runCount(subcommand.args, output);
    case 'lines':
      return runLines(subcommand.args, output);
    case 'probe':
      return runProbe(subcommand.args, output);
    case 'completion':
      return runCompletion(subcommand.args.shell, output);
  }
}

async function runCompletion(shell: CompletionShell, output: CliOutput): Promise<number> {
  const { generateCompletion } = await import('@konstit/cli/completion');
  output.log(generateCompletion(csvCommand, shell).trimEnd());
  return 0;
}

async function runProbe(args: ProbeArguments, output: CliOutput): Promise<number> {
  try {
    const result = await inspectCsvFile(args.path, {
      zipEntry: args['zip-entry'],
      encoding: args.encoding,
      delimiter: args.delimiter,
      compression: args.compression,
      sampleSize: args['sample-size'],
      explain: !args['no-explain'],
    });
    if (args.json) {
      output.log(JSON.stringify(result));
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
    output.log(lines.join('\n'));
    return 0;
  } catch (error) {
    reportReadError(error, output, args.json);
    if (error instanceof AmbiguousZipGlobError && args.json) {
      output.log(JSON.stringify({ compression: 'zip', error: error.message, candidates: error.candidates }));
    }
    if (error instanceof ZipProbeError) {
      if (args.json) {
        output.log(JSON.stringify({
          fileSizeBytes: error.fileSizeBytes,
          compression: 'zip',
          ...error.archive,
          error: error.message,
        }));
      } else {
        const listing = [formatZipTree(error.archive)];
        const nestedPaths = new Set(error.archive.zipArchives?.filter((archive) => 'zipEntries' in archive).map((archive) => archive.path));
        if (error.archive.zipEntries.some((path) => !path.endsWith('/') && !nestedPaths.has(path))) {
          listing.push('Select an archive file with --zip-entry <path>.');
        }
        if (nestedPaths.size > 0) {
          listing.push('Use --zip-entry <archive.zip>/<path> for a nested file. Use !/ to mark the ZIP boundary explicitly.');
        }
        output.log(listing.join('\n'));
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

function reportReadError(error: unknown, output: CliOutput, zipCandidatesAsJson = false): void {
  output.error(`csv: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof AmbiguousZipGlobError && !zipCandidatesAsJson) {
    const candidates = error.candidates.map((entry) => `  ${formatZipLabel(entry)}`);
    output.error(['Matching ZIP entries:', ...candidates].join('\n'));
  }
}

function reportProcessingError(error: unknown, output: CliOutput): void {
  reportReadError(error, output);
  if (error instanceof Error && error.message === 'native ZIP reader failed: ZIP entry \'*\' requires exactly one file in the archive') {
    output.error('Run \'csv probe <path>\' to list ZIP entries, then choose one with --zip-entry.');
  }
}

function cliInput(path: string): CsvInput {
  return path === '-' ? Bun.stdin.stream() : path;
}

async function runCount(args: CountArguments, output: CliOutput): Promise<number> {
  let options: CsvCountOptions;
  try {
    options = parseCommonOptions(args);
  } catch (error) {
    return usageError(output, error instanceof Error ? error.message : String(error), 'csv count --help');
  }

  try {
    output.log(await csv.count(cliInput(args.path), options));
    return 0;
  } catch (error) {
    reportProcessingError(error, output);
    return 1;
  }
}

async function runLines(args: LinesArguments, output: CliOutput): Promise<number> {
  let options: CsvRowsOptions<CsvColumns | undefined>;
  try {
    options = { ...parseCommonOptions(args), limit: args.limit, transform: parseTransformOptions(args) };
  } catch (error) {
    return usageError(output, error instanceof Error ? error.message : String(error), 'csv lines --help');
  }

  try {
    await streamLines(args, options, output);
    return 0;
  } catch (error) {
    if (isBrokenPipe(error)) {
      return 0;
    }
    reportProcessingError(error, output);
    return 1;
  }
}

type MutableCliOptions<TOptions> = { -readonly [Key in keyof TOptions]: TOptions[Key]; };

function parseCommonOptions(values: CountArguments): CsvCountOptions {
  const options: MutableCliOptions<CsvCountOptions> = { strict: values.strict, where: parseWhereOptions(values) };
  options.maxRecordBytes = values['max-record-bytes'];
  options.delimiter = values.delimiter ?? 'auto';
  options.encoding = values.encoding ?? 'auto';
  options.skipRows = values['skip-rows'];
  options.skipEmptyLines = values['skip-empty-lines'];
  if (values['chunk-size'] !== undefined) {
    options.chunkSize = values['chunk-size'];
  }
  if (values['fixed-columns'] !== undefined) {
    options.fixedColumns = values['fixed-columns'];
  }
  if (values.columns !== undefined) {
    options.columns = values.columns;
  }
  if (values['expected-header'].length > 0) {
    options.expectedHeaders = values['expected-header'];
  }
  if (values['require-header'] === true) {
    options.requireHeader = true;
  }
  if (values['min-data-rows'] !== undefined) {
    options.minDataRows = values['min-data-rows'];
  }
  options.compression = parseCompression(values) ?? 'auto';
  return options;
}

function parseCompression(values: CountArguments): CsvCompression | undefined {
  const compression = values['compression'];
  const zipEntry = values['zip-entry'];
  const maxCompressionRatio = values['max-compression-ratio'];
  const maxDecompressedBytes = values['max-decompressed-bytes'];
  if (zipEntry === undefined && compression !== 'zip') {
    return compression;
  }
  if (compression !== undefined && compression !== 'auto' && compression !== 'zip') {
    throw new Error('--zip-entry requires --compression auto or zip when a format is specified');
  }
  return {
    entry: zipEntry ?? '*',
    format: 'zip',
    ...(maxCompressionRatio === undefined ? {} : { maxCompressionRatio }),
    ...(maxDecompressedBytes === undefined ? {} : { maxDecompressedBytes }),
  };
}

async function streamLines(args: LinesArguments, options: CsvRowsOptions<CsvColumns | undefined>, output: CliOutput): Promise<void> {
  for await (const rows of csv.rows(cliInput(args.path), options)) {
    let chunks: string[] = [];
    let chunksLength = 0;
    for (const row of rows) {
      const record = args.json ? `${JSON.stringify(row)}\n` : serializeCsvRecord(row, args['output-delimiter']);
      chunks.push(record);
      chunksLength += record.length;

      if (chunksLength >= OUTPUT_BUFFER_SIZE) {
        await output.write(chunks.join(''));
        chunks = [];
        chunksLength = 0;
      }
    }

    if (chunksLength > 0) {
      await output.write(chunks.join(''));
    }
  }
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

function parseTransformOptions(args: LinesArguments): readonly CsvTransform[] | undefined {
  const transforms: CsvTransform[] = [];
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
    transforms.push(parseTransformChain({ columns, steps }, label));
  }

  const json = args['transform-json'];
  if (json !== undefined) {
    if (!Array.isArray(json)) {
      throw new Error('--transform-json must be a JSON array of chains');
    }
    for (const [index, chain,] of json.entries()) {
      transforms.push(parseTransformChain(chain, `--transform-json[${index}]`));
    }
  }

  return transforms.length === 0 ? undefined : snapshotTransforms(transforms);
}

function parseTransformChain(value: unknown, label: string): CsvTransform {
  if (!isObject(value)) {
    throw new Error(`${label} must be an object with columns and steps`);
  }
  requireExactKeys(value, ['columns', 'steps'], label);
  const { columns, steps } = value;
  if (!Array.isArray(columns)) {
    throw new Error(`${label}.columns must be a non-empty array of column indexes`);
  }
  const [first, ...rest] = columns.map((column: unknown, index) => {
    if (typeof column !== 'number') {
      throw new Error(`${label}.columns[${index}] must be a number`);
    }
    return column;
  });
  if (first === undefined) {
    throw new Error(`${label}.columns must be a non-empty array of column indexes`);
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`${label}.steps must be a non-empty array`);
  }
  let chain = parseTransformStep(csv.transform(), steps[0], `${label}.steps[0]`);
  for (let index = 1; index < steps.length; ++index) {
    chain = parseTransformStep(chain, steps[index], `${label}.steps[${index}]`);
  }
  return chain.on(first, ...rest);
}

function isCleanupTransform(op: unknown): op is 'trim' | 'upper' | 'lower' | 'unaccent' {
  return op === 'trim' || op === 'upper' || op === 'lower' || op === 'unaccent';
}

function parseTransformStep(chain: CsvTransformMethods<CsvTransformChain>, step: unknown, label: string): CsvTransformChain {
  if (!isObject(step)) {
    throw new Error(`${label} must be an object with an op property`);
  }
  const op = requireString(step['op'], `${label}.op`);
  if (isCleanupTransform(op)) {
    requireExactKeys(step, ['op'], label);
    return chain[op]();
  }
  switch (op) {
    case 'replace': {
      requireExactKeys(step, ['op', 'search', 'replacement'], label);
      const search = step['search'];
      const replacement = requireString(step['replacement'], `${label}.replacement`);
      if (!isObject(search)) {
        return chain.replace(requireString(search, `${label}.search`), replacement);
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
      return chain.replace(regex, replacement);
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
      return chain.map(mapping, optionalString(step['defaultValue'], `${label}.defaultValue`));
    }
    case 'date': {
      requireExactKeys(step, ['op', 'format', 'defaultValue'], label, true);
      const format = step['format'];
      if (format !== 'YYYY-MM-DD' && format !== 'DD-MM-YYYY' && format !== 'DD/MM/YYYY') {
        throw new Error(`${label}.format must be YYYY-MM-DD, DD-MM-YYYY, or DD/MM/YYYY`);
      }
      return chain.date(format, optionalString(step['defaultValue'], `${label}.defaultValue`));
    }
    default:
      throw new Error(`${label}.op is an unknown transform: ${JSON.stringify(op)}`);
  }
}

function parseWhereOptions(values: CountArguments): CsvFilter | undefined {
  const filters: CsvFilter[] = [];
  if (values.where !== undefined) {
    filters.push(parseWhereFilter(values.where, '--where'));
  }

  for (const { key, value } of values['where-eq']) {
    const column = parseFilterColumn(key, '--where-eq');
    filters.push(csv.column(column).equals(value));
  }

  for (const { key, value } of values['where-neq']) {
    const column = parseFilterColumn(key, '--where-neq');
    filters.push(csv.column(column).doesNotEqual(value));
  }

  const inValuesByColumn = new Map<number, string[]>();
  for (const { key, value } of values['where-in']) {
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
  for (const { key, value } of values['where-noin']) {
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

  for (const { key, value } of values['where-prefix']) {
    const column = parseFilterColumn(key, '--where-prefix');
    filters.push(csv.column(column).startsWith(value));
  }
  for (const expression of values['where-regex']) {
    filters.push(parseRegexExpression(expression));
  }

  const first = filters[0];
  if (first === undefined) {
    return undefined;
  }
  return filters.length === 1 ? first : csv.all(first, ...filters.slice(1));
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

function parseWhereFilter(value: unknown, label: string, depth = 0): CsvFilter {
  if (depth > MAX_FILTER_NESTING) {
    throw new Error(`--where nesting exceeds ${MAX_FILTER_NESTING}`);
  }
  if (!isObject(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  if ('all' in value) {
    requireExactKeys(value, ['all'], label);
    return parseWhereGroup(value['all'], `${label}.all`, csv.all, depth);
  }
  if ('any' in value) {
    requireExactKeys(value, ['any'], label);
    return parseWhereGroup(value['any'], `${label}.any`, csv.any, depth);
  }
  if ('not' in value) {
    requireExactKeys(value, ['not'], label);
    return csv.not(parseWhereFilter(value['not'], `${label}.not`, depth + 1));
  }
  return parseWherePredicate(value, label);
}

function parseWhereGroup(
  value: unknown,
  label: string,
  combine: (first: CsvFilter, ...rest: readonly CsvFilter[]) => CsvFilter,
  depth: number,
): CsvFilter {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  const first = parseWhereFilter(value[0], `${label}[0]`, depth + 1);
  const rest = value.slice(1).map((filter, index) => parseWhereFilter(filter, `${label}[${String(index + 1)}]`, depth + 1));
  return combine(first, ...rest);
}

function parseWherePredicate(value: Record<string, unknown>, label: string): CsvFilter {
  const column = value['column'];
  if (typeof column !== 'number') {
    throw new Error(`${label}.column must be a number`);
  }
  normalizeFilterColumn(column);

  if ('equals' in value) {
    requireExactKeys(value, ['column', 'equals'], label);
    return csv.column(column).equals(requireString(value['equals'], `${label}.equals`));
  }
  if ('in' in value) {
    requireExactKeys(value, ['column', 'in'], label);
    if (!Array.isArray(value['in']) || value['in'].length === 0) {
      throw new Error(`${label}.in must be a non-empty string array`);
    }
    return csv.column(column).isOneOf(
      value['in'].map((item, index) => requireString(item, `${label}.in[${String(index)}]`)),
    );
  }
  if ('notEquals' in value) {
    requireExactKeys(value, ['column', 'notEquals'], label);
    return csv.column(column).doesNotEqual(requireString(value['notEquals'], `${label}.notEquals`));
  }
  if ('notIn' in value) {
    requireExactKeys(value, ['column', 'notIn'], label);
    if (!Array.isArray(value['notIn']) || value['notIn'].length === 0) {
      throw new Error(`${label}.notIn must be a non-empty string array`);
    }
    return csv.column(column).isNoneOf(
      value['notIn'].map((item, index) => requireString(item, `${label}.notIn[${String(index)}]`)),
    );
  }
  if ('startsWith' in value) {
    requireExactKeys(value, ['column', 'startsWith'], label);
    return csv.column(column).startsWith(requireString(value['startsWith'], `${label}.startsWith`));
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
    return csv.column(column).hasMatch(new RegExp(source, flags));
  }
  throw new Error(`${label} must contain equals, in, notEquals, notIn, startsWith, or regex`);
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

function usageError(output: CliOutput, message: string, helpCommand: string): number {
  output.error(`csv: ${message}\nRun '${helpCommand}' for usage.`);
  return 2;
}
