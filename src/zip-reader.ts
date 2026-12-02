import { setImmediate } from 'node:timers/promises';
import {
  native,
  type Pointer,
  requirePtr,
  toArrayBuffer,
  u64ToSafeNumber,
} from './native.js';
import type { CsvZipCompression } from './types.js';

type ZipReaderPointer = Pointer | bigint;
const verifiedZipHandle = Symbol('verified ZIP handle');

export interface VerifiedNestedZip {
  readonly [verifiedZipHandle]: () => ZipReaderPointer;
}

export type ZipSource = string | VerifiedNestedZip;

const DEFAULT_MAXIMUM_DECOMPRESSED_BYTES = 64 * 1024 * 1024 * 1024;
const DEFAULT_MAXIMUM_COMPRESSION_RATIO = 1_000;
const ZIP_READER_READING = 0;
const ZIP_READER_DONE = 1;
const ZIP_READER_ERROR = 2;

interface NativeZipResource {
  readonly handle: ZipReaderPointer;
  buffers: readonly [Uint8Array, Uint8Array, Uint8Array] | undefined;
}

const nativeZipReaderFinalizer = new FinalizationRegistry<NativeZipResource>(destroyNativeZipReader);

function destroyNativeZipReader(resource: NativeZipResource): void {
  native.symbols.csv_zip_reader_destroy(resource.handle);
  resource.buffers = undefined;
}

export class NativeZipReader {
  #resource: NativeZipResource | null;

  constructor(source: ZipSource, options: CsvZipCompression) {
    if (options.entry.length === 0) {
      throw new Error('ZIP entry name must not be empty');
    }

    const entry = Buffer.from(options.entry);
    const maximumOutputSize = positiveSafeInteger(
      options.maxDecompressedBytes ?? DEFAULT_MAXIMUM_DECOMPRESSED_BYTES,
      'ZIP maximum decompressed byte count',
    );
    const maximumCompressionRatio = positiveUint32(
      options.maxCompressionRatio ?? DEFAULT_MAXIMUM_COMPRESSION_RATIO,
      'ZIP maximum compression ratio',
    );
    const handle = typeof source === 'string'
      ? native.symbols.csv_zip_reader_create(zipPathBytes(source), entry, entry, BigInt(maximumOutputSize), maximumCompressionRatio)
      : native.symbols.csv_zip_reader_create_nested(
        source[verifiedZipHandle](),
        entry,
        entry,
        BigInt(maximumOutputSize),
        maximumCompressionRatio,
      );
    if (handle === null) {
      throw new Error('failed to create native ZIP reader');
    }

    this.#resource = { handle, buffers: undefined };
    nativeZipReaderFinalizer.register(this, this.#resource, this);
    if (this.status === ZIP_READER_ERROR) {
      const message = this.lastError();
      this.close();
      throw new Error(`native ZIP reader failed: ${message}`);
    }
  }

  get status(): number {
    return native.symbols.csv_zip_reader_status(this.#requireHandle());
  }

  get entryName(): string {
    const length = new Uint32Array(1);
    const name = native.symbols.csv_zip_reader_entry_name(this.#requireHandle(), length);
    return Buffer.from(toArrayBuffer(requirePtr(name), 0, length[0])).toString('utf8');
  }

  /** Open a seekable source after checking the enclosing entry's size and CRC. */
  async verifyNestedArchive(): Promise<VerifiedNestedZip> {
    while (true) {
      const status = native.symbols.csv_zip_reader_verify_nested_archive(this.#requireHandle());
      if (status === ZIP_READER_DONE) {
        return { [verifiedZipHandle]: () => this.#requireHandle() };
      }
      if (status !== ZIP_READER_READING) {
        throw new Error(`native ZIP reader failed: ${this.lastError() || 'ZIP entry verification is incomplete'}`);
      }
      await setImmediate();
    }
  }

  enableReadAhead(chunkSize: number): void {
    native.symbols.csv_zip_reader_enable_read_ahead(this.#requireHandle(), chunkSize);
  }

  read(output: Uint8Array): number {
    return u64ToSafeNumber(
      native.symbols.csv_zip_reader_read(this.#requireHandle(), output, output),
      'ZIP decompressed chunk length',
    );
  }

  lastError(): string {
    return native.symbols.csv_zip_reader_last_error(this.#requireHandle())?.toString() ?? 'ZIP reader error unavailable';
  }

  *chunks(outputSize: number, readAhead = false, parallel = false): Generator<Uint8Array, void> {
    const resource = this.#requireResource();
    if (readAhead && parallel && native.symbols.csv_zip_reader_can_read_parallel(resource.handle, outputSize)) {
      const buffers = [new Uint8Array(outputSize), new Uint8Array(outputSize), new Uint8Array(outputSize)] as const;
      if (native.symbols.csv_zip_reader_start_parallel(resource.handle, ...buffers, outputSize)) {
        // Explicit close and finalization join the writer while these buffers are still alive.
        resource.buffers = buffers;
      }
    }
    // File parsers consume the chunk before advancing. Raw byte iterators can retain it.
    const buffers = resource.buffers;
    const reusableBuffer = readAhead && buffers === undefined ? new Uint8Array(outputSize) : undefined;
    let startProducer = readAhead && buffers === undefined;
    let slot = 0;
    while (true) {
      const output = buffers?.[slot] ?? reusableBuffer ?? new Uint8Array(outputSize);
      const written = this.read(output);
      const status = this.status;
      if (status === ZIP_READER_ERROR) {
        throw new Error(`native ZIP reader failed: ${this.lastError()}`);
      }
      if (written > output.byteLength) {
        throw new Error('native ZIP reader returned an invalid output length');
      }
      if (written !== 0) {
        yield output.subarray(0, written);
      }
      if (status === ZIP_READER_DONE) {
        return;
      }
      if (written === 0) {
        throw new Error('native ZIP reader made no progress');
      }
      // A sample or a limited CLI read can finish after the first chunk.
      if (startProducer) {
        this.enableReadAhead(outputSize);
        startProducer = false;
      }
      slot = (slot + 1) % 3;
    }
  }

  close(): void {
    const resource = this.#resource;
    if (resource === null) {
      return;
    }
    this.#resource = null;
    nativeZipReaderFinalizer.unregister(this);
    destroyNativeZipReader(resource);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #requireHandle(): ZipReaderPointer {
    return this.#requireResource().handle;
  }

  #requireResource(): NativeZipResource {
    if (this.#resource === null) {
      throw new Error('native ZIP reader is closed');
    }
    return this.#resource;
  }
}

/** Read the names recorded in the central directory without opening an entry. */
export function readZipDirectory(source: ZipSource): string[] {
  const handle = typeof source === 'string'
    ? native.symbols.csv_zip_directory_open(zipPathBytes(source))
    : native.symbols.csv_zip_directory_open_nested(source[verifiedZipHandle]());
  if (handle === null) {
    throw new Error('failed to open native ZIP directory');
  }
  try {
    const names: string[] = [];
    const length = new Uint32Array(1);
    for (
      let name = native.symbols.csv_zip_directory_next(handle, length);
      name !== null;
      name = native.symbols.csv_zip_directory_next(handle, length)
    ) {
      // The native reader reuses the name buffer on the next call.
      names.push(Buffer.from(toArrayBuffer(name, 0, length[0])).toString('utf8'));
    }
    if (native.symbols.csv_zip_reader_status(handle) === ZIP_READER_ERROR) {
      const message = native.symbols.csv_zip_reader_last_error(handle)?.toString() ?? 'ZIP reader error unavailable';
      throw new Error(`native ZIP reader failed: ${message}`);
    }
    return names;
  } finally {
    native.symbols.csv_zip_reader_destroy(handle);
  }
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function zipPathBytes(path: string): Buffer<ArrayBuffer> {
  if (path.includes('\0')) {
    throw new Error('ZIP path must not contain a null byte');
  }
  return Buffer.from(`${path}\0`);
}

function positiveUint32(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0 || value > 0xffff_ffff) {
    throw new RangeError(`${label} must be an integer from 1 through 4294967295`);
  }
  return value;
}
