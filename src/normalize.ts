import {
  EMPTY_BUFFER,
  EMPTY_U32,
  MAX_CHUNK_SIZE,
  native,
} from './native.js';
import type {
  CsvColumns,
  CsvEncoding,
  CsvFieldValue,
  CsvNativeEncoding,
  CsvNativeFilter,
  CsvNativeFilterOperator,
  CsvNativeFilterProgramEntry,
  CsvNativeProjectionOptions,
  CsvParserOptions,
  CsvRegex,
} from './types.js';

const LATIN1_ENCODINGS = new Set<string>(['latin1', 'iso88591', 'iso-8859-1']);
const EMPTY_COLUMNS = EMPTY_U32.subarray(0, 0);

interface PreparedCsvBufferInput {
  readonly bytes: NodeJS.TypedArray | DataView;
  readonly parserEncoding: 'utf8' | 'latin1';
}

export const MAX_COLUMN_INDEX = 2024;
export const MAX_PROJECTION_LENGTH = 2024;
export const MAX_FILTER_COUNT = MAX_PROJECTION_LENGTH;

const UINT32_MAX = 0xffff_ffff;
const NATIVE_FILTER_DESCRIPTOR_LENGTH = 4;
const NATIVE_FILTER_EQUALS = 1;
const NATIVE_FILTER_IN = 2;
const NATIVE_FILTER_STARTS_WITH = 3;
const NATIVE_FILTER_REGEX = 4;
const NATIVE_FILTER_NEQ = 5;
const NATIVE_FILTER_NOIN = 6;
const NATIVE_FILTER_ALL = 7;
const NATIVE_FILTER_ANY = 8;
const NATIVE_FILTER_NOT = 9;
export const MAX_REGEX_FILTER_COUNT = 32;
export const MAX_FILTER_PROGRAM_LENGTH = 4_096;
export const MAX_FILTER_NESTING = 128;
const MAX_REGEX_PATTERN_BYTES = 4_096;

export function projectionFilterProgram(
  options: CsvNativeProjectionOptions,
): readonly CsvNativeFilterProgramEntry[] | undefined {
  if (options.equalsFilter !== undefined && options.filters !== undefined) {
    throw new Error('use equalsFilter or filters, not both');
  }
  if (options.equalsFilter !== undefined) {
    return [options.equalsFilter];
  }
  const filters = options.filters;
  if (filters === undefined) {
    return undefined;
  }
  if (!Array.isArray(filters)) {
    throw new TypeError('filters must be an array of predicates');
  }
  if (filters.length === 0) {
    return undefined;
  }
  if (filters.length > MAX_FILTER_COUNT) {
    throw new RangeError(`filter count out of range: ${filters.length}`);
  }
  return filters.length === 1 ? filters : [...filters, { operator: 'all', operandCount: filters.length }];
}

export function encodingCode(encoding: CsvNativeEncoding = 'utf8'): number {
  const normalized = resolveInputEncoding(encoding);
  if (normalized === 'utf8') {
    return 0;
  }
  if (normalized === 'latin1') {
    return 1;
  }
  throw new Error(`unsupported encoding: ${encoding}`);
}

export function delimiterByte(delimiter: string, encoding: 'utf8' | 'latin1'): number {
  if (typeof delimiter !== 'string' || delimiter.length !== 1) {
    throw new Error('delimiter must be one character');
  }
  const byte = delimiter.charCodeAt(0);
  if (byte > (encoding === 'latin1' ? 255 : 127)) {
    throw new RangeError(`delimiter must fit in one ${encoding} byte`);
  }
  return byte;
}

/**
 * Selects the byte encoding used by the native parser or a decoder for the input.
 * The three Latin-1 labels map bytes 0x80–0x9f directly to Unicode control characters.
 */
export function resolveInputEncoding(encoding: string = 'utf8', delimiter?: string): 'utf8' | 'latin1' | TextDecoder {
  if (encoding === 'auto') {
    throw new Error('automatic encoding detection is only supported by file parsing APIs; specify encoding explicitly');
  }
  if (encoding === 'utf8' || encoding === 'utf-8') {
    return 'utf8';
  }
  if (LATIN1_ENCODINGS.has(encoding)) {
    return 'latin1';
  }
  if (typeof encoding !== 'string') {
    throw new TypeError('encoding must be a string');
  }
  const normalizedLabel = encoding.trim().toLowerCase();
  const decoderLabel = normalizedLabel === 'cp949' ? 'windows-949' : encoding as Bun.Encoding;
  let decoder: TextDecoder;
  try {
    // The constructor validates labels supplied by JavaScript and CLI callers.
    decoder = new TextDecoder(decoderLabel);
  } catch (cause) {
    if (cause instanceof RangeError) {
      throw new Error(`unsupported encoding: ${encoding}`, { cause });
    }
    throw cause;
  }
  if (decoder.encoding === 'utf-8') {
    return 'utf8';
  }
  if (decoder.encoding === 'windows-1252' && LATIN1_ENCODINGS.has(normalizedLabel)) {
    return 'latin1';
  }
  if (delimiter !== undefined && delimiter.charCodeAt(0) > 0x7f) {
    throw new Error(`encoding ${decoder.encoding} requires an ASCII delimiter`);
  }
  return decoder;
}

export const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

export function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2];
}

/** Converts a complete buffer to bytes accepted by the native parser. */
export function prepareCsvBufferInput(
  buffer: NodeJS.TypedArray | DataView,
  encoding?: CsvEncoding,
  delimiter?: string,
): PreparedCsvBufferInput {
  const resolved = resolveInputEncoding(encoding, delimiter);
  if (resolved === 'utf8') {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    return { bytes: hasUtf8Bom(bytes) ? bytes.subarray(UTF8_BOM.length) : buffer, parserEncoding: resolved };
  }
  if (resolved === 'latin1') {
    return { bytes: buffer, parserEncoding: resolved };
  }
  return {
    bytes: new TextEncoder().encode(resolved.decode(buffer)),
    parserEncoding: 'utf8',
  };
}

export function normalizeChunk(chunk: NodeJS.TypedArray | DataView): NodeJS.TypedArray | DataView {
  return chunk.byteLength === 0 ? EMPTY_BUFFER : chunk;
}

export function validateChunkSize(chunkSize: number): void {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError('chunkSize must be a positive safe integer');
  }
  if (chunkSize > MAX_CHUNK_SIZE) {
    throw new RangeError('chunkSize must be at most 64 MiB');
  }
}

export function validateCsvDialect({ quote, recordDelimiter }: Pick<CsvParserOptions, 'quote' | 'recordDelimiter'>): void {
  if (quote !== undefined && typeof quote !== 'boolean') {
    throw new TypeError('quote must be a boolean');
  }
  if (recordDelimiter !== undefined && recordDelimiter !== '\n') {
    throw new TypeError('recordDelimiter must be LF');
  }
}

export function normalizeFixedColumnsCount(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0 || value > 0xffff_ffff) {
    throw new RangeError(`${label} out of range: ${value}`);
  }
  return value;
}

/** Reject stale JavaScript options before a requested projection can silently return all fields. */
export function rejectSelectedColumns(options: object): void {
  if ('selectedColumns' in options) {
    throw new TypeError('selectedColumns is unsupported; use columns');
  }
}

export function normalizeColumns(columns: CsvColumns | undefined): Uint32Array {
  if (columns === undefined) {
    return EMPTY_COLUMNS;
  }

  const count = columns.length;
  if (count === 0) {
    return EMPTY_COLUMNS;
  }
  if (count > MAX_PROJECTION_LENGTH) {
    throw new RangeError(`selected column count out of range: ${count}`);
  }

  const normalized = new Uint32Array(count);
  const seen = new Set<number>();
  for (let index = 0; index < count; ++index) {
    const column = columns[index] ?? NaN;
    normalizeColumnIndex(column, 'selected column');
    if (seen.has(column)) {
      throw new RangeError(`selected column repeated: ${column}`);
    }
    seen.add(column);
    normalized[index] = column;
  }
  return normalized;
}

export function normalizeColumnIndex(column: number, label: string): number {
  if (!Number.isInteger(column) || column < 0 || column > MAX_COLUMN_INDEX) {
    throw new RangeError(`${label} out of range: ${column}`);
  }
  return column;
}

export function normalizeFilterColumn(column: number): number {
  return normalizeColumnIndex(column, 'filter column');
}

export function normalizeFilterValue(value: CsvFieldValue): Uint8Array {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
    throw new TypeError('filter value must be a string, Buffer, or Uint8Array');
  }
  return typeof value === 'string' ? Buffer.from(value) : value;
}

type CsvRegexInput = Pick<CsvRegex, 'flags' | 'source'>;

export function normalizeRegex(regex: CsvRegexInput): Uint8Array {
  if (typeof regex !== 'object' || regex === null || typeof regex.source !== 'string' || typeof regex.flags !== 'string') {
    throw new TypeError('regex must be created with csv.re()');
  }

  const unsupportedFlags = regex.flags.replace(/[imsu]/g, '');
  if (unsupportedFlags.length > 0) {
    throw new Error(`unsupported regular expression flags: ${unsupportedFlags}`);
  }
  if (new Set(regex.flags).size !== regex.flags.length) {
    throw new Error(`duplicate regular expression flags: ${regex.flags}`);
  }

  const compatibleSource = convertJavaScriptRegexSource(regex.source, regex.flags.includes('u'));
  const re2Flags = regex.flags.replace('u', '');
  const source = re2Flags.length === 0 ? compatibleSource : `(?${re2Flags}:${compatibleSource})`;
  const encoded = Buffer.from(source);
  if (encoded.byteLength > MAX_REGEX_PATTERN_BYTES) {
    throw new RangeError(`regular expression exceeds ${MAX_REGEX_PATTERN_BYTES} UTF-8 bytes`);
  }
  return encoded.byteLength === 0 ? EMPTY_BUFFER : encoded;
}

export function validateRegex(regex: CsvRegexInput): void {
  const pattern = normalizeRegex(regex);
  const error = native.symbols.csv_regex_validate(pattern, pattern);
  if (error !== null && error.length > 0) {
    throw new SyntaxError(error);
  }
}

function convertJavaScriptRegexSource(source: string, unicode: boolean): string {
  let compatible = '';
  for (let index = 0; index < source.length;) {
    if (source[index] !== '\\') {
      compatible += source[index];
      ++index;
      continue;
    }

    const escapedCharacter = source[index + 1];
    if (escapedCharacter === undefined) {
      compatible += '\\';
      break;
    }
    if (escapedCharacter === '\\') {
      compatible += '\\\\';
      index += 2;
      continue;
    }
    if (escapedCharacter === '/') {
      compatible += '/';
      index += 2;
      continue;
    }
    if (escapedCharacter !== 'u') {
      compatible += `\\${escapedCharacter}`;
      index += 2;
      continue;
    }

    if (source[index + 2] === '{') {
      if (!unicode) {
        compatible += '\\u';
        index += 2;
        continue;
      }
      const close = source.indexOf('}', index + 3);
      const digits = close === -1 ? '' : source.slice(index + 3, close);
      if (!/^[0-9a-fA-F]{1,6}$/.test(digits)) {
        throw new SyntaxError('invalid JavaScript Unicode escape in regular expression');
      }
      const codePoint = Number.parseInt(digits, 16);
      if (codePoint > 0x10_ffff || isSurrogate(codePoint)) {
        throw new SyntaxError('regular expression contains an unsupported Unicode surrogate');
      }
      compatible += `\\x{${codePoint.toString(16)}}`;
      index = close + 1;
      continue;
    }

    const digits = source.slice(index + 2, index + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(digits)) {
      compatible += '\\u';
      index += 2;
      continue;
    }
    let codePoint = Number.parseInt(digits, 16);
    index += 6;
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const lowDigits = source.slice(index + 2, index + 6);
      if (source.slice(index, index + 2) !== '\\u' || !/^[0-9a-fA-F]{4}$/.test(lowDigits)) {
        throw new SyntaxError('regular expression contains an unsupported Unicode surrogate');
      }
      const low = Number.parseInt(lowDigits, 16);
      if (low < 0xdc00 || low > 0xdfff) {
        throw new SyntaxError('regular expression contains an unsupported Unicode surrogate');
      }
      codePoint = 0x1_0000 + ((codePoint - 0xd800) << 10) + low - 0xdc00;
      index += 6;
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      throw new SyntaxError('regular expression contains an unsupported Unicode surrogate');
    }
    compatible += `\\x{${codePoint.toString(16)}}`;
  }
  return compatible;
}

function isSurrogate(codePoint: number): boolean {
  return codePoint >= 0xd800 && codePoint <= 0xdfff;
}

export function normalizeNativeFilters(filters: readonly CsvNativeFilter[] | undefined): {
  descriptors: Uint32Array;
  filterCount: number;
  valuesData: Uint8Array;
  valuesDataLength: number;
  valueOffsets: Uint32Array;
  valueCount: number;
} {
  if (filters === undefined || filters.length === 0) {
    return {
      descriptors: EMPTY_U32,
      filterCount: 0,
      valuesData: EMPTY_BUFFER,
      valuesDataLength: 0,
      valueOffsets: EMPTY_U32,
      valueCount: 0,
    };
  }
  if (filters.length > MAX_FILTER_COUNT) {
    throw new RangeError(`filter count out of range: ${filters.length}`);
  }

  const descriptors = new Uint32Array(filters.length * NATIVE_FILTER_DESCRIPTOR_LENGTH);
  const values: Uint8Array[] = [];
  let valuesDataLength = 0;
  let valueCount = 0;
  let regexFilterCount = 0;

  for (let filterIndex = 0; filterIndex < filters.length; ++filterIndex) {
    const filter = filters[filterIndex];
    if (filter === undefined) {
      throw new TypeError(`filter missing at index ${filterIndex}`);
    }

    const column = normalizeFilterColumn(filter.column);
    let kind: number;
    let filterValues: readonly CsvFieldValue[];
    if ('value' in filter) {
      kind = NATIVE_FILTER_EQUALS;
      filterValues = [filter.value];
    } else if ('values' in filter) {
      kind = NATIVE_FILTER_IN;
      filterValues = filter.values;
      if (filterValues.length === 0) {
        throw new RangeError('filter values must not be empty');
      }
    } else if ('notEquals' in filter) {
      kind = NATIVE_FILTER_NEQ;
      filterValues = [filter.notEquals];
    } else if ('notIn' in filter) {
      kind = NATIVE_FILTER_NOIN;
      filterValues = filter.notIn;
      if (filterValues.length === 0) {
        throw new RangeError('filter values must not be empty');
      }
    } else if ('prefix' in filter) {
      kind = NATIVE_FILTER_STARTS_WITH;
      filterValues = [filter.prefix];
    } else {
      ++regexFilterCount;
      if (regexFilterCount > MAX_REGEX_FILTER_COUNT) {
        throw new RangeError(`regex filter count out of range: ${regexFilterCount}`);
      }
      kind = NATIVE_FILTER_REGEX;
      filterValues = [normalizeRegex(filter.regex)];
    }

    if (filterValues.length > UINT32_MAX - valueCount) {
      throw new RangeError('filter value count exceeds native offset range');
    }

    const descriptorIndex = filterIndex * NATIVE_FILTER_DESCRIPTOR_LENGTH;
    descriptors[descriptorIndex] = kind;
    descriptors[descriptorIndex + 1] = column;
    descriptors[descriptorIndex + 2] = valueCount;
    descriptors[descriptorIndex + 3] = filterValues.length;

    valueCount += filterValues.length;
    for (const filterValue of filterValues) {
      const value = normalizeFilterValue(filterValue);
      if (value.byteLength > UINT32_MAX - valuesDataLength) {
        throw new RangeError('filter values exceed native offset range');
      }
      values.push(value);
      valuesDataLength += value.byteLength;
    }
  }

  const valuesData = valuesDataLength === 0 ? EMPTY_BUFFER : new Uint8Array(valuesDataLength);
  const valueOffsets = new Uint32Array(valueCount + 1);
  let valueIndex = 0;
  let offset = 0;
  for (const value of values) {
    valueOffsets[valueIndex] = offset;
    valuesData.set(value, offset);
    offset += value.byteLength;
    ++valueIndex;
  }
  valueOffsets[valueCount] = offset;

  return {
    descriptors,
    filterCount: filters.length,
    valuesData,
    valuesDataLength,
    valueOffsets,
    valueCount,
  };
}

export function normalizeNativeFilterProgram(program: readonly CsvNativeFilterProgramEntry[]): {
  descriptors: Uint32Array;
  filterCount: number;
  valuesData: Uint8Array;
  valuesDataLength: number;
  valueOffsets: Uint32Array;
  valueCount: number;
} {
  if (!Array.isArray(program)) {
    throw new TypeError('filterProgram must be an array');
  }
  if (program.length === 0) {
    throw new RangeError('filter program must contain at least one predicate');
  }
  if (program.length > MAX_FILTER_PROGRAM_LENGTH) {
    throw new RangeError(`filter program length out of range: ${program.length}`);
  }

  const predicates: CsvNativeFilter[] = [];
  const depths: number[] = [];
  for (let index = 0; index < program.length; ++index) {
    const entry = program[index];
    if (entry === undefined) {
      throw new TypeError(`filter program entry missing at index ${index}`);
    }
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError(`invalid filter program entry at index ${index}`);
    }
    if (!isNativeFilterOperator(entry)) {
      predicates.push(entry);
      depths.push(0);
      continue;
    }

    const { operandCount, operator } = entry;
    if (!Number.isInteger(operandCount) || operandCount < 1) {
      throw new RangeError(`filter ${operator} operand count out of range: ${operandCount}`);
    }
    if (operator === 'not' && operandCount !== 1) {
      throw new RangeError(`filter not operand count must be 1: ${operandCount}`);
    }
    if (operandCount > depths.length) {
      throw new RangeError(`filter ${operator} does not have ${operandCount} operands`);
    }
    const firstOperand = depths.length - operandCount;
    let maxOperandDepth = 0;
    for (let operand = firstOperand; operand < depths.length; ++operand) {
      maxOperandDepth = Math.max(maxOperandDepth, depths[operand] ?? 0);
    }
    if (maxOperandDepth >= MAX_FILTER_NESTING) {
      throw new RangeError(`filter nesting exceeds ${MAX_FILTER_NESTING}`);
    }
    depths.length = firstOperand;
    depths.push(maxOperandDepth + 1);
  }
  if (depths.length !== 1) {
    throw new Error(`filter program leaves ${depths.length} results`);
  }

  const normalized = normalizeNativeFilters(predicates);
  const descriptors = new Uint32Array(program.length * NATIVE_FILTER_DESCRIPTOR_LENGTH);
  let predicateIndex = 0;
  for (let programIndex = 0; programIndex < program.length; ++programIndex) {
    const entry = program[programIndex];
    if (entry === undefined) {
      throw new TypeError(`filter program entry missing at index ${programIndex}`);
    }
    const descriptorIndex = programIndex * NATIVE_FILTER_DESCRIPTOR_LENGTH;
    if (isNativeFilterOperator(entry)) {
      descriptors[descriptorIndex] = nativeFilterOperatorCode(entry.operator);
      descriptors[descriptorIndex + 1] = entry.operandCount;
      continue;
    }

    const predicateDescriptorIndex = predicateIndex * NATIVE_FILTER_DESCRIPTOR_LENGTH;
    descriptors.set(
      normalized.descriptors.subarray(
        predicateDescriptorIndex,
        predicateDescriptorIndex + NATIVE_FILTER_DESCRIPTOR_LENGTH,
      ),
      descriptorIndex,
    );
    ++predicateIndex;
  }

  return {
    ...normalized,
    descriptors,
    filterCount: program.length,
  };
}

function isNativeFilterOperator(entry: CsvNativeFilterProgramEntry): entry is CsvNativeFilterOperator {
  return 'operator' in entry;
}

function nativeFilterOperatorCode(operator: CsvNativeFilterOperator['operator']): number {
  switch (operator) {
    case 'all':
      return NATIVE_FILTER_ALL;
    case 'any':
      return NATIVE_FILTER_ANY;
    case 'not':
      return NATIVE_FILTER_NOT;
    default:
      throw new TypeError(`unknown filter operator: ${String(operator)}`);
  }
}
