import type {
  CsvColumns,
  CsvCountOptions,
  CsvHeaderName,
  CsvHeaderSource,
  CsvNamedCountOptions,
  CsvNamedRowsOptions,
  CsvRowsOptions,
} from './types.js';

type OptionKeys<TOptions> = TOptions extends unknown ? keyof TOptions : never;
type UnknownOptionKeys<TOptions, TShape> = Exclude<OptionKeys<TOptions>, keyof TShape>;

/**
 * Preserve literal column inference for `csv.rows()` options.
 *
 * This identity helper is useful when options are declared separately from the call site. It
 * checks indexed and named projections and strict validation options while retaining tuple literals
 * for projected arrays and object keys. Each operation snapshots caller-owned option values when invoked.
 *
 * @typeParam TColumns - Literal selected column indexes, when supplied.
 * @typeParam TOptions - The complete rows option object to preserve.
 * @param options - Type-checked rows options.
 * @returns The same options object, with its literal type preserved.
 *
 * @example
 * ```ts
 * const options = defineRowsOptions({ columns: [0, 2] as const });
 * for await (const rows of csv.rows('data.csv', options)) {
 *   const firstField = rows[0]?.[0];
 * }
 * ```
 */
export function defineRowsOptions<
  const THeaders extends CsvHeaderSource,
  const TMapped extends boolean | undefined,
  const TOptions extends object,
>(
  options:
    & TOptions
    & CsvNamedRowsOptions<THeaders, readonly NoInfer<CsvHeaderName<THeaders>>[] | undefined, TMapped>
    & Record<UnknownOptionKeys<TOptions, CsvNamedRowsOptions<CsvHeaderSource>>, never>,
): TOptions;
export function defineRowsOptions<
  const TColumns extends CsvColumns | undefined,
  const TOptions extends CsvRowsOptions<TColumns>,
>(options: TOptions & Record<UnknownOptionKeys<TOptions, CsvRowsOptions<TColumns>>, never>): TOptions;
export function defineRowsOptions(options: object): object {
  return options;
}

/**
 * Preserve literal inference for `csv.count()` options.
 *
 * The helper checks counting, filtering, and validation options and returns the original object.
 *
 * @typeParam TOptions - The complete count option object to preserve.
 * @param options - Type-checked count options.
 * @returns The same options object, with its literal type preserved.
 */
export function defineCountOptions<const THeaders extends CsvHeaderSource, const TOptions extends object>(
  options: TOptions & CsvNamedCountOptions<THeaders> & Record<UnknownOptionKeys<TOptions, CsvNamedCountOptions>, never>,
): TOptions;
export function defineCountOptions<const TOptions extends CsvCountOptions>(
  options: TOptions & Record<UnknownOptionKeys<TOptions, CsvCountOptions>, never>,
): TOptions;
export function defineCountOptions(options: object): object {
  return options;
}
