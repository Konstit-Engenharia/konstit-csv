import {
  dlopen,
  FFIType,
  type Pointer,
  suffix,
} from 'bun:ffi';
import {
  existsSync,
  statSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  resolve,
} from 'node:path';
import { fileURLToPath } from 'node:url';

export type { Pointer } from 'bun:ffi';
export { toArrayBuffer } from 'bun:ffi';

/**
 * Address of a native CSV resource, represented by Bun FFI as a pointer or bigint.
 *
 * A handle must originate from the matching native CSV ABI and remain valid for
 * the operation using it. Wrapping a batch handle in `NativeCsvBatch` transfers
 * responsibility for releasing that resource to the batch.
 */
export type NativePointer = Pointer | bigint;

// Keep storage behind the zero-length view so FFI receives a stable buffer object while buffer_length reports zero.
const EMPTY_BUFFER_STORAGE = new Uint8Array(1);
export const EMPTY_BUFFER = EMPTY_BUFFER_STORAGE.subarray(0, 0);
// Native projection and filter-offset APIs require a non-null pointer even when their element count is zero.
export const EMPTY_U32 = new Uint32Array(1);
export const DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const MAX_CHUNK_SIZE = 64 * 1024 * 1024;

const CSV_SYMBOLS = {
  // C signature:
  // bool csv_parser_add_transform(void* parser, uint32_t column, uint32_t kind);
  csv_parser_add_transform: { args: ['ptr', 'u32', 'u32'], returns: 'bool' },
  // C signature:
  // bool csv_parser_add_transform_with_default(void* parser, uint32_t column, uint32_t kind,
  //                                            const uint8_t* value, uint64_t value_len);
  csv_parser_add_transform_with_default: {
    args: [
      'ptr', // void* parser
      'u32', // uint32_t column
      'u32', // uint32_t kind
      'buffer', // const uint8_t* value
      'buffer_length', // uint64_t value_len
    ],
    returns: 'bool',
  },
  // C signature:
  // bool csv_parser_transform_pair(void* parser, uint32_t column, const uint8_t* key, uint64_t key_len,
  //                                const uint8_t* value, uint64_t value_len);
  csv_parser_transform_pair: { args: ['ptr', 'u32', 'buffer', 'buffer_length', 'buffer', 'buffer_length'], returns: 'bool' },
  // C signature:
  // uint32_t csv_probe_format_v3(const uint8_t* bytes, uint32_t size, bool eof, bool infer_encoding, uint32_t* output);
  csv_probe_format_v3: {
    args: [
      'buffer', // const uint8_t* bytes
      'u32', // uint32_t size
      'bool', // bool eof
      'bool', // bool infer_encoding
      'ptr', // uint32_t* output (eight separator counts followed by a row count, or null)
    ],
    returns: 'u32',
  },
  // C signature:
  // int csv_runtime_supports_avx2();
  csv_runtime_supports_avx2: {
    args: [],
    returns: 'int',
  },
  // C signature:
  // void* csv_parser_create(int encoding, uint8_t delimiter);
  csv_parser_create: {
    args: ['int', 'u8'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_parser_create_prepared(int encoding, uint8_t delimiter, uint32_t fixed_columns);
  csv_parser_create_prepared: { args: ['int', 'u8', 'u32'], returns: 'ptr' },
  // void* csv_parser_create_dialect(int encoding, uint8_t delimiter, uint32_t fixed_columns, bool quotes, bool lf_only);
  csv_parser_create_dialect: { args: ['int', 'u8', 'u32', 'bool', 'bool'], returns: 'ptr' },
  // void* csv_parser_write_raw_records(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_raw_records: { args: ['ptr', 'buffer', 'buffer_length', 'bool'], returns: 'ptr' },

  // C signature:
  // void csv_parser_enable_transformed_quoted_spans(void* parser);
  csv_parser_enable_transformed_quoted_spans: { args: ['ptr'], returns: 'void' },
  // C signature:
  // void csv_parser_set_row_selection(void* parser, uint64_t skip, uint64_t limit, bool capture_header);
  csv_parser_set_row_selection: { args: ['ptr', 'u64', 'u64', 'bool'], returns: 'void' },
  // void csv_parser_set_validation(void* parser, bool strict, bool capture_header, uint64_t max_record_bytes);
  csv_parser_set_validation: { args: ['ptr', 'bool', 'bool', 'u64'], returns: 'void' },
  // uint64_t csv_parser_physical_rows(void* parser);
  csv_parser_physical_rows: { args: ['ptr'], returns: 'u64' },
  // void csv_parser_set_skip_empty_lines(void* parser);
  csv_parser_set_skip_empty_lines: { args: ['ptr'], returns: 'void' },
  // uint64_t csv_parser_schema_rows(void* parser);
  csv_parser_schema_rows: { args: ['ptr'], returns: 'u64' },
  // uint64_t csv_parser_header_record(void* parser);
  csv_parser_header_record: { args: ['ptr'], returns: 'u64' },
  // C signature:
  // bool csv_parser_has_pending_record(void* parser);
  csv_parser_has_pending_record: { args: ['ptr'], returns: 'bool' },
  // C signature:
  // void* csv_parser_take_skipped_header(void* parser);
  csv_parser_take_skipped_header: { args: ['ptr'], returns: 'ptr' },
  // C signature:
  // void csv_parser_destroy(void* parser);
  csv_parser_destroy: {
    args: ['ptr'],
    returns: 'void',
  },
  // C signature:
  // void csv_parser_reset_stream(void* parser);
  csv_parser_reset_stream: {
    args: ['ptr'], // void* parser
    returns: 'void',
  },
  // C signature:
  // void* csv_parser_write_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_batch: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_parser_write_strict_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_strict_batch: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_parser_write_fixed_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
  //                                    uint32_t fixed_columns);
  csv_parser_write_fixed_batch: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool', 'u32'],
    returns: 'ptr',
  },
  // C signature:
  // void csv_batch_destroy(void* batch);
  csv_batch_destroy: {
    args: ['ptr'],
    returns: 'void',
  },
  // C signature:
  // uint64_t csv_batch_row_count(void* batch);
  csv_batch_row_count: {
    args: ['ptr'],
    returns: 'u64',
  },
  // C signature:
  // uint64_t csv_batch_total_fields(void* batch);
  csv_batch_total_fields: {
    args: ['ptr'],
    returns: 'u64',
  },
  // C signature:
  // uint64_t csv_batch_data_len(void* batch);
  csv_batch_data_len: {
    args: ['ptr'],
    returns: 'u64',
  },
  // C signature:
  // const uint8_t* csv_batch_data_ptr(void* batch);
  csv_batch_data_ptr: {
    args: ['ptr'],
    returns: 'ptr',
  },
  // C signature:
  // const uint64_t* csv_batch_row_offsets_ptr(void* batch);
  csv_batch_row_offsets_ptr: {
    args: ['ptr'],
    returns: 'ptr',
  },
  // C signature:
  // const uint64_t* csv_batch_field_offsets_ptr(void* batch);
  csv_batch_field_offsets_ptr: {
    args: ['ptr'],
    returns: 'ptr',
  },
  // C signature:
  // uint64_t csv_batch_count_where_equals(void* batch, uint32_t column, const uint8_t* value, uint64_t value_len);
  csv_batch_count_where_equals: {
    args: ['ptr', 'u32', 'buffer', 'buffer_length'],
    returns: 'u64',
  },
  // C signature:
  // uint64_t csv_parser_write_count(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_count: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool'],
    returns: 'u64',
  },
  // C signature:
  // uint64_t csv_parser_count_trusted_newlines(const uint8_t* data, uint64_t len);
  csv_parser_count_trusted_newlines: {
    args: ['buffer', 'buffer_length'],
    returns: 'u64',
  },
  // C signature:
  // const char* csv_regex_validate(const uint8_t* pattern, uint64_t pattern_len);
  csv_regex_validate: {
    args: ['buffer', 'buffer_length'],
    returns: 'cstring',
  },
  // C signature:
  // void* csv_parser_find_split_offsets_v2(const char* path, uint64_t shard_count, uint8_t delimiter, bool strip_utf8_bom);
  csv_parser_find_split_offsets_v2: {
    args: ['cstring', 'u64', 'u8', 'bool'],
    returns: 'ptr',
  },
  // C signature:
  // void csv_split_offsets_batch_destroy(void* batch);
  csv_split_offsets_batch_destroy: {
    args: ['ptr'],
    returns: 'void',
  },
  // C signature:
  // uint64_t csv_split_offsets_batch_count(void* batch);
  csv_split_offsets_batch_count: {
    args: ['ptr'],
    returns: 'u64',
  },
  // C signature:
  // const uint64_t* csv_split_offsets_batch_ptr(void* batch);
  csv_split_offsets_batch_ptr: {
    args: ['ptr'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_gzip_reader_create(int fd);
  csv_gzip_reader_create: { args: ['i32'], returns: 'ptr' },
  // C signature:
  // void csv_gzip_reader_destroy(void* reader);
  csv_gzip_reader_destroy: { args: ['ptr'], returns: 'void' },
  // C signature:
  // void csv_gzip_reader_enable_read_ahead(void* reader, uint32_t chunk_size);
  csv_gzip_reader_enable_read_ahead: { args: ['ptr', 'u32'], returns: 'void' },
  // C signature:
  // int64_t csv_gzip_reader_read(void* reader, uint8_t* output, uint64_t capacity);
  csv_gzip_reader_read: { args: ['ptr', 'buffer', 'buffer_length'], returns: FFIType.i64_fast },
  // C signature:
  // const char* csv_gzip_reader_last_error(void* reader);
  csv_gzip_reader_last_error: { args: ['ptr'], returns: 'cstring' },
  // C signature:
  // void* csv_zip_reader_create(const char* path, const uint8_t* entry_name, uint64_t entry_name_len,
  //                             uint64_t maximum_output_size, uint32_t maximum_compression_ratio);
  csv_zip_reader_create: {
    args: ['cstring', 'buffer', 'buffer_length', 'u64', 'u32'],
    returns: 'ptr',
  },
  // C signature:
  // bool csv_zip_reader_verify_stored_archive(void* reader);
  csv_zip_reader_verify_stored_archive: { args: ['ptr'], returns: 'bool' },
  // C signature:
  // int csv_zip_reader_verify_nested_archive(void* reader);
  csv_zip_reader_verify_nested_archive: { args: ['ptr'], returns: 'int' },
  // C signature:
  // void* csv_zip_reader_create_nested(void* parent, const uint8_t* entry_name, uint64_t entry_name_len,
  //                                    uint64_t maximum_output_size, uint32_t maximum_compression_ratio);
  csv_zip_reader_create_nested: {
    args: ['ptr', 'buffer', 'buffer_length', 'u64', 'u32'],
    returns: 'ptr',
  },
  // C signature:
  // void csv_zip_reader_destroy(void* reader);
  csv_zip_reader_destroy: {
    args: ['ptr'],
    returns: 'void',
  },
  // C signature:
  // const char* csv_zip_reader_entry_name(void* reader, uint32_t* length);
  csv_zip_reader_entry_name: {
    args: ['ptr', 'buffer'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_zip_directory_open(const char* path);
  csv_zip_directory_open: { args: ['cstring'], returns: 'ptr' },
  // C signature:
  // void* csv_zip_directory_open_nested(void* parent);
  csv_zip_directory_open_nested: { args: ['ptr'], returns: 'ptr' },
  // C signature:
  // const char* csv_zip_directory_next(void* reader, uint32_t* length);
  csv_zip_directory_next: { args: ['ptr', 'buffer'], returns: 'ptr' },
  // C signature:
  // void csv_zip_reader_enable_read_ahead(void* reader, uint32_t chunk_size);
  csv_zip_reader_enable_read_ahead: {
    args: ['ptr', 'u32'],
    returns: 'void',
  },

  // bool csv_zip_reader_can_read_parallel(void* reader, uint32_t capacity);
  csv_zip_reader_can_read_parallel: { args: ['ptr', 'u32'], returns: 'bool' },

  // bool csv_zip_reader_start_parallel(void* reader, uint8_t* first, uint8_t* second, uint8_t* third, uint32_t capacity);
  csv_zip_reader_start_parallel: {
    args: ['ptr', 'buffer', 'buffer', 'buffer', 'u32'],
    returns: 'bool',
  },
  // C signature:
  // uint64_t csv_zip_reader_read(void* reader, uint8_t* output, uint64_t output_capacity);
  csv_zip_reader_read: {
    args: ['ptr', 'buffer', 'buffer_length'],
    returns: 'u64',
  },
  // C signature:
  // int csv_zip_reader_status(void* reader);
  csv_zip_reader_status: {
    args: ['ptr'],
    returns: 'int',
  },
  // C signature:
  // const char* csv_zip_reader_last_error(void* reader);
  csv_zip_reader_last_error: {
    args: ['ptr'],
    returns: 'cstring',
  },
  // C signature:
  // const char* csv_parser_last_error(void* parser);
  csv_parser_last_error: {
    args: ['ptr'],
    returns: 'cstring',
  },
  // C signature:
  // bool csv_parser_prepare(void* parser, bool has_projection, const uint32_t* selected_columns,
  //                         uint64_t selected_columns_len, const uint32_t* filter_descriptors,
  //                         uint64_t filter_count, const uint8_t* values_data, uint64_t values_data_len,
  //                         const uint32_t* value_offsets, uint64_t total_value_count);
  csv_parser_prepare: {
    args: ['ptr', 'bool', 'buffer', 'u64', 'buffer', 'u64', 'buffer', 'buffer_length', 'buffer', 'u64'],
    returns: 'bool',
  },
  // C signature:
  // void* csv_parser_write_prepared_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_prepared_batch: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_parser_write_prepared_compact_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
  //                                              const uint32_t** offsets);
  csv_parser_write_prepared_compact_batch: { args: ['ptr', 'buffer', 'buffer_length', 'bool', 'buffer'], returns: 'ptr' },
  // C signature:
  // bool csv_parser_recycle_batch(void* parser, void* batch);
  csv_parser_recycle_batch: { args: ['ptr', 'ptr'], returns: 'bool' },
  // C signature:
  // void* csv_parser_batch_pipeline_start(void* parser, bool compact_offsets);
  csv_parser_batch_pipeline_start: { args: ['ptr', 'bool'], returns: 'ptr' },
  // C signature:
  // bool csv_parser_batch_pipeline_submit(void* pipeline, const uint8_t* data, uint64_t len, bool final);
  csv_parser_batch_pipeline_submit: { args: ['ptr', 'buffer', 'buffer_length', 'bool'], returns: 'bool' },
  // C signature:
  // void* csv_parser_batch_pipeline_take(void* pipeline, const uint32_t** offsets);
  csv_parser_batch_pipeline_take: { args: ['ptr', 'buffer'], returns: 'ptr' },
  // C signature:
  // void csv_parser_batch_pipeline_recycle(void* pipeline, void* batch);
  csv_parser_batch_pipeline_recycle: { args: ['ptr', 'ptr'], returns: 'void' },
  // C signature:
  // void csv_parser_batch_pipeline_destroy(void* pipeline);
  csv_parser_batch_pipeline_destroy: { args: ['ptr'], returns: 'void' },
  // C signature:
  // uint64_t csv_parser_write_prepared_count(void* parser, const uint8_t* data, uint64_t len, bool final);
  csv_parser_write_prepared_count: {
    args: ['ptr', 'buffer', 'buffer_length', 'bool'],
    returns: 'u64',
  },
  // C signature:
  // void* csv_parser_create_latin1_rows(uint8_t delimiter);
  csv_parser_create_latin1_rows: {
    args: ['u8'],
    returns: 'ptr',
  },
  // C signature:
  // void* csv_parser_create_latin1_rows_with_quoted_spans(uint8_t delimiter);
  csv_parser_create_latin1_rows_with_quoted_spans: { args: ['u8'], returns: 'ptr' },
  // C signature:
  // void* csv_parser_create_latin1_quoted_rows(uint8_t delimiter, uint32_t fixed_columns);
  csv_parser_create_latin1_quoted_rows: { args: ['u8', 'u32'], returns: 'ptr' },
  // C signature:
  // void* csv_parser_create_latin1_cleanup_rows(uint8_t delimiter, uint32_t fixed_columns);
  csv_parser_create_latin1_cleanup_rows: { args: ['u8', 'u32'], returns: 'ptr' },
  // C signature:
  // const uint8_t* csv_batch_quoted_rows_ptr(void* batch);
  csv_batch_quoted_rows_ptr: { args: ['ptr'], returns: 'ptr' },
  // C signature:
  // void* csv_parser_create_latin1_rows_with_fixed_columns(uint8_t delimiter, uint32_t fixed_columns);
  csv_parser_create_latin1_rows_with_fixed_columns: {
    args: ['u8', 'u32'],
    returns: 'ptr',
  },
} as const;

declare const __CSV_PACKAGED__: true;

const nativeLibraryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const nativeTarget = `${process.platform}-${process.arch}`;
const configuredNativeLibraryPath = typeof __CSV_PACKAGED__ === 'undefined' ? process.env['CSV_NATIVE_LIBRARY_PATH'] : null;

export const native = dlopen(resolveNativeLibraryPath(configuredNativeLibraryPath), CSV_SYMBOLS);

export function latin1RowsParser(fixedColumns: number | undefined, cleanup = false): (delimiter: number) => NativePointer | null {
  const create = cleanup ? native.symbols.csv_parser_create_latin1_cleanup_rows : native.symbols.csv_parser_create_latin1_quoted_rows;
  return (delimiter) => create(delimiter, fixedColumns ?? 0);
}

/** A null configuration requires the prebuild shipped in the package. */
export function resolveNativeLibraryPath(configuredPath: string | null | undefined, root = nativeLibraryRoot): string {
  if (configuredPath === null) {
    const libraryPath = bundledNativeLibraryPath(root, nativeTarget, suffix);
    if (!statSync(libraryPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`bundled native library not found for ${nativeTarget}`);
    }
    return resolve(libraryPath);
  }

  const libraryPath = configuredPath === undefined
    ? requireNativeLibraryPath(nativeLibraryCandidates(root, nativeTarget, suffix))
    : requireConfiguredNativeLibraryPath(configuredPath);

  return resolve(libraryPath);
}

export function requireConfiguredNativeLibraryPath(configuredPath: string): string {
  if (configuredPath.length === 0) {
    throw new Error('CSV_NATIVE_LIBRARY_PATH must not be empty');
  }
  if (!isAbsolute(configuredPath)) {
    throw new Error('CSV_NATIVE_LIBRARY_PATH must be an absolute path');
  }
  let isFile = false;
  try {
    isFile = statSync(configuredPath).isFile();
  } catch {
    // The actionable error below also covers an inaccessible path.
  }
  if (!isFile) {
    throw new Error(`CSV_NATIVE_LIBRARY_PATH is not a file: ${configuredPath}`);
  }
  return configuredPath;
}

export function nativeLibraryCandidates(root: string, target: string, librarySuffix: string): readonly string[] {
  return [
    bundledNativeLibraryPath(root, target, librarySuffix),
    join(root, 'build', target, `libcsv_native.${librarySuffix}`),
    join(root, 'build', target, 'Release', `libcsv_native.${librarySuffix}`),
    join(root, 'build', `libcsv_native.${librarySuffix}`),
    join(root, 'build', 'Release', `libcsv_native.${librarySuffix}`),
    join(root, `libcsv_native.${librarySuffix}`),
  ];
}

function bundledNativeLibraryPath(root: string, target: string, librarySuffix: string): string {
  return join(root, 'prebuilds', target, `libcsv_native.${librarySuffix}`);
}

export function findNativeLibraryPath(candidates: readonly string[]): string | undefined {
  return candidates.find((candidate) => existsSync(candidate));
}

export function requireNativeLibraryPath(candidates: readonly string[]): string {
  const libraryPath = findNativeLibraryPath(candidates);
  if (libraryPath === undefined) {
    throw new Error('native library not found. Run: bun run build:native');
  }
  return libraryPath;
}

export function requirePtr(ptr: NativePointer | null): NativePointer {
  if (ptr === null) {
    throw new Error('native CSV pointer is null');
  }
  return ptr;
}

export function u64ToSafeNumber(value: bigint | number, label: string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${label} exceeds the JavaScript safe integer range: ${value}`);
    }
    return value;
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds Number.MAX_SAFE_INTEGER: ${value}`);
  }
  return Number(value);
}
