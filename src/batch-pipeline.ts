import {
  EMPTY_BUFFER,
  native,
  type NativePointer,
  u64ToSafeNumber,
} from './native.js';
import { normalizeChunk } from './normalize.js';

interface PipelineLifetime {
  readonly handle: NativePointer;
  // Keep the parser owner alive until the worker is joined, even on abandonment.
  readonly parserOwner: object;
  input: NodeJS.TypedArray | DataView | undefined;
}

function closePipeline(lifetime: PipelineLifetime): void {
  native.symbols.csv_parser_batch_pipeline_destroy(lifetime.handle);
  lifetime.input = undefined;
}

const finalizer = new FinalizationRegistry<PipelineLifetime>(closePipeline);

export class BatchPipeline implements Disposable {
  readonly #lifetime: PipelineLifetime;
  readonly #offsets: BigUint64Array;
  readonly #parser: NativePointer;

  static start(parser: NativePointer, owner: object, compactOffsets?: BigUint64Array): BatchPipeline | undefined {
    const offsets = compactOffsets ?? new BigUint64Array(1);
    const handle = native.symbols.csv_parser_batch_pipeline_start(parser, compactOffsets !== undefined);
    return handle === null ? undefined : new BatchPipeline(handle, parser, owner, offsets);
  }

  private constructor(handle: NativePointer, parser: NativePointer, owner: object, offsets: BigUint64Array) {
    this.#lifetime = { handle, parserOwner: owner, input: undefined };
    this.#offsets = offsets;
    this.#parser = parser;
    finalizer.register(this, this.#lifetime, this);
  }

  readonly recycle = (batch: NativePointer): void => {
    native.symbols.csv_parser_batch_pipeline_recycle(this.#lifetime.handle, batch);
  };

  #submit(input: Uint8Array, final: boolean): void {
    const bytes = normalizeChunk(input);
    if (!native.symbols.csv_parser_batch_pipeline_submit(this.#lifetime.handle, bytes, bytes, final)) {
      throw new Error('failed to submit the next native CSV batch');
    }
    // The parsing thread borrows the chunk until take or destroy returns.
    this.#lifetime.input = bytes;
  }

  /** Transfers ownership of each nonempty batch to the caller. */
  async *batches(
    chunks: AsyncIterator<Uint8Array, void>,
    first: Uint8Array,
    remaining: number | undefined,
    validate: ((final: boolean) => void) | undefined,
    finishAtLimit: (() => void) | undefined,
  ): AsyncGenerator<NativePointer, void> {
    let final = false;
    this.#submit(first, final);
    while (true) {
      const lastWrite = final;
      const batch = native.symbols.csv_parser_batch_pipeline_take(this.#lifetime.handle, this.#offsets);
      this.#lifetime.input = undefined;
      if (batch === null) {
        throw new Error(
          `native CSV parser failed: ${native.symbols.csv_parser_last_error(this.#parser) ?? 'native parser error unavailable'}`,
        );
      }
      let rowCount: number;
      let atLimit: boolean;
      try {
        // Schema inspection must finish before the worker resumes using the parser.
        validate?.(lastWrite);
        rowCount = u64ToSafeNumber(native.symbols.csv_batch_row_count(batch), 'CSV batch row count');
        atLimit = remaining === rowCount;
        if (atLimit && !lastWrite) {
          finishAtLimit?.();
        }
      } catch (error) {
        native.symbols.csv_batch_destroy(batch);
        throw error;
      }
      let nextFailure: { error: unknown; } | undefined;
      if (!lastWrite && !atLimit) {
        try {
          // The byte reader may reuse its previous buffer after advancing.
          const next = await chunks.next();
          final = next.done === true;
          this.#submit(next.done === true ? EMPTY_BUFFER : next.value, final);
        } catch (error) {
          // Report an error from read-ahead after delivering the current batch.
          nextFailure = { error };
        }
      }
      if (rowCount > 0) {
        yield batch;
      } else {
        this.recycle(batch);
      }
      if (nextFailure !== undefined) {
        throw nextFailure.error;
      }
      if (lastWrite || atLimit) {
        return;
      }
      if (remaining !== undefined) {
        remaining -= rowCount;
      }
    }
  }

  [Symbol.dispose](): void {
    if (finalizer.unregister(this)) {
      closePipeline(this.#lifetime);
    }
  }
}
