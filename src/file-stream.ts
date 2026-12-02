import { ptr } from 'bun:ffi';
import {
  createReadStream,
  type Stats,
} from 'node:fs';
import {
  type FileHandle,
  open,
  stat,
} from 'node:fs/promises';
import { extname } from 'node:path';
import { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  constants,
  inflateSync,
} from 'node:zlib';
import { readGzipFileChunks } from './gzip-reader.js';
import {
  DEFAULT_CHUNK_SIZE,
  EMPTY_BUFFER,
  native,
} from './native.js';
import {
  delimiterByte,
  hasUtf8Bom,
  resolveInputEncoding,
  UTF8_BOM,
  validateChunkSize,
  validateCsvDialect,
} from './normalize.js';
import { snapshotCsvOptions } from './options-snapshot.js';
import type {
  CsvCompression,
  CsvDelimiter,
  CsvFileOptions,
  CsvInput,
  CsvZipCompression,
} from './types.js';
import { readZipEntryChunks } from './zip-entry.js';

export const FILE_PROBE_SIZE = 64 * 1024;
export const COMPRESSION_PROBE_SIZE = 64;
const SMALL_PLAIN_FILE_MAX_BYTES = 64 * 1024;
const MIN_PARSE_AHEAD_FILE_BYTES = 32 * 1024 * 1024;
const MIN_PARSE_AHEAD_CHUNK_BYTES = 256 * 1024;
const PROBED_BYTE_ENCODINGS = ['utf8', 'latin1', 'windows-1252'] as const;
const MAX_DELIMITER_PROBE_ROWS = 128;
export const DELIMITER_CANDIDATES = [
  { byte: 0x2c, delimiter: ',' },
  { byte: 0x09, delimiter: '\t' },
  { byte: 0x3b, delimiter: ';' },
  { byte: 0x7c, delimiter: '|' },
  { byte: 0x3a, delimiter: ':' },
  { byte: 0x5e, delimiter: '^' },
  { byte: 0x7e, delimiter: '~' },
  { byte: 0x40, delimiter: '@' },
] as const satisfies readonly { byte: number; delimiter: CsvDelimiter; }[];
const COMPRESSION_EXTENSIONS = [
  '.deflate-raw',
  '.deflate',
  '.gzip',
  '.zstd',
  '.zlib',
  '.zst',
  '.br',
  '.gz',
  '.zz',
] as const;

interface CompressionExtensionHint {
  extension: string;
  format: Bun.CompressionFormat;
  signatureRequired: boolean;
}

export type ResolvedCompression = Bun.CompressionFormat | 'none' | 'zip';
type CompressionProbeSource =
  | { readonly kind: 'stream'; }
  | { readonly kind: 'file' | 'inspection'; readonly path: string; };

export interface CsvFileInput extends AsyncDisposable {
  readonly delimiter: CsvDelimiter;
  /** Encoding expected by the native parser after any stream transcoding. */
  readonly parserEncoding: 'utf8' | 'latin1';
  /** True when the input is large enough, undefined when parse-ahead is unavailable. */
  readonly canParseAhead?: boolean | undefined;
  chunks(): AsyncIterable<Uint8Array>;
}

interface FileReadAhead {
  readonly minimumParseAheadBytes: number;
  canParseAhead: boolean;
}

interface StableDelimiterCandidate {
  delimiter: CsvDelimiter;
  separatorCount: number;
  quotedFields: number;
}

interface DelimiterScores {
  stableCounts: ArrayLike<number>;
  quotedFields: ArrayLike<number>;
  hasCompleteRecords: boolean;
  hasSeparator: boolean;
}

type ProbeDialect = Pick<CsvFileOptions, 'quote' | 'recordDelimiter'>;

export type CsvFileProbe = (path: string, prefix: Uint8Array, sourceEnded: boolean, delimiter: CsvDelimiter, dialect?: ProbeDialect) => {
  delimiter: CsvDelimiter;
  encoding: 'utf8' | 'latin1' | 'windows-1252' | 'utf-16le' | 'utf-16be';
  skipBytes: number;
};

type FileReadMode = 'stream' | 'parse' | 'batches' | 'read-ahead' | 'count' | 'raw-records';

function usesPlainFileReadAhead(mode: FileReadMode): boolean {
  return mode === 'read-ahead' || mode === 'count';
}

function usesSmallPlainFileRead(mode: FileReadMode): boolean {
  return mode === 'read-ahead' || mode === 'batches';
}

export async function prepareCsvFileInput(
  path: CsvInput,
  suppliedOptions: Pick<CsvFileOptions, 'chunkSize' | 'compression' | 'delimiter' | 'encoding'> & ProbeDialect,
  readMode: FileReadMode = 'parse',
  probeFormat: CsvFileProbe = probeCsvFileFormat,
): Promise<PreparedCsvFileInput> {
  const options = snapshotCsvOptions(suppliedOptions);
  validateCsvDialect(options);
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  validateChunkSize(chunkSize);
  const configuredDelimiter = options.delimiter ?? 'auto';
  const autoEncoding = options.encoding === undefined || options.encoding === 'auto';
  // The encoding probe needs the original bytes after decompression.
  const inputEncoding = autoEncoding ? 'utf8' : resolveInputEncoding(options.encoding, configuredDelimiter);
  const parserEncoding = typeof inputEncoding === 'string' ? inputEncoding : 'utf8';
  const readAhead = readMode === 'read-ahead' && typeof path === 'string' && typeof inputEncoding === 'string'
      && chunkSize >= MIN_PARSE_AHEAD_CHUNK_BYTES
    ? { minimumParseAheadBytes: Math.max(MIN_PARSE_AHEAD_FILE_BYTES, 2 * chunkSize), canParseAhead: false }
    : undefined;
  let hint = typeof path === 'string' ? path : '';
  const onZipEntryName = configuredDelimiter === 'auto' && isZipCompression(options.compression ?? 'auto')
    ? (entry: string): void => {
      hint = entry;
    }
    : undefined;
  const source = (): AsyncIterable<Uint8Array> => {
    const chunks = typeof path === 'string'
      ? readCsvFileChunks(path, options, readMode, onZipEntryName, readAhead)
      : readCsvByteStream(path, options, chunkSize);
    if (!autoEncoding && inputEncoding === 'utf8' && readMode !== 'raw-records') {
      return stripUtf8StreamBom(chunks);
    }
    return typeof inputEncoding === 'string' ? chunks : transcodeCsvChunks(chunks, inputEncoding);
  };
  if (!autoEncoding && configuredDelimiter !== 'auto') {
    delimiterByte(configuredDelimiter, parserEncoding);
    return new PreparedCsvFileInput(configuredDelimiter, parserEncoding, () => source()[Symbol.asyncIterator](), readAhead);
  }

  const iterator = source()[Symbol.asyncIterator]();
  const compression = options.compression ?? 'auto';
  const reusesReadBuffer = typeof inputEncoding === 'string' && (
    typeof path !== 'string' || (readMode !== 'stream' && (compression === 'auto' || compression === 'gzip'))
    || (usesPlainFileReadAhead(readMode) && compression === 'none')
    || (isZipCompression(compression) && useZipReadAhead(readMode, chunkSize))
  );
  const bufferedChunks: Uint8Array[] = [];
  let bufferedByteLength = 0;
  let sourceEnded = false;
  let bytesNeeded = FILE_PROBE_SIZE;

  try {
    while (bufferedByteLength < bytesNeeded) {
      const result = await iterator.next();
      if (result.done === true) {
        sourceEnded = true;
        break;
      }
      if (result.value.byteLength === 0) {
        continue;
      }
      bufferedByteLength += result.value.byteLength;
      // At the limit, EOF can complete an unterminated record or distinguish
      // a final Latin-1 accent from the start of a UTF-8 character.
      if (
        bufferedByteLength === FILE_PROBE_SIZE && (configuredDelimiter === 'auto' || (autoEncoding && mayEndInPartialUtf8(result.value)))
      ) {
        ++bytesNeeded;
      }
      // The last probe chunk is replayed before a borrowed buffer can be overwritten.
      bufferedChunks.push(
        reusesReadBuffer && bufferedByteLength < bytesNeeded ? new Uint8Array(result.value) : result.value,
      );
    }

    const probe = copyProbePrefix(bufferedChunks, bufferedByteLength);
    const format = autoEncoding ? probeFormat(hint, probe, sourceEnded, configuredDelimiter, options) : undefined;
    const delimiter = format?.delimiter ?? detectDelimiter(hint, probe, sourceEnded, options);
    const replayEncoding = format === undefined ? parserEncoding : resolveInputEncoding(format.encoding, delimiter);
    delimiterByte(delimiter, typeof replayEncoding === 'string' ? replayEncoding : 'utf8');
    // A signature can span multiple reads, including one-byte input chunks.
    let skip = format?.skipBytes ?? 0;
    if (skip > 0) {
      for (const [i, chunk,] of bufferedChunks.entries()) {
        const length = Math.min(skip, chunk.length);
        bufferedChunks[i] = chunk.subarray(length);
        skip -= length;
        if (skip === 0) {
          break;
        }
      }
    }
    const replay = replayCsvFileChunks(bufferedChunks, iterator);
    return typeof replayEncoding === 'string'
      ? new PreparedCsvFileInput(delimiter, replayEncoding, replay, readAhead, iterator)
      : new PreparedCsvFileInput(delimiter, 'utf8', transcodeCsvChunks(replay, replayEncoding), undefined, iterator);
  } catch (error) {
    await closeCsvFileIterator(iterator);
    throw error;
  }
}

type CsvChunkIterator = AsyncIterator<Uint8Array, void>;
type CsvChunkResult = IteratorResult<Uint8Array, void>;

interface ActiveCsvFileInput {
  phase: 'ready' | 'reading-prefix' | 'reading';
  source: CsvChunkIterator | (() => CsvChunkIterator);
  probedSource: CsvChunkIterator | undefined;
  replay: Iterator<Uint8Array, void> | undefined;
}

class PreparedCsvFileInput implements CsvFileInput {
  #state: ActiveCsvFileInput | { phase: 'closed'; closing: Promise<void>; };
  readonly #readAhead: FileReadAhead | undefined;

  constructor(
    readonly delimiter: CsvDelimiter,
    readonly parserEncoding: 'utf8' | 'latin1',
    source: ActiveCsvFileInput['source'],
    readAhead: FileReadAhead | undefined,
    probedSource?: CsvChunkIterator,
  ) {
    this.#state = { phase: 'ready', source, probedSource, replay: undefined };
    this.#readAhead = readAhead;
  }

  get canParseAhead(): boolean | undefined {
    return this.#readAhead?.canParseAhead;
  }

  /** Inspect an input prefix and put back the bytes that the data parser needs to see. */
  async readPrefix<T>(
    inspect: (next: () => Promise<CsvChunkResult>) => Promise<{ value: T; replay: Iterator<Uint8Array, void>; }>,
  ): Promise<T> {
    const state = this.#ready();
    if (state.replay !== undefined) {
      throw new Error('CSV input prefix has already been read');
    }
    state.phase = 'reading-prefix';
    try {
      const { value, replay } = await inspect(() => this.#nextChunk());
      if (this.#state.phase === 'closed') {
        throw new Error('CSV file input is closed');
      }
      state.replay = replay;
      state.phase = 'ready';
      return value;
    } catch (error) {
      await this[Symbol.asyncDispose]();
      throw error;
    }
  }

  chunks(): AsyncIterableIterator<Uint8Array, void> {
    this.#ready().phase = 'reading';
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: async () => {
        try {
          const result = await this.#nextChunk();
          if (result.done !== true && this.#state.phase !== 'closed') {
            return result;
          }
        } catch (error) {
          await this[Symbol.asyncDispose]();
          throw error;
        }
        await this[Symbol.asyncDispose]();
        return { done: true, value: undefined };
      },
      return: async () => {
        await this.#close();
        return { done: true, value: undefined };
      },
    };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.#close();
    } catch {
      // Iteration reports read and close failures. Disposal can run while unwinding another error.
    }
  }

  #ready(): ActiveCsvFileInput {
    const state = this.#state;
    if (state.phase !== 'ready') {
      throw new Error('CSV file input can only be read once');
    }
    return state;
  }

  #nextChunk(): Promise<CsvChunkResult> {
    const state = this.#state;
    if (state.phase === 'closed') {
      return Promise.resolve({ done: true, value: undefined });
    }
    if (state.replay !== undefined) {
      const result = state.replay.next();
      if (result.done !== true) {
        return Promise.resolve(result);
      }
      state.replay = undefined;
    }
    if (typeof state.source === 'function') {
      state.source = state.source();
    }
    return state.source.next();
  }

  #close(): Promise<void> {
    if (this.#state.phase === 'closed') {
      return this.#state.closing;
    }
    const { source, probedSource } = this.#state;
    // Publish the closed state before invoking any iterator callbacks.
    const closing = Promise.resolve().then(async () => {
      try {
        if (typeof source !== 'function') {
          await source.return?.();
        }
      } finally {
        // Returning an unstarted replay cannot close the iterator already used for probing.
        if (probedSource !== undefined) {
          await closeCsvFileIterator(probedSource);
        }
      }
    });
    this.#state = { phase: 'closed', closing };
    return closing;
  }
}

async function* readPlainFileChunks(
  path: string,
  chunkSize: number,
  mode: FileReadMode,
  readAhead?: FileReadAhead,
): AsyncGenerator<Uint8Array, void> {
  await using file = await open(path, 'r');
  const stats = await file.stat();
  const smallRead = usesSmallPlainFileRead(mode) ? readSmallRegularFile(file, stats, chunkSize) : undefined;
  if (smallRead !== undefined) {
    const bytes = await smallRead;
    if (bytes.length <= stats.size) {
      yield* closeWhileYielding(file, bytes);
      return;
    }
  }

  // The row and count parsers consume each chunk before advancing the iterator.
  yield* smallRead === undefined && usesPlainFileReadAhead(mode)
    ? readAheadOpenFileChunks(file, chunkSize, stats, readAhead)
    : file.createReadStream({ highWaterMark: chunkSize, autoClose: false, start: smallRead === undefined ? undefined : 0 });
}

async function* readAheadOpenFileChunks(
  file: FileHandle,
  chunkSize: number,
  stats: Stats,
  readAhead?: FileReadAhead,
): AsyncGenerator<Buffer<ArrayBuffer>, void> {
  if (!stats.isFile()) {
    // Pipes and devices can block indefinitely on a speculative read.
    const buffer = Buffer.allocUnsafe(chunkSize);
    let { bytesRead } = await file.read(buffer);
    while (bytesRead > 0) {
      yield buffer.subarray(0, bytesRead);
      bytesRead = (await file.read(buffer)).bytesRead;
    }
    return;
  }

  if (readAhead !== undefined) {
    // Amortize thread startup and handoff across multiple substantial reads.
    readAhead.canParseAhead = stats.size >= readAhead.minimumParseAheadBytes;
  }
  let current = Buffer.allocUnsafe(chunkSize);
  let spare = Buffer.allocUnsafe(chunkSize);
  let { bytesRead } = await file.read(current);
  while (bytesRead > 0) {
    const pending = file.read(spare);
    // Advancing reports the read error even if it arrives while the consumer is suspended.
    // FileHandle disposal waits for the pending read on early return.
    void pending.catch(() => {});
    yield bytesRead === current.length ? current : current.subarray(0, bytesRead);
    bytesRead = (await pending).bytesRead;
    [current, spare,] = [spare, current];
  }
}

export function readCsvFileChunks(
  path: string,
  suppliedOptions: Pick<CsvFileOptions, 'chunkSize' | 'compression'>,
  readMode: FileReadMode = 'stream',
  onZipEntryName?: (name: string) => void,
  readAhead?: FileReadAhead,
): AsyncIterable<Uint8Array> {
  const options = snapshotCsvOptions(suppliedOptions);
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  validateChunkSize(chunkSize);
  const compression = options.compression ?? 'auto';
  const zipReadAhead = useZipReadAhead(readMode, chunkSize);
  if (isZipCompression(compression)) {
    return readZipFileChunks(path, compression, chunkSize, zipReadAhead, readAhead, onZipEntryName);
  }
  if (compression === 'auto') {
    return readAutoDetectedCsvFileChunks(path, chunkSize, readMode, zipReadAhead, readAhead);
  }
  if (compression === 'none') {
    return usesPlainFileReadAhead(readMode) || usesSmallPlainFileRead(readMode)
      ? readPlainFileChunks(path, chunkSize, readMode, readAhead)
      : createReadStream(path, { highWaterMark: chunkSize });
  }
  if (compression === 'gzip') {
    return readGzipPathChunks(path, chunkSize, readMode !== 'stream');
  }
  return decompressedCsvFileChunks(path, compression, chunkSize);
}

function isZipCompression(compression: CsvCompression): compression is CsvZipCompression {
  return typeof compression === 'object' && compression.format === 'zip';
}

async function* readCsvByteStream(
  input: AsyncIterable<Uint8Array>,
  options: Pick<CsvFileOptions, 'compression'>,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void> {
  const compression = options.compression ?? 'auto';
  if (isZipCompression(compression)) {
    throw new Error('ZIP input requires a regular file');
  }
  async function* bytes() {
    const iterator = input[Symbol.asyncIterator]();
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          return;
        }
        if (!(next.value instanceof Uint8Array)) {
          throw new TypeError('CSV stream chunks must be Uint8Array values');
        }
        yield next.value;
      }
    } finally {
      await closeCsvFileIterator(iterator);
    }
  }
  if (compression !== 'auto') {
    yield* compression === 'none' ? bytes() : decompressByteStream(bytes(), compression, chunkSize);
    return;
  }
  const iterator = bytes();
  try {
    const buffered: Uint8Array[] = [];
    const detected = await probeStreamCompression(iterator, buffered, true, { kind: 'stream' });
    if (detected === 'zip') {
      throw new Error('ZIP input requires a regular file');
    }
    const replay = replayCsvFileChunks(buffered, iterator);
    yield* detected === 'none' ? replay : decompressByteStream(replay, detected, chunkSize);
  } finally {
    await closeCsvFileIterator(iterator);
  }
}

function decompressByteStream(
  input: AsyncIterable<Uint8Array>,
  format: Bun.CompressionFormat,
  chunkSize: number,
): ReadableStream<Uint8Array> {
  // Stream producers can reuse the chunk while the decompressor has it queued.
  return decompressChunks(copyChunks(input), format, Math.max(64, Math.min(chunkSize, DEFAULT_CHUNK_SIZE)));
}

async function probeStreamCompression<T extends ArrayBufferLike>(
  iterator: AsyncIterator<Uint8Array<T>>,
  buffered: Uint8Array<T | ArrayBuffer>[],
  reusesBuffer: boolean,
  source: CompressionProbeSource,
): Promise<ResolvedCompression> {
  const prefix = new Uint8Array(COMPRESSION_PROBE_SIZE);
  let length = 0;
  while (true) {
    const next = await iterator.next();
    if (next.done === true) {
      return probeCompression(prefix.subarray(0, length), true, source);
    }
    const chunk = next.value;
    if (chunk.length === 0) {
      continue;
    }
    const take = Math.min(prefix.length - length, chunk.length);
    prefix.set(chunk.subarray(0, take), length);
    length += take;
    const result = probeCompression(prefix.subarray(0, length), false, source);
    const needsMore = result === 'need-more';
    buffered.push(reusesBuffer && needsMore ? new Uint8Array(chunk) : chunk);
    if (!needsMore) {
      return result;
    }
  }
}

function useZipReadAhead(mode: FileReadMode, chunkSize: number): boolean {
  // The native producer reads at least 64 KiB. A row iterator with smaller chunks
  // can stop before a corrupt suffix and must observe errors at its requested boundary.
  return mode === 'count' || (mode !== 'stream' && chunkSize >= 64 * 1024);
}

async function* readZipFileChunks(
  path: string,
  compression: CsvZipCompression,
  chunkSize: number,
  zipReadAhead: boolean,
  readAhead?: FileReadAhead,
  onZipEntryName?: (name: string) => void,
): AsyncGenerator<Uint8Array, void> {
  const chunks = readZipEntryChunks(path, compression, chunkSize, zipReadAhead, onZipEntryName, readAhead !== undefined);
  if (readAhead === undefined) {
    yield* chunks;
    return;
  }
  // The threshold applies to the selected member's decompressed bytes.
  let bytesUntilParseAhead = readAhead.minimumParseAheadBytes;
  for await (const chunk of chunks) {
    if (bytesUntilParseAhead > 0) {
      bytesUntilParseAhead -= chunk.byteLength;
      if (bytesUntilParseAhead <= 0) {
        readAhead.canParseAhead = true;
      }
    }
    yield chunk;
  }
}

export function rejectCompressedSharding(
  options: Pick<CsvFileOptions, 'compression'>,
  operation: string,
): void {
  if (options.compression !== undefined) {
    throw new Error(`${operation} does not support compressed input because compressed byte offsets cannot be sharded`);
  }
}

/** Replay a prefix and continue reading from an iterator owned by the caller. */
async function* replayCsvFileChunks<T extends Uint8Array>(
  bufferedChunks: T[],
  iterator: AsyncIterator<T>,
): AsyncGenerator<T, void> {
  yield* bufferedChunks;
  bufferedChunks.length = 0;
  while (true) {
    const result = await iterator.next();
    if (result.done === true) {
      return;
    }
    yield result.value;
  }
}

async function* transcodeCsvChunks(
  source: AsyncIterable<Uint8Array>,
  decoder: TextDecoder,
): AsyncGenerator<Uint8Array, void> {
  const encoder = new TextEncoder();
  for await (const chunk of source) {
    const text = decoder.decode(chunk, { stream: true });
    if (text.length > 0) {
      yield encoder.encode(text);
    }
  }
  const text = decoder.decode();
  if (text.length > 0) {
    yield encoder.encode(text);
  }
}

async function* stripUtf8StreamBom(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void> {
  let checked = false;
  let matched = 0;
  for await (const chunk of chunks) {
    if (checked) {
      yield chunk;
      continue;
    }
    let offset = 0;
    while (offset < chunk.length && matched < UTF8_BOM.length && chunk[offset] === UTF8_BOM[matched]) {
      ++offset;
      ++matched;
    }
    if (matched === UTF8_BOM.length) {
      checked = true;
      if (offset < chunk.length) {
        yield chunk.subarray(offset);
      }
    } else if (offset < chunk.length) {
      checked = true;
      // Replay the prefix if a split signature turns out to be data.
      const preceding = matched - offset;
      if (preceding > 0) {
        yield Uint8Array.from(UTF8_BOM.slice(0, preceding));
      }
      yield chunk;
    }
  }
  if (!checked && matched > 0) {
    yield Uint8Array.from(UTF8_BOM.slice(0, matched));
  }
}

async function closeCsvFileIterator(iterator: AsyncIterator<Uint8Array>): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // Iteration reports read and decompression errors. Cancellation errors are not actionable.
  }
}

function mayEndInPartialUtf8(chunk: Uint8Array): boolean {
  let index = chunk.length - 1;
  while (index >= 0 && chunk.length - index < 4 && ((chunk[index] ?? 0) & 0xc0) === 0x80) {
    --index;
  }
  const length = chunk.length - index;
  if (length >= 4) {
    return false;
  }
  // One or two continuation bytes in a tiny chunk can have a lead in the preceding chunk.
  if (index < 0) {
    return true;
  }
  const lead = chunk[index] ?? 0;
  if (lead < 0xc2 || lead > 0xf4) {
    return false;
  }
  return length < (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4);
}

function copyProbePrefix(chunks: readonly Uint8Array[], totalByteLength: number): Uint8Array {
  const probe = new Uint8Array(Math.min(totalByteLength, FILE_PROBE_SIZE));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset === probe.byteLength) {
      break;
    }
    const remaining = probe.byteLength - offset;
    const length = Math.min(chunk.byteLength, remaining);
    probe.set(chunk.subarray(0, length), offset);
    offset += length;
  }
  return probe;
}

export function detectDelimiter(path: string, probe: Uint8Array, sourceEnded: boolean, dialect?: ProbeDialect): CsvDelimiter {
  return requireDelimiter(path, scanDelimiterScores(probe, sourceEnded, dialect), probe, sourceEnded, dialect);
}

export function detectBufferDelimiter(
  input: NodeJS.TypedArray | DataView,
  path: string,
  final: boolean,
  dialect?: ProbeDialect,
  stripBom = false,
): CsvDelimiter {
  const prefix = new Uint8Array(input.buffer, input.byteOffset, Math.min(input.byteLength, FILE_PROBE_SIZE));
  const probe = stripBom && hasUtf8Bom(prefix) ? prefix.subarray(UTF8_BOM.length) : prefix;
  return detectDelimiter(path, probe, final && input.byteLength <= FILE_PROBE_SIZE, dialect);
}

/** Detect the encoding and, when requested, score delimiters on the same prefix. */
export const probeCsvFileFormat: CsvFileProbe = (path, prefix, sourceEnded, delimiter, dialect) => {
  const { bytes, encoding, skipBytes, scores } = scanCsvFileFormat(prefix, sourceEnded, delimiter === 'auto', dialect);
  return { encoding, delimiter: scores === undefined ? delimiter : requireDelimiter(path, scores, bytes, sourceEnded, dialect), skipBytes };
};

interface CsvFormatSample {
  bytes: Uint8Array;
  encoding: ReturnType<CsvFileProbe>['encoding'];
  hasBom: boolean;
  skipBytes: number;
  scores?: DelimiterScores;
}

/** When scoring delimiters, structural bytes exclude the BOM and use UTF-8 for UTF-16 input. */
export function scanCsvFileFormat(
  prefix: Uint8Array,
  sourceEnded: boolean,
  scoreDelimiters: boolean,
  dialect?: ProbeDialect,
): CsvFormatSample {
  let bytes = prefix;
  let bomEncoding: 'utf-16le' | 'utf-16be' | 'utf8' | undefined;
  let skipBytes = 0;
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0)
    || (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff)
  ) {
    throw new Error('automatic encoding detection does not support UTF-32; transcode the input to UTF-8');
  }
  if (hasUtf8Bom(bytes)) {
    bomEncoding = 'utf8';
    skipBytes = UTF8_BOM.length;
    bytes = bytes.subarray(skipBytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    bomEncoding = 'utf-16le';
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    bomEncoding = 'utf-16be';
  }
  if (bomEncoding !== undefined) {
    if (!scoreDelimiters) {
      return { bytes, encoding: bomEncoding, hasBom: true, skipBytes };
    }
    if (bomEncoding !== 'utf8') {
      // Score whole UTF-16 characters. The replay decoder consumes the original BOM.
      const text = new TextDecoder(bomEncoding).decode(bytes, { stream: !sourceEnded });
      bytes = new TextEncoder().encode(text);
    }
  }
  const customDialect = scoreDelimiters && (dialect?.quote === false || dialect?.recordDelimiter !== undefined);
  const candidateCount = DELIMITER_CANDIDATES.length;
  const counts = scoreDelimiters && !customDialect ? new Uint32Array(2 * candidateCount + 2) : undefined;
  const encodingCode = native.symbols.csv_probe_format_v3(
    bytes.length === 0 ? EMPTY_BUFFER : bytes,
    bytes.length,
    sourceEnded,
    bomEncoding === undefined,
    counts === undefined ? null : ptr(counts),
  );
  const encoding = bomEncoding ?? PROBED_BYTE_ENCODINGS[encodingCode];
  if (encoding === undefined) {
    throw new Error('NUL in encoding probe: specify the encoding explicitly');
  }
  const hasBom = bomEncoding !== undefined;
  if (customDialect) {
    return { bytes, encoding, hasBom, skipBytes, scores: scanDelimiterScores(bytes, sourceEnded, dialect) };
  }
  const scores = counts === undefined ? undefined : {
    stableCounts: counts.subarray(0, candidateCount),
    quotedFields: counts.subarray(candidateCount, 2 * candidateCount),
    hasCompleteRecords: (counts[2 * candidateCount] ?? 0) > 0,
    hasSeparator: counts[2 * candidateCount + 1] === 1,
  };
  return { bytes, encoding, hasBom, skipBytes, scores };
}

function requireDelimiter(
  path: string,
  scores: DelimiterScores,
  sample: Uint8Array,
  sourceEnded: boolean,
  dialect?: ProbeDialect,
): CsvDelimiter {
  const result = selectDelimiter(path, scores);
  if ('delimiter' in result) {
    return result.delimiter;
  }
  if (sourceEnded && !scores.hasSeparator) {
    if (sample.every((byte) => byte === 0x0a || byte === 0x0d)) {
      return ',';
    }
    // The ranking pass stops after 128 records. Confirm the whole payload before
    // defaulting to a comma for records without separators.
    const fullScores = scanDelimiterScores(sample, true, dialect, Infinity);
    if (fullScores.hasCompleteRecords && !fullScores.hasSeparator) {
      return ',';
    }
  }
  switch (result.reason) {
    case 'no-records':
      throw new Error(
        `delimiter auto-detection failed: the ${
          String(FILE_PROBE_SIZE)
        }-byte probe contains no complete non-empty row; specify delimiter explicitly`,
      );
    case 'no-stable-separator':
      throw new Error(
        'delimiter auto-detection failed: no supported delimiter has a stable positive count across the probe rows; specify delimiter explicitly',
      );
    case 'ambiguous':
      throw delimiterAmbiguityError(result.candidates);
    case 'weak-separator':
      throw new Error(`delimiter auto-detection could not confirm ${JSON.stringify(result.candidate)}; specify delimiter explicitly`);
  }
}

type DelimiterChoice =
  | { delimiter: CsvDelimiter; extensionHint?: string; extensionBrokeTie?: true; }
  | { reason: 'no-records' | 'no-stable-separator'; }
  | { reason: 'weak-separator'; candidate: CsvDelimiter; }
  | { reason: 'ambiguous'; candidates: readonly CsvDelimiter[]; conflictingHint?: true; };

export function delimiterAmbiguityError(candidates: readonly CsvDelimiter[]): Error {
  return new Error(
    `delimiter auto-detection is ambiguous between ${
      candidates.map((candidate) => JSON.stringify(candidate)).join(', ')
    }; specify delimiter explicitly`,
  );
}

export function selectDelimiter(path: string, scores: DelimiterScores): DelimiterChoice {
  if (!scores.hasCompleteRecords) {
    return { reason: 'no-records' };
  }

  const stableCandidates: StableDelimiterCandidate[] = [];
  for (const [candidateIndex, candidate,] of DELIMITER_CANDIDATES.entries()) {
    const separatorCount = scores.stableCounts[candidateIndex] ?? 0;
    if (separatorCount === 0) {
      continue;
    }
    stableCandidates.push({ delimiter: candidate.delimiter, separatorCount, quotedFields: scores.quotedFields[candidateIndex] ?? 0 });
  }

  if (stableCandidates.length === 0) {
    return { reason: 'no-stable-separator' };
  }

  const bestQuoteCount = Math.max(...stableCandidates.map((candidate) => candidate.quotedFields));
  const bestQuotedCandidates = stableCandidates.filter((candidate) => candidate.quotedFields === bestQuoteCount);
  const extension = extname(stripCompressionExtension(path.toLowerCase()));
  const extensionHint = delimiterFromExtension(extension);
  const confirmedHint = stableCandidates.find((candidate) => candidate.delimiter === extensionHint);
  if (confirmedHint !== undefined) {
    if (confirmedHint.quotedFields === bestQuoteCount) {
      return {
        delimiter: confirmedHint.delimiter,
        extensionHint: extension,
        ...(bestQuotedCandidates.length > 1 ? { extensionBrokeTie: true } : {}),
      };
    }
    return {
      reason: 'ambiguous',
      candidates: [confirmedHint.delimiter, ...bestQuotedCandidates.map((candidate) => candidate.delimiter)],
      conflictingHint: true,
    };
  }
  // Unquoted email addresses can give @ a stable count in a file with another separator.
  const preferredCandidates = bestQuotedCandidates.filter((candidate) => candidate.delimiter !== '@');
  const candidates = preferredCandidates.length === 0 ? bestQuotedCandidates : preferredCandidates;
  const maximumSeparatorCount = Math.max(...candidates.map((candidate) => candidate.separatorCount));
  const strongestCandidates = candidates.filter((candidate) => candidate.separatorCount === maximumSeparatorCount);
  const [strongest,] = strongestCandidates;
  if (strongest !== undefined && strongestCandidates.length === 1) {
    const { delimiter, quotedFields, separatorCount } = strongest;
    if (
      separatorCount === 1 && (delimiter === '@' || delimiter === ':' || delimiter === '^' || delimiter === '~')
      && DELIMITER_CANDIDATES.some((candidate, index) =>
        candidate.delimiter !== delimiter && (scores.quotedFields[index] ?? 0) >= quotedFields
      )
    ) {
      return { reason: 'weak-separator', candidate: delimiter };
    }
    return { delimiter };
  }

  return { reason: 'ambiguous', candidates: strongestCandidates.map((candidate) => candidate.delimiter) };
}

export function scanDelimiterScores(
  probe: Uint8Array,
  sourceEnded: boolean,
  { quote = true, recordDelimiter }: ProbeDialect = {},
  maxRows = MAX_DELIMITER_PROBE_ROWS,
): DelimiterScores {
  const stableCounts = new Uint32Array(DELIMITER_CANDIDATES.length);
  const quotedFields = new Uint32Array(DELIMITER_CANDIDATES.length);
  let hasCompleteRecords = false;
  let hasSeparator = false;

  for (const [candidateIndex, { byte: delimiter },] of DELIMITER_CANDIDATES.entries()) {
    let rows = 0;
    let rowStart = 0;
    let separators = 0;
    let completeQuotes = 0;
    let quoted = false;

    function finishRecord() {
      if (rows === 0) {
        stableCounts[candidateIndex] = separators;
      } else if (stableCounts[candidateIndex] !== separators) {
        stableCounts[candidateIndex] = 0;
      }
      ++rows;
      hasCompleteRecords = true;
      hasSeparator ||= separators > 0;
      quotedFields[candidateIndex] = (quotedFields[candidateIndex] ?? 0) + completeQuotes;
      separators = 0;
      completeQuotes = 0;
    }

    for (let index = 0; index < probe.byteLength; ++index) {
      const byte = probe[index];
      if (quote && byte === 0x22) {
        if (quoted) {
          const next = probe[index + 1];
          if (next === 0x22) {
            ++index;
          } else {
            quoted = false;
            if (
              next === delimiter || next === 0x0a || (recordDelimiter === undefined && next === 0x0d) || (next === undefined && sourceEnded)
            ) {
              ++completeQuotes;
            }
          }
        } else if (index === rowStart || probe[index - 1] === delimiter) {
          quoted = true;
        }
      } else if (!quoted) {
        if (byte === delimiter) {
          ++separators;
        } else if (byte === 0x0a || (recordDelimiter === undefined && byte === 0x0d)) {
          if (index > rowStart) {
            finishRecord();
            if (rows === maxRows) {
              break;
            }
          }
          rowStart = index + 1;
        }
      }
    }

    if (sourceEnded && !quoted && rowStart < probe.byteLength && rows < maxRows) {
      finishRecord();
    }
  }
  return { stableCounts, quotedFields, hasCompleteRecords, hasSeparator };
}

export function isDelimiterCandidate(byte: number | undefined): boolean {
  return DELIMITER_CANDIDATES.some((candidate) => candidate.byte === byte);
}

function delimiterFromExtension(extension: string): CsvDelimiter | undefined {
  switch (extension) {
    case '.csv':
      return ',';
    case '.psv':
      return '|';
    case '.tab':
    case '.tsv':
      return '\t';
    default:
      return undefined;
  }
}

function stripCompressionExtension(path: string): string {
  for (const extension of COMPRESSION_EXTENSIONS) {
    if (path.endsWith(extension)) {
      return path.slice(0, -extension.length);
    }
  }
  return path;
}

async function* readAutoDetectedCsvFileChunks(
  path: string,
  chunkSize: number,
  readMode: FileReadMode,
  zipReadAhead: boolean,
  readAhead?: FileReadAhead,
): AsyncGenerator<Uint8Array, void> {
  const reusesBuffer = readMode === 'read-ahead';
  await using file = await open(path, 'r');
  const stats = await file.stat();
  const regularFile = stats.isFile();
  const smallRead = usesSmallPlainFileRead(readMode) ? readSmallRegularFile(file, stats, chunkSize) : undefined;
  const raw = (plainReadAhead?: FileReadAhead): AsyncIterable<Uint8Array<ArrayBuffer>> =>
    reusesBuffer && smallRead === undefined
      ? readAheadOpenFileChunks(file, chunkSize, stats, plainReadAhead)
      : file.createReadStream({ highWaterMark: chunkSize, autoClose: false, start: smallRead === undefined ? undefined : 0 });
  const iterator = regularFile ? undefined : raw()[Symbol.asyncIterator]();
  const buffered: Uint8Array<ArrayBuffer>[] = [];
  try {
    const bytes = smallRead === undefined ? undefined : await smallRead;
    const smallFile = bytes !== undefined && bytes.length <= stats.size ? bytes : undefined;
    const probeSource = { kind: 'file', path } as const;
    const compression = iterator === undefined
      ? probeCompression(smallFile ?? await readRegularFilePrefix(file, COMPRESSION_PROBE_SIZE), true, probeSource)
      : await probeStreamCompression(iterator, buffered, reusesBuffer, probeSource);
    if (compression === 'zip') {
      if (!regularFile || !(await stat(path)).isFile()) {
        throw new Error('ZIP input requires a regular file; save the archive before reading it');
      }
      // The native reader seeks through the ZIP central directory using its own file handle.
      await file.close();
      yield* readZipFileChunks(path, { format: 'zip', entry: '*' }, chunkSize, zipReadAhead, readAhead);
      return;
    }
    if (compression === 'gzip' && regularFile) {
      yield* readGzipFileChunks(file.fd, chunkSize, readMode !== 'stream');
      return;
    }
    if (compression === 'none' && !isPlainCsvFile(path)) {
      throw new Error(
        'compression auto-detection failed: no supported signature or extension and no delimited-text MIME type; specify compression explicitly (none for plain input)',
      );
    }
    if (compression === 'none' && regularFile && readMode === 'count') {
      yield* readAheadOpenFileChunks(file, chunkSize, stats);
      return;
    }
    if (compression === 'none' && smallFile !== undefined) {
      yield* closeWhileYielding(file, smallFile);
      return;
    }
    const source = iterator === undefined ? raw(compression === 'none' ? readAhead : undefined) : replayCsvFileChunks(buffered, iterator);
    if (compression === 'none') {
      yield* source;
      return;
    }
    // A Web stream can queue chunks after advancing the file iterator.
    yield* decompressChunks(reusesBuffer ? copyChunks(source) : source, compression, chunkSize);
  } finally {
    if (iterator !== undefined) {
      await closeCsvFileIterator(iterator);
    }
  }
}

function readSmallRegularFile(file: FileHandle, stats: Stats, chunkSize: number): Promise<Uint8Array> | undefined {
  // Some virtual regular files report a size of zero despite being readable.
  if (!stats.isFile() || stats.size === 0 || stats.size > Math.min(SMALL_PLAIN_FILE_MAX_BYTES, chunkSize)) {
    return undefined;
  }
  // Bun reads to EOF or the slice limit in one asynchronous task. The extra
  // byte detects growth. Reading the slice may advance the descriptor offset.
  return Bun.file(file.fd).slice(0, stats.size + 1).bytes();
}

async function* closeWhileYielding(file: FileHandle, bytes: Uint8Array): AsyncGenerator<Uint8Array, void> {
  const closing = file.close();
  // Parsing may suspend the iterator before it can await the close result.
  void closing.catch(() => {});
  try {
    if (bytes.length > 0) {
      yield bytes;
    }
  } finally {
    await closing;
  }
}

async function readRegularFilePrefix(file: FileHandle, capacity: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(capacity);
  let length = 0;
  // Positioned reads leave the file descriptor at the start for the streaming fallback.
  while (length < capacity) {
    const { bytesRead } = await file.read(bytes, length, capacity - length, length);
    if (bytesRead === 0) {
      break;
    }
    length += bytesRead;
  }
  return bytes.subarray(0, length);
}

async function* readGzipPathChunks(path: string, chunkSize: number, reuseBuffer: boolean): AsyncGenerator<Uint8Array, void> {
  await using file = await open(path, 'r');
  if ((await file.stat()).isFile()) {
    yield* readGzipFileChunks(file.fd, chunkSize, reuseBuffer);
    return;
  }
  yield* decompressChunks(file.createReadStream({ highWaterMark: chunkSize, autoClose: false }), 'gzip', chunkSize);
}

function decompressChunks(
  source: AsyncIterable<Uint8Array<ArrayBuffer>>,
  compression: Bun.CompressionFormat,
  chunkSize: number,
): ReadableStream<Uint8Array> {
  return WebReadableStream.from<NodeJS.BufferSource>(source)
    .pipeThrough(new DecompressionStream(compression, { highWaterMark: chunkSize }));
}

async function* copyChunks(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  for await (const chunk of chunks) {
    yield new Uint8Array(chunk);
  }
}

function isPlainCsvFile(path: string): boolean {
  const mime = Bun.file(path).type.split(';', 1)[0];
  return mime === 'text/csv' || mime === 'text/tab-separated-values' || mime === 'text/plain'
    || (mime === 'application/octet-stream' && /\.(?:psv|ssv|tab)$/i.test(path));
}

export function isZipSignature(prefix: Uint8Array): boolean {
  return compressionSignature(prefix) === 'zip';
}

function isPrintableZlibHeader(prefix: Uint8Array): boolean {
  const first = prefix[0] ?? 0;
  const second = prefix[1] ?? 0;
  return first >= 32 && first < 127 && second >= 32 && second < 127;
}

function decompressedCsvFileChunks(
  path: string,
  compression: Bun.CompressionFormat,
  chunkSize: number,
): ReadableStream<Uint8Array> {
  return Bun.file(path).stream().pipeThrough(
    new DecompressionStream(compression, { highWaterMark: chunkSize }),
  );
}

/** Select a reader from a bounded prefix. A live source can continue supplying evidence. */
export function probeCompression(prefix: Uint8Array, sourceEnded: true, source: CompressionProbeSource): ResolvedCompression;
export function probeCompression(
  prefix: Uint8Array,
  sourceEnded: boolean,
  source: CompressionProbeSource,
): ResolvedCompression | 'need-more';
export function probeCompression(
  prefix: Uint8Array,
  sourceEnded: boolean,
  source: CompressionProbeSource,
): ResolvedCompression | 'need-more' {
  const sample = prefix.length > COMPRESSION_PROBE_SIZE ? prefix.subarray(0, COMPRESSION_PROBE_SIZE) : prefix;
  const signature = compressionSignature(sample);
  const hasZlibHeader = isZlibHeader(sample);
  const printableZlib = hasZlibHeader && isPrintableZlibHeader(sample);
  if (
    !sourceEnded && (sample.length === 0 || signature === 'partial' || (sample.length === 1 && isZlibMethod(sample[0]))
      || (sample.length < COMPRESSION_PROBE_SIZE && printableZlib))
  ) {
    return 'need-more';
  }
  if (signature === 'zip') {
    return 'zip';
  }

  const path = source.kind === 'stream' ? undefined : source.path;
  const extensionHint = path === undefined ? undefined : compressionFromExtension(path);
  if (signature === 'gzip' || signature === 'zstd') {
    if (extensionHint !== undefined && extensionHint.format !== signature) {
      throw new Error(
        `compression auto-detection mismatch: extension ${extensionHint.extension} indicates ${extensionHint.format}, but the file signature indicates ${signature}`,
      );
    }
    return signature;
  }

  if (extensionHint !== undefined) {
    if (extensionHint.signatureRequired) {
      if (extensionHint.format === 'deflate' && hasZlibHeader) {
        return 'deflate';
      }
      if (extensionHint.extension === '.deflate') {
        throw new Error(
          'compression auto-detection is ambiguous for .deflate input; specify compression: \'deflate-raw\' when the stream has no zlib wrapper',
        );
      }
      throw new Error(
        `compression auto-detection failed: extension ${extensionHint.extension} does not match the file signature`,
      );
    }
    return extensionHint.format;
  }

  if (!hasZlibHeader) {
    return 'none';
  }
  // Plain headers such as "H,name" satisfy the two-byte zlib check.
  // Inspection also accepts text-like prefixes from unmarked files.
  if (
    (printableZlib && (path === undefined || isPlainCsvFile(path)))
    || (source.kind === 'inspection' && !sample.some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13))
  ) {
    try {
      inflateSync(sample, { finishFlush: sample.length < COMPRESSION_PROBE_SIZE ? constants.Z_FINISH : constants.Z_SYNC_FLUSH });
    } catch (error) {
      if (
        error instanceof Error && 'code' in error
        && (error.code === 'Z_DATA_ERROR' || error.code === 'Z_NEED_DICT' || error.code === 'Z_BUF_ERROR')
      ) {
        return 'none';
      }
      throw error;
    }
  }
  return 'deflate';
}

function compressionFromExtension(path: string): CompressionExtensionHint | undefined {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith('.deflate-raw')) {
    return { extension: '.deflate-raw', format: 'deflate-raw', signatureRequired: false };
  }

  const extension = extname(lowerPath);
  switch (extension) {
    case '.br':
      return { extension, format: 'brotli', signatureRequired: false };
    case '.deflate':
    case '.zlib':
    case '.zz':
      return { extension, format: 'deflate', signatureRequired: true };
    case '.gz':
    case '.gzip':
      return { extension, format: 'gzip', signatureRequired: true };
    case '.zst':
    case '.zstd':
      return { extension, format: 'zstd', signatureRequired: true };
    default:
      return undefined;
  }
}

const COMPRESSION_SIGNATURES = [
  { format: 'gzip', bytes: [0x1f, 0x8b], firstByteMask: 0xff },
  { format: 'zstd', bytes: [0x28, 0xb5, 0x2f, 0xfd], firstByteMask: 0xff },
  // Zstandard skippable frames use first bytes 0x50 through 0x5f.
  { format: 'zstd', bytes: [0x50, 0x2a, 0x4d, 0x18], firstByteMask: 0xf0 },
  { format: 'zip', bytes: [0x50, 0x4b, 3, 4], firstByteMask: 0xff },
  { format: 'zip', bytes: [0x50, 0x4b, 5, 6], firstByteMask: 0xff },
] as const;

function compressionSignature(prefix: Uint8Array): 'gzip' | 'zstd' | 'zip' | 'partial' | undefined {
  const first = prefix[0];
  if (first === undefined) {
    return undefined;
  }
  for (const { format, bytes, firstByteMask } of COMPRESSION_SIGNATURES) {
    if ((first & firstByteMask) !== bytes[0]) {
      continue;
    }
    let matched = 1;
    while (matched < bytes.length && prefix[matched] === bytes[matched]) {
      ++matched;
    }
    if (matched === bytes.length) {
      return format;
    }
    if (matched === prefix.length) {
      return 'partial';
    }
  }
  return undefined;
}

function isZlibMethod(byte = 0): boolean {
  return (byte & 0x0f) === 8 && (byte >> 4) <= 7;
}

function isZlibHeader(prefix: Uint8Array): boolean {
  const compressionMethodAndFlags = prefix[0];
  const flags = prefix[1];
  if (compressionMethodAndFlags === undefined || flags === undefined) {
    return false;
  }
  return isZlibMethod(compressionMethodAndFlags)
    && ((compressionMethodAndFlags << 8) | flags) % 31 === 0;
}
