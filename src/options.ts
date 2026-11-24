import type {
  CsvColumns,
  CsvColumnSelection,
  CsvCountBaseOptions,
  CsvCountOptions,
  CsvDialectOptions,
  CsvHeaderName,
  CsvHeaderSource,
  CsvIndexedRowsBaseOptions,
  CsvNamedCountBaseOptions,
  CsvNamedRowsBaseOptions,
  CsvOperationDialect,
  CsvParserOptions,
  CsvRowsOptions,
} from './types.js';

type OptionKeys<TOptions> = TOptions extends unknown ? keyof TOptions : never;
type InvalidDialectKey<TOptions> = TOptions extends unknown
  ? Pick<TOptions, keyof TOptions & keyof CsvOperationDialect> extends CsvOperationDialect ? never : 'strict'
  : never;

// A single contextual shape supplies hover docs while the dialect check validates each inferred branch.
type DefinedOptions<TOptions, TBase> =
  & TOptions
  & TBase
  & CsvDialectOptions
  & Pick<CsvParserOptions, 'strict'>
  & Record<Exclude<OptionKeys<TOptions>, keyof TBase | keyof CsvOperationDialect>, never>
  & Record<InvalidDialectKey<TOptions>, never>;

/**
 * Check named options for `csv.rows()` and preserve literal projections and object keys.
 *
 * Use this identity helper when options are declared separately from the call site.
 * Each parsing operation snapshots option values at invocation.
 *
 * @typeParam THeaders - Names supplied by the caller, or `true` to read them from input.
 * @typeParam TMapped - Whether to emit objects keyed by header name.
 * @typeParam TOptions - The complete rows option object to preserve.
 * @param options - Type-checked rows options.
 * @returns The same options object, with its literal type preserved.
 *
 * @example
 * ```ts
 * const options = defineRowsOptions({ headers: true, columns: ['name'], mapped: true });
 * for await (const rows of csv.rows('data.csv', options)) {
 *   const firstName = rows[0]?.name;
 * }
 * ```
 */
export function defineRowsOptions<
  const THeaders extends CsvHeaderSource,
  const TMapped extends boolean | undefined,
  const TOptions extends object,
>(
  options: DefinedOptions<TOptions, CsvNamedRowsBaseOptions<THeaders, readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined, TMapped>>,
): TOptions;
/**
 * Check indexed options for `csv.rows()` and return the same object with literal column indexes preserved.
 * @param options - Options for streaming array rows using zero-based column indexes.
 */
export function defineRowsOptions<
  const TColumns extends CsvColumns | undefined,
  const TOptions extends CsvRowsOptions<TColumns>,
>(options: DefinedOptions<TOptions, CsvIndexedRowsBaseOptions & CsvColumnSelection<TColumns>>): TOptions;
export function defineRowsOptions(options: object): object {
  return options;
}

/**
 * Check named options for `csv.count()` and preserve literal header names.
 *
 * The helper checks counting, filtering, and validation options and returns the original object.
 *
 * @typeParam THeaders - Names supplied by the caller, or `true` to read them from input.
 * @typeParam TOptions - The complete count option object to preserve.
 * @param options - Type-checked count options.
 * @returns The same options object, with its literal type preserved.
 */
export function defineCountOptions<const THeaders extends CsvHeaderSource, const TOptions extends object>(
  options: DefinedOptions<TOptions, CsvNamedCountBaseOptions<THeaders>>,
): TOptions;
/**
 * Check indexed options for `csv.count()` and return the same object with its literal type preserved.
 * @param options - Count options with predicates on zero-based input columns.
 */
export function defineCountOptions<const TOptions extends CsvCountOptions>(
  options: DefinedOptions<TOptions, CsvCountBaseOptions>,
): TOptions;
export function defineCountOptions(options: object): object {
  return options;
}
