import type { NativeCsvRowView } from './batches.js';

/**
 * Text encoding used when CSV fields are decoded into JavaScript strings.
 *
 * Accepts Bun's `TextDecoder` labels and `cp949`, a case-insensitive alias for
 * `windows-949`. The default is `utf8`. The `latin1`, `iso88591`, and `iso-8859-1`
 * spellings retain the parser's native Latin-1 byte mapping.
 */
export type CsvEncoding = Bun.Encoding | `${'c' | 'C'}${'p' | 'P'}949`;

/** File readers accept explicit encoding labels or infer an encoding from the decompressed prefix. */
export type CsvFileEncoding = CsvEncoding | 'auto';

/** Encoding labels that can be passed directly to the native parser. */
export type CsvNativeEncoding =
  | 'unicode-1-1-utf-8'
  | 'unicode11utf8'
  | 'unicode20utf8'
  | 'utf-8'
  | 'utf8'
  | 'x-unicode20utf8'
  | 'latin1'
  | 'iso88591'
  | 'iso-8859-1';

/**
 * Selects one CSV entry from a ZIP archive.
 *
 * Select an exact member path first, or use a glob that matches one file.
 * Use `/` or `!/` to reach a member in a nested ZIP. `'*'` selects the only file after ignoring
 * directories and OS metadata. This includes files in `__MACOSX/` or
 * `.AppleDouble/` directories, `._*` files, and the case-insensitive filenames
 * `.DS_Store`, `Thumbs.db`, `ehthumbs.db`, `ehthumbs_vista.db`, and `desktop.ini`.
 */
export interface CsvZipCompression {
  /** ZIP is the selected container format. */
  readonly format: 'zip';
  /** Exact path, nested path, unique glob, or `'*'` for automatic single-file selection. */
  readonly entry: string;
  /**
   * Maximum allowed decompressed-to-compressed byte ratio for each entry opened.
   *
   * Must be a positive integer no greater than `4_294_967_295`. The default is
   * `1000`; lower values tighten protection against highly compressed entries.
   */
  readonly maxCompressionRatio?: number;
  /**
   * Maximum decompressed bytes accepted from each entry opened.
   *
   * Must be a positive safe integer. The default is 64 GiB.
   */
  readonly maxDecompressedBytes?: number;
}

/**
 * Compression accepted for file input.
 *
 * The default, `'auto'`, detects compression, reads recognized text files
 * directly, and selects the only ZIP data file after ignoring directories and
 * OS metadata. ZIP input requires a regular file. Use `'none'` to read raw bytes.
 * A ZIP object selects an exact entry or custom ZIP limits. Byte-offset sharding
 * requires an uncompressed file.
 */
export type CsvCompression = Bun.CompressionFormat | 'auto' | 'none' | CsvZipCompression;

/**
 * Field delimiter used by the CSV parser.
 *
 * The default, `'auto'`, probes the input for a stable common delimiter.
 * An explicit delimiter must be a single byte in the parser encoding.
 */
export type CsvDelimiter =
  | 'auto'
  | ','
  | ';'
  | '\t'
  | '|'
  | ':'
  | '^'
  | '~'
  | '@'
  | (string & {});

/** A materialized CSV row, with one decoded string per field. */
export type CsvRow = string[];

/**
 * Zero-based physical CSV column indexes.
 *
 * Projections may contain at most 2024 unique indexes. The array is readonly
 * in the public type because each operation captures its configuration at
 * invocation time, before asynchronous iteration begins.
 */
export type CsvColumns = readonly number[];

/** A field operand accepted by native filters: text or raw field bytes. */
export type CsvFieldValue = string | Buffer | Uint8Array;

declare const csvRegexBrand: unique symbol;
declare const csvFilterBrand: unique symbol;
declare const csvTransformBrand: unique symbol;

/** Field operations use Unicode 15.1 data and run in declaration order. */
export interface CsvTransformMethods<TResult = CsvTransform> {
  /** Remove Unicode White_Space from both ends. */
  readonly trim: () => TResult;
  /** Apply full, locale-independent Unicode uppercase mapping. */
  readonly upper: () => TResult;
  /** Apply full, locale-independent Unicode lowercase mapping. */
  readonly lower: () => TResult;
  /** Canonically decompose, remove every character with the Unicode 17.0 Diacritic property, and recompose to NFC. */
  readonly unaccent: () => TResult;
  /** Replace every non-overlapping match. String operands are literal with a string search. Regex replacements accept $1–$99, $<name>, $& and $$. */
  readonly replace: (search: string | RegExp, replacement: string) => TResult;
  /** Replace an exact field value once. Unknown keys emit defaultValue when supplied, or the input value otherwise. */
  readonly map: (values: ReadonlyMap<string, string> | Readonly<Record<string, string>>, defaultValue?: string) => TResult;
  /** Format a calendar date. Invalid input emits defaultValue, which defaults to an empty string. */
  readonly date: (format: 'YYYY-MM-DD' | 'DD-MM-YYYY' | 'DD/MM/YYYY', defaultValue?: string) => TResult;
}

/** A reusable sequence of field operations built with csv.transform(). */
export interface CsvTransformChain extends CsvTransformMethods<CsvTransformChain> {
  /** Apply these steps to the given zero-based physical input columns. */
  readonly on: (first: number, ...rest: readonly number[]) => CsvTransform;
}

/** An immutable chain bound to the columns that receive its output. */
export interface CsvTransform extends CsvTransformMethods {
  readonly [csvTransformBrand]: true;
  /** Reuse these steps on a new set of physical columns. */
  readonly on: CsvTransformChain['on'];
}

/** A zero-based input column with methods for building filters and transforms. */
export interface CsvColumn extends CsvFilterColumn, CsvTransformMethods {}

/** Field transforms to apply while producing parsed rows or field batches. */
export interface CsvTransformOptions {
  /** Apply one chain per physical column to present, selected fields after filtering. */
  readonly transform?: readonly CsvTransform[] | undefined;
}

/**
 * Validated regular-expression metadata created by `csv.re()`.
 *
 * This branded type intentionally cannot be constructed by an object literal;
 * use the factory so the pattern and flags are checked before parsing starts.
 */
export interface CsvRegex {
  /** Pattern source after JavaScript regular-expression parsing. */
  readonly source: string;
  /** Supported flags (`i`, `m`, `s`, and `u`). */
  readonly flags: string;
  readonly [csvRegexBrand]: true;
}

/**
 * Opaque immutable predicate created by the CSV filter factories.
 *
 * Pass filters through the `where` option or combine them with `csv.all()`,
 * `csv.any()`, and `csv.not()`. Object-literal predicates are not accepted.
 */
export interface CsvFilter {
  readonly [csvFilterBrand]: true;
}

/**
 * Reusable condition builder for one zero-based physical CSV column.
 *
 * Each method returns a complete immutable `CsvFilter`; the builder itself can
 * be retained and used to create several predicates for the same column.
 */
export interface CsvFilterColumn {
  /**
   * Match fields equal to `value`. A missing field does not match.
   *
   * Binary operands are copied when the filter is created.
   *
   * @param value - Text or bytes that must equal the field.
   * @returns An immutable equality filter for this column.
   * @throws {TypeError} If `value` is not a string, `Buffer`, or `Uint8Array` at runtime.
   */
  readonly equals: (value: CsvFieldValue) => CsvFilter;
  /**
   * Match fields different from `value`. A missing field does not match.
   *
   * Binary operands are copied when the filter is created.
   *
   * @param value - Text or bytes that must differ from the field.
   * @returns An immutable inequality filter for this column.
   * @throws {TypeError} If `value` is not a string, `Buffer`, or `Uint8Array` at runtime.
   */
  readonly doesNotEqual: (value: CsvFieldValue) => CsvFilter;
  /**
   * Match fields whose value is one of `values`.
   *
   * The array and all binary operands are copied when the filter is created.
   *
   * @param values - Non-empty set of text or byte values to match.
   * @returns An immutable membership filter for this column.
   * @throws {TypeError} If `values` or one of its members has an invalid runtime type.
   * @throws {RangeError} If `values` is empty.
   */
  readonly isOneOf: (values: readonly CsvFieldValue[]) => CsvFilter;
  /**
   * Match fields whose value is none of `values`. A missing field does not match.
   *
   * The array and all binary operands are copied when the filter is created.
   *
   * @param values - Non-empty set of text or byte values to exclude.
   * @returns An immutable negative-membership filter for this column.
   * @throws {TypeError} If `values` or one of its members has an invalid runtime type.
   * @throws {RangeError} If `values` is empty.
   */
  readonly isNoneOf: (values: readonly CsvFieldValue[]) => CsvFilter;
  /**
   * Match fields beginning with `prefix`.
   *
   * Binary operands are copied when the filter is created.
   *
   * @param prefix - Text or bytes that must occur at the start of the field.
   * @returns An immutable prefix filter for this column.
   * @throws {TypeError} If `prefix` is not a string, `Buffer`, or `Uint8Array` at runtime.
   */
  readonly startsWith: (prefix: CsvFieldValue) => CsvFilter;
  /**
   * Match fields searched by the validated RE2-compatible `pattern`.
   *
   * The pattern is copied and validated immediately. Supported flags are `i`,
   * `m`, `s`, and `u`; global, indices, sticky, and `v` flags are rejected.
   * RE2 lookaround and backreferences are unsupported.
   *
   * @param pattern - JavaScript regular expression to validate and use for matching.
   * @returns An immutable regular-expression filter for this column.
   * @throws {TypeError} If `pattern` is not a `RegExp` at runtime.
   * @throws {Error} If the flags are unsupported.
   * @throws {SyntaxError} If the pattern is invalid for the native RE2 engine.
   * @throws {RangeError} If the UTF-8 pattern exceeds 4096 bytes.
   */
  readonly hasMatch: (pattern: RegExp) => CsvFilter;
}

/**
 * Half-open byte range into a batch's backing data (`[start, end)`).
 *
 * The offsets are safe JavaScript numbers validated against the backing data;
 * use them with `dataView().subarray(start, end)` when reading a batch view.
 */
export interface CsvFieldRange {
  /** Inclusive start byte offset. */
  start: number;
  /** Exclusive end byte offset. */
  end: number;
}

/**
 * Inclusive byte range containing complete records from an uncompressed CSV file.
 */
export interface CsvShard {
  /** Inclusive start byte offset in the file. */
  start: number;
  /** Inclusive end byte offset in the file. */
  end: number;
}

interface CsvRowSelectionOptions {
  /**
   * Number of initial input records to skip before filtering. Defaults to zero.
   * The count includes headers and empty records, even with `headers: true` or `skipEmptyLines: true`.
   * Use a non-negative safe integer.
   */
  readonly skipRows?: number;
  /** Ignore empty records. Whitespace-only records and quoted empty fields are kept. Defaults to false. */
  readonly skipEmptyLines?: boolean;
  /** Maximum number of matching rows to emit or count across the input. Defaults to unlimited. Use a non-negative safe integer. */
  readonly limit?: number;
}

/** CSV quoting and record terminator settings. */
export interface CsvDialectOptions {
  /** Treat double quotes as literal data when false. Defaults to true, which strict validation requires. */
  readonly quote?: boolean;
  /** End records at LF outside quotes and retain CR as data. The default recognizes CRLF, LF, and CR. */
  readonly recordDelimiter?: '\n';
}

interface CsvInputProjection {
  /** Zero-based input column indexes to emit when reading rows, in the requested order. Defaults to all columns. */
  readonly columns?: CsvColumns;
}

/**
 * Parser configuration shared by in-memory parsing and file APIs.
 *
 * Options are readonly and are captured at operation invocation time, before
 * asynchronous iteration begins. Start a new operation to apply changed arrays
 * or values.
 *
 * @typeParam TEncoding - Defaults to the native parser's labels. File and buffer
 * parsing accept the full {@link CsvEncoding} set.
 */
export interface CsvParserOptions<TEncoding extends CsvFileEncoding = CsvNativeEncoding>
  extends CsvRowSelectionOptions, CsvDialectOptions, CsvInputProjection {
  /** Maximum parser-input bytes per record, including quotes and field separators and excluding the record terminator. */
  readonly maxRecordBytes?: number;
  /** Input field encoding used when decoding bytes into JavaScript strings. Defaults to `'utf8'`. */
  readonly encoding?: TEncoding;
  /** Field separator. Defaults to `'auto'`. */
  readonly delimiter?: CsvDelimiter;
  /** Require exactly this many fields per row; malformed rows fail instead of being padded or truncated. */
  readonly fixedColumns?: number;
  /** Enable RFC-style quote and schema validation. Defaults to `false`. */
  readonly strict?: boolean;
  /** Expected first-row field values, checked in strict mode. */
  readonly expectedHeaders?: readonly string[];
  /** Require a first row when strict schema validation is enabled. */
  readonly requireHeader?: boolean;
  /** Minimum number of data rows after the header as a non-negative safe integer, checked in strict mode. */
  readonly minDataRows?: number;
}

/** A filesystem path or a single-pass source of CSV bytes, including a Web ReadableStream. */
export type CsvInput = string | AsyncIterable<Uint8Array>;

/**
 * File input options, including parser settings and stream controls.
 *
 * Compression is streamed into the parser and does not load the complete file
 * into memory. Byte-offset sharding requires an uncompressed file.
 */
export interface CsvFileOptions extends CsvParserOptions<CsvFileEncoding> {
  /** Defaults to `'auto'`, probing up to 64 KiB after decompression, independently of the delimiter. */
  readonly encoding?: CsvFileEncoding;
  /** Read-stream chunk size from 1 byte through 64 MiB. Defaults to 1 MiB. */
  readonly chunkSize?: number;
  /** Compression format or ZIP entry selection. Defaults to `'auto'`; `'none'` skips detection. */
  readonly compression?: CsvCompression;
}

/**
 * File options accepted by byte-offset sharding helpers.
 *
 * Only the field delimiter and input encoding affect the boundary scan. The
 * other file parser options can be reused when reading the resulting ranges.
 */
export type CsvShardingOptions =
  & Omit<
    CsvFileOptions,
    'compression' | 'delimiter' | 'encoding' | 'maxRecordBytes' | keyof CsvRowSelectionOptions | keyof CsvDialectOptions
  >
  & {
    /** Compression is unsupported for byte-offset sharding. */
    readonly compression?: never;
    /** Field separator for the boundary scan. Defaults to `'auto'`. */
    readonly delimiter?: CsvDelimiter;
    /** Sharding scans raw file bytes and supports native encodings only. */
    readonly encoding?: CsvNativeEncoding;
  };

interface CsvPhysicalFilter {
  /** Zero-based physical column to inspect. */
  readonly column: number;
}

/** Native equality predicate used by projection and count fast paths. */
export interface CsvEqualsFilter extends CsvPhysicalFilter {
  /** Field bytes or text that must equal the input field. */
  readonly value: CsvFieldValue;
}

/** Native membership predicate used by projection and count fast paths. */
export interface CsvInFilter extends CsvPhysicalFilter {
  /** Values for which the input field matches. */
  readonly values: readonly CsvFieldValue[];
}

/** Native inequality predicate used by projection and count fast paths. */
export interface CsvNotEqualsFilter extends CsvPhysicalFilter {
  /** Field bytes or text that must differ from the input field. */
  readonly notEquals: CsvFieldValue;
}

/** Native negative-membership predicate used by projection and count fast paths. */
export interface CsvNotInFilter extends CsvPhysicalFilter {
  /** Values that the input field must not match. */
  readonly notIn: readonly CsvFieldValue[];
}

/** Native prefix predicate used by projection and count fast paths. */
export interface CsvStartsWithFilter extends CsvPhysicalFilter {
  /** Field bytes or text that must occur at the start of the input field. */
  readonly prefix: CsvFieldValue;
}

/** Native regular-expression predicate used by projection and count fast paths. */
export interface CsvRegexFilter extends CsvPhysicalFilter {
  /** Validated pattern created by `csv.re()`. */
  readonly regex: CsvRegex;
}

/**
 * Native predicate shape accepted by low-level projection options.
 *
 * High-level row and count APIs normally use the opaque `CsvFilter` returned by
 * the filter factories instead. High-level options copy operands at invocation
 * time. The manual parser captures its operands at construction.
 */
export type CsvNativeFilter =
  | CsvEqualsFilter
  | CsvInFilter
  | CsvNotInFilter
  | CsvNotEqualsFilter
  | CsvRegexFilter
  | CsvStartsWithFilter;

/**
 * Native projection and predicate configuration used by low-level parser APIs.
 *
 * `equalsFilter` and `filters` are mutually exclusive. When `filters` contains
 * several entries, the native path combines them with an AND operation.
 */
export interface CsvNativeProjectionOptions extends CsvInputProjection {
  /** One equality predicate on a physical column. */
  readonly equalsFilter?: CsvEqualsFilter;
  /** Native predicates combined for the operation. */
  readonly filters?: readonly CsvNativeFilter[];
}

/**
 * Boolean operation in a postfix filter program accepted by `NativeCsvParser`.
 *
 * Predicates push results onto a stack. An operator consumes the most recent
 * results and pushes one combined result. Missing columns produce an unknown
 * result, which remains unknown under `not` and does not select a row by itself.
 */
export interface CsvNativeFilterOperator {
  /** Number of preceding stack results to consume; positive, and exactly one for `not`. */
  readonly operandCount: number;
  /** Combine operands with AND, OR, or unary negation. */
  readonly operator: 'all' | 'any' | 'not';
}

/**
 * Predicate or boolean operator in a low-level postfix filter program.
 *
 * Place predicates before the operators that consume them. A complete program
 * must leave exactly one result on the stack and contain at most 4096 entries.
 * A filter branch can contain up to 128 nested Boolean operators.
 * Most applications can use `csv.column()` and its boolean combinators instead.
 */
export type CsvNativeFilterProgramEntry = CsvNativeFilter | CsvNativeFilterOperator;

/** Projection and filter settings captured when a manual parser is constructed. */
export interface NativeCsvParserOptions extends CsvParserOptions, CsvNativeProjectionOptions, CsvTransformOptions {
  /** Postfix Boolean program. Supply only one of `filterProgram`, `filters`, or `equalsFilter`. */
  readonly filterProgram?: readonly CsvNativeFilterProgramEntry[];
}

/** Common file options for the high-level `csv` API. */
export interface CsvApiFileOptions extends CsvFileOptions {
  /** Opaque filter created by `csv.column()`, `csv.all()`, `csv.any()`, or `csv.not()`. */
  readonly where?: CsvFilter;
}

type CsvIndexedProjection<TColumns extends CsvColumns | undefined> = {
  /** Zero-based physical column indexes to emit, in the requested output order. Defaults to all columns. */
  readonly columns?: TColumns;
};

/** Retains the literal input indexes and their order for projected row types. */
export interface CsvColumnSelection<TColumns extends CsvColumns | undefined> extends CsvIndexedProjection<TColumns> {}

type CsvRequiredIndexedProjection<TColumns extends CsvColumns> = {
  /** Zero-based physical column indexes to emit, in the requested output order. */
  readonly columns: TColumns;
};

interface CsvIndexedFilterOptions {
  /** Filter records using predicates on the physical input columns. */
  readonly where?: CsvFilter | undefined;
}

/** Record selection and validation shared by buffer and file operations. */
interface CsvOperationOptions extends CsvRowSelectionOptions {
  /** Maximum bytes in a logical record after transcoding, excluding its record terminator. */
  readonly maxRecordBytes?: number;
  /** Field separator. Defaults to `'auto'`. */
  readonly delimiter?: CsvDelimiter;
  /** Require exactly this many fields per row; malformed rows fail instead of being padded or truncated. */
  readonly fixedColumns?: number;
  /** Expected first-row field values, checked in strict mode. */
  readonly expectedHeaders?: readonly string[];
  /** Require a first row when strict schema validation is enabled. */
  readonly requireHeader?: boolean;
  /** Minimum number of data rows after the header as a non-negative safe integer, checked in strict mode. */
  readonly minDataRows?: number;
  /** Read-stream chunk size from 1 byte through 64 MiB for file and stream operations. Defaults to 1 MiB. */
  readonly chunkSize?: number;
}

interface CsvCompressionOptions {
  /** Compression format or ZIP entry selection. Defaults to `'auto'`; `'none'` skips detection. */
  readonly compression?: CsvCompression;
}

/** File operations support encoding detection and streamed decompression. */
interface CsvFileOperationOptions extends CsvOperationOptions, CsvCompressionOptions {
  /** Defaults to `'auto'`, probing up to 64 KiB after decompression, independently of the delimiter. */
  readonly encoding?: CsvFileEncoding;
}

interface CsvNonStrictOperationOptions {
  /** Enable strict quote and width validation. Defaults to false. */
  readonly strict?: false | undefined;
}

interface CsvStrictOperationOptions {
  /** Validate physical records before filtering or projection. */
  readonly strict: true;
  /** Strict validation requires double quotes to be interpreted as CSV quoting. */
  readonly quote?: true;
  /** Strict validation uses the default record delimiters CRLF, LF, and CR. */
  readonly recordDelimiter?: undefined;
}

/** Dialect choices as constrained by strict validation. */
export type CsvOperationDialect = (CsvNonStrictOperationOptions & CsvDialectOptions) | CsvStrictOperationOptions;

// Direct readonly property declarations retain their docs in both TypeScript language servers.
type CsvValidationOptions<TOptions> = TOptions & CsvOperationDialect;

type CsvParseBaseOptions =
  & CsvOperationOptions
  & CsvIndexedFilterOptions
  & CsvTransformOptions
  & {
    /** Input field encoding used when decoding bytes into JavaScript strings. Defaults to `'utf8'`. */
    readonly encoding?: CsvEncoding;
  };

/** Options for parsing an in-memory buffer into materialized rows. */
export type CsvParseOptions<TColumns extends CsvColumns | undefined = undefined> = CsvValidationOptions<
  CsvParseBaseOptions & CsvIndexedProjection<TColumns>
>;

/** Buffer options that guarantee the specified projection for every returned record. */
export type CsvProjectedParseOptions<TColumns extends CsvColumns> = CsvValidationOptions<
  CsvParseBaseOptions & CsvRequiredIndexedProjection<TColumns>
>;

interface CsvIndexedHeaderOptions {
  /** Set `headers` to `true` to read the input header, or supply names to address columns by name. */
  readonly headers?: undefined;
}

/** Indexed row options shared by the projected and unprojected overloads. */
export type CsvIndexedRowsBaseOptions =
  & CsvFileOperationOptions
  & CsvTransformOptions
  & CsvIndexedFilterOptions
  & CsvIndexedHeaderOptions
  & {
    /** Emit array rows. Object rows require `headers` and `mapped: true`. */
    readonly mapped?: false;
    /** Refill the batch and its row arrays across iterations. Copy any row you want to keep. Defaults to false. */
    readonly reuseArrays?: boolean;
    /** Maximum owned rows per yield, independent of `chunkSize`. Use a positive safe integer with `reuseArrays` disabled. */
    readonly maxBatchRows?: number;
  };

/** Options for streaming materialized rows in file order. */
export type CsvRowsOptions<TColumns extends CsvColumns | undefined = undefined> = CsvValidationOptions<
  CsvIndexedRowsBaseOptions & CsvIndexedProjection<TColumns>
>;

/** Row options that guarantee the specified projection for every emitted record. */
export type CsvProjectedRowsOptions<TColumns extends CsvColumns> = CsvValidationOptions<
  CsvIndexedRowsBaseOptions & CsvRequiredIndexedProjection<TColumns>
>;

/** Resolve a header name to a builder for filters and transforms on its physical column. */
export type CsvHeaderColumn<TName extends string = string> = (name: TName) => CsvColumn;

/** Read column names from the input header or supply names in physical input order. */
export type CsvHeaderSource = true | readonly string[];

/** Names known at compile time, or any string when the names come from the input. */
export type CsvHeaderName<THeaders extends CsvHeaderSource> = THeaders extends readonly string[] ? THeaders[number] : string;

type CsvNamedFilterOptions<THeaders extends CsvHeaderSource> = {
  /**
   * Read and consume the first record with `true`, or the first nonempty record with `skipEmptyLines`.
   * Supply an array of unique names in physical input order to assign names without consuming a record.
   */
  readonly headers: THeaders;
  /** A filter or a callback that builds a filter using input header names. */
  readonly where?: CsvFilter | ((column: CsvHeaderColumn<NoInfer<CsvHeaderName<THeaders>>>) => CsvFilter) | undefined;
};

type CsvNamedRowsCoreOptions<THeaders extends CsvHeaderSource, TMapped extends boolean | undefined> =
  & CsvFileOperationOptions
  & CsvNamedFilterOptions<THeaders>
  & {
    /** Transform chains or a callback that builds chains using input header names. */
    readonly transform?:
      | readonly CsvTransform[]
      | ((column: CsvHeaderColumn<NoInfer<CsvHeaderName<THeaders>>>) => readonly CsvTransform[])
      | undefined;
    /** Refill batches and rows in array mode. Copy rows that need to outlive the current batch. Defaults to false. */
    readonly reuseArrays?: TMapped extends true ? false : boolean;
    /** Maximum owned rows per yield, independent of `chunkSize`. Use a positive safe integer with `reuseArrays` disabled. */
    readonly maxBatchRows?: number;
  };

type CsvNamedColumns<TColumns> = {
  /** Unique header names to emit, in the requested output order. Defaults to all columns. */
  readonly columns?: TColumns;
};

type CsvRequiredNamedColumns<TColumns> = {
  /** Unique header names to emit, in the requested output order. */
  readonly columns: TColumns;
};

type CsvMappedOutput<TMapped> = {
  /** Emit fresh objects keyed by the selected header names. Defaults to array rows. */
  readonly mapped?: TMapped;
};

type CsvRequiredMappedOutput<TMapped> = {
  /** Emit fresh objects keyed by the selected header names when true. */
  readonly mapped: TMapped;
};

/** Named row options shared by the array and object output overloads. */
export type CsvNamedRowsBaseOptions<
  THeaders extends CsvHeaderSource,
  TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined,
  TMapped extends boolean | undefined,
> = CsvNamedRowsCoreOptions<THeaders, TMapped> & CsvNamedColumns<TColumns> & CsvMappedOutput<TMapped>;

/** Stream rows with names from the file header or from the caller. */
export type CsvNamedRowsOptions<
  THeaders extends CsvHeaderSource = readonly string[],
  TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined = readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined,
  TMapped extends boolean | undefined = boolean | undefined,
> = CsvValidationOptions<CsvNamedRowsBaseOptions<THeaders, TColumns, TMapped>>;

/** Named row options with an explicit projection, output shape, or both. */
export type CsvRequiredNamedRowsOptions<
  THeaders extends CsvHeaderSource,
  TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined,
  TMapped extends boolean | undefined,
  TRequired extends 'columns' | 'mapped',
> = CsvValidationOptions<
  & CsvNamedRowsCoreOptions<THeaders, TMapped>
  & ('columns' extends TRequired ? CsvRequiredNamedColumns<TColumns> : CsvNamedColumns<TColumns>)
  & ('mapped' extends TRequired ? CsvRequiredMappedOutput<TMapped> : CsvMappedOutput<TMapped>)
>;

/** Batches of parsed fields, optionally projected after validation of the source row. */
export type CsvBatchesOptions =
  & CsvTransformOptions
  & {
    /** Return parsed field batches. This is the default output. */
    readonly output?: 'fields';
  }
  & CsvValidationOptions<CsvFileOperationOptions & CsvIndexedProjection<CsvColumns | undefined> & CsvIndexedFilterOptions>;

/** Batches of original decompressed records using the literal LF dialect. */
export type CsvRawRecordBatchesOptions =
  & CsvOperationOptions
  & CsvCompressionOptions
  & CsvIndexedFilterOptions
  & CsvNonStrictOperationOptions
  & {
    /** Return original decompressed record bytes. Requires `quote: false` and `recordDelimiter: '\n'`. */
    readonly output: 'raw-records';
    /** Interpret double quotes as ordinary bytes for raw-record output. */
    readonly quote: false;
    /** Terminate raw records at LF and retain any CR as data. */
    readonly recordDelimiter: '\n';
    /** Raw-record batches contain complete records. Use parsed field output to select columns. */
    readonly columns?: undefined;
    /** Encoding for filter comparisons. Defaults to UTF-8. Output bytes are unchanged. */
    readonly encoding?: CsvNativeEncoding;
    /** For field transforms, use parsed field output instead. */
    readonly transform?: undefined;
  };

/** Indexed count options before dialect validation. */
export type CsvCountBaseOptions = CsvCountOperationOptions & CsvIndexedFilterOptions & CsvIndexedHeaderOptions;

type CsvCountOperationOptions =
  & CsvFileOperationOptions
  & {
    /** Optional input column indexes to validate. Counting always uses the original records. */
    readonly columns?: CsvColumns | undefined;
  };

/** Options for counting with zero-based column indexes. */
export type CsvCountOptions = CsvValidationOptions<CsvCountBaseOptions>;

/** Options shared by counts with caller-supplied names or a header read from input. */
export type CsvNamedCountBaseOptions<THeaders extends CsvHeaderSource> =
  & CsvCountOperationOptions
  & CsvNamedFilterOptions<THeaders>;

/** Count records using optional predicates addressed by header name. */
export type CsvNamedCountOptions<THeaders extends CsvHeaderSource = CsvHeaderSource> = CsvValidationOptions<
  CsvNamedCountBaseOptions<THeaders>
>;

/**
 * Materialized row type inferred from a literal projection tuple.
 *
 * For example, `CsvProjectedRow<readonly [0, 2]>` is a two-element mutable
 * string tuple. Without a projection tuple the result is the variable-length
 * `CsvRow` shape.
 */
export type CsvProjectedRow<TColumns extends CsvColumns | readonly string[] | undefined> = TColumns extends readonly unknown[]
  ? { -readonly [Index in keyof TColumns]: string; }
  : CsvRow;

/** Materialized object row. A runtime list of names cannot guarantee a particular key. */
export type CsvMappedRow<TKeys extends readonly string[] = readonly string[]> = number extends TKeys['length']
  ? Partial<Record<TKeys[number], string>>
  : Record<TKeys[number], string>;

/** A homogeneous batch of array or object rows with the requested projection. */
export type CsvNamedRowsBatch<
  THeaders extends CsvHeaderSource,
  TColumns extends readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined,
  TMapped extends boolean | undefined,
> = TMapped extends true
  ? CsvMappedRow<TColumns extends readonly string[] ? TColumns : THeaders extends readonly string[] ? THeaders : readonly string[]>[]
  : CsvProjectedRow<TColumns>[];

/**
 * Synchronous callback invoked by `NativeCsvBatch.forEachRow()`.
 *
 * The same native row-view object is moved to each row in sequence; copy any
 * values needed after the callback returns.
 *
 * @param row - Reusable view positioned at `rowIndex`.
 * @param rowIndex - Zero-based row index within the batch.
 */
export type NativeCsvRowCallback = (row: NativeCsvRowView, rowIndex: number) => void;

/**
 * Receives the byte range for one field in a columnar batch.
 *
 * `start` is inclusive and `end` is exclusive; both offsets address the batch's
 * `data()` buffer. Rows that do not contain the requested column are skipped.
 */
export type CsvColumnRangeCallback = (rowIndex: number, start: number, end: number) => void;

/**
 * Receives raw bytes for one field in a columnar batch.
 *
 * The `Uint8Array` may alias the batch backing storage and should be copied if
 * it must outlive the callback or batch.
 */
export type CsvColumnBytesCallback = (rowIndex: number, bytes: Uint8Array) => void;

/**
 * Receives ranges for several columns in one row without allocating per-field
 * objects.
 *
 * `ranges` contains `[start, end]` pairs in the same order as `columns`, with
 * `[-1, -1]` for a missing field. The range values address `data`; the typed
 * array and buffer are reused for each row.
 */
export type CsvScanColumnsCallback = (rowIndex: number, ranges: Float64Array, data: Buffer) => void;
