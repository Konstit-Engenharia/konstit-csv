import { stat } from 'node:fs/promises';
import {
  compressionFromExtension,
  compressionFromPrefix,
  delimiterAmbiguityError,
  FILE_PROBE_SIZE,
  isDelimiterCandidate,
  isZipSignature,
  readCsvFileChunks,
  scanCsvFileFormat,
  scanDelimiterScores,
  selectDelimiter,
} from './file-stream.js';
import { formatBytes } from './format-bytes.js';
import {
  inspectZipArchive,
  type NestedZipArchive,
  type ZipTree,
} from './inspect-zip.js';
import {
  delimiterByte,
  hasUtf8Bom,
  resolveInputEncoding,
  UTF8_BOM,
} from './normalize.js';

export const MAX_INSPECTION_SAMPLE_SIZE = 1024 * 1024;
type InspectionCompression = Bun.CompressionFormat | 'zip' | 'none';
type FormatSource = 'explicit' | 'inferred';

interface InspectionOptions {
  readonly zipEntry?: string;
  readonly delimiter?: string;
  readonly encoding?: string;
  readonly compression?: InspectionCompression | 'auto';
  readonly sampleSize?: number;
  readonly explain?: boolean;
}

interface InspectionExplanation {
  encoding: string;
  delimiter: string;
}

interface FileInspection {
  fileSizeBytes: number;
  sampleBytes: number;
  sampleReachedEof: boolean;
  compression: InspectionCompression;
  compressionSource: FormatSource;
  zipEntry: string | null;
  zipEntries?: readonly string[];
  zipArchives?: readonly NestedZipArchive[];
  encoding: string;
  encodingSource: FormatSource;
  delimiter: string | null;
  delimiterSource: FormatSource | null;
  delimiterReason: string | null;
  lineEnding: string;
  firstRecordColumns: number | null;
  sampledRecords: number | null;
  minRecordColumns: number | null;
  maxRecordColumns: number | null;
  explanation?: InspectionExplanation;
}

export class ZipProbeError extends Error {
  constructor(
    cause: Error,
    readonly fileSizeBytes: number,
    readonly archive: ZipTree,
  ) {
    super(cause.message, { cause });
  }
}

/** Inspect a bounded sample of the CSV payload; size always refers to the file on disk. */
export async function inspectCsvFile(path: string, options: InspectionOptions = {}): Promise<FileInspection> {
  const sampleSize = options.sampleSize ?? FILE_PROBE_SIZE;
  if (!Number.isSafeInteger(sampleSize) || sampleSize < 1 || sampleSize > MAX_INSPECTION_SAMPLE_SIZE) {
    throw new RangeError('sample size must be between 1 byte and 1 MiB');
  }
  const info = await stat(path);
  if (!info.isFile()) {
    throw new Error('probe requires a regular file');
  }
  const configuredCompression = options.compression ?? 'auto';
  const compressionSource = configuredCompression === 'auto' ? 'inferred' : 'explicit';
  const readSize = sampleSize + 1;
  // Compression detection can use a longer prefix than a small CSV sample.
  const chunkSize = Math.max(64, Math.min(readSize, FILE_PROBE_SIZE + 1));
  const raw = configuredCompression === 'auto' || configuredCompression === 'none'
    ? await Bun.file(path).slice(0, configuredCompression === 'auto' ? Math.max(64, readSize) : readSize).bytes()
    : new Uint8Array(0);
  const zip = configuredCompression === 'zip' || (configuredCompression === 'auto' && isZipSignature(raw));
  if (options.zipEntry !== undefined && !zip) {
    throw new Error('--zip-entry requires a ZIP archive');
  }
  let compression: InspectionCompression = zip
    ? 'zip'
    : configuredCompression === 'auto'
    ? compressionFromPrefix(path, raw) ?? 'none'
    : configuredCompression;
  const zipInspection = compression === 'zip'
    ? await inspectZipArchive(path, {
      entry: options.zipEntry,
      chunkSize,
      readSample: (chunks) => readCompressedSample(chunks, readSize),
    })
    : undefined;
  const archive = zipInspection?.archive;
  try {
    let zipEntry: string | null = null;
    let sample = raw.subarray(0, readSize);
    if (zipInspection !== undefined) {
      const selection = zipInspection.selection;
      if ('error' in selection) {
        throw selection.error;
      }
      zipEntry = selection.zipEntry;
      sample = selection.sample;
    } else if (compression !== 'none' && compression !== 'zip') {
      try {
        sample = await readCompressedSample(readCsvFileChunks(path, { compression, chunkSize }), readSize);
      } catch (error) {
        // Two printable bytes (e.g. "H,") can satisfy the zlib header check.
        // Without a compression extension, accept plain text if inflation rejects it.
        if (
          configuredCompression !== 'auto' || compression !== 'deflate' || compressionFromExtension(path) !== undefined
          || !(error instanceof TypeError)
          || raw.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 13)
        ) {
          throw error;
        }
        compression = 'none';
      }
    }
    const eof = sample.length <= sampleSize;
    const prefix = sample.subarray(0, sampleSize);
    const format = inspectFormat(zipEntry ?? path, prefix, eof, options);
    return {
      fileSizeBytes: info.size,
      sampleBytes: prefix.byteLength,
      sampleReachedEof: eof,
      compression,
      compressionSource,
      zipEntry,
      ...(archive !== undefined
          && (archive.zipArchives !== undefined || archive.zipEntries.length > 1 || archive.zipEntries.some((entry) => entry.includes('/')))
        ? archive
        : {}),
      ...format,
    };
  } catch (error) {
    if (archive !== undefined && archive.zipEntries.length > 0 && error instanceof Error) {
      throw new ZipProbeError(error, info.size, archive);
    }
    throw error;
  }
}

async function readCompressedSample(
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  readSize: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const sample = new Uint8Array(readSize);
  let length = 0;
  for await (const chunk of chunks) {
    const take = Math.min(chunk.length, sample.length - length);
    sample.set(chunk.subarray(0, take), length);
    length += take;
    if (length === sample.length) {
      break;
    }
  }
  return sample.subarray(0, length);
}

function inspectFormat(path: string, prefix: Uint8Array, eof: boolean, options: InspectionOptions) {
  let bytes = prefix;
  let scores: ReturnType<typeof scanCsvFileFormat>['scores'];
  let hasBom = false;
  let encoding = options.encoding ?? 'auto';
  const delimiter = options.delimiter ?? 'auto';
  const encodingSource = encoding === 'auto' ? 'inferred' : 'explicit';
  if (encoding === 'auto') {
    const sample = scanCsvFileFormat(prefix, eof, true);
    bytes = sample.bytes;
    scores = sample.scores;
    encoding = sample.encoding;
    hasBom = sample.hasBom;
  } else {
    const decoder = resolveInputEncoding(encoding, delimiter);
    if (typeof decoder === 'string') {
      encoding = decoder;
      if (encoding === 'utf8' && hasUtf8Bom(bytes)) {
        bytes = bytes.subarray(UTF8_BOM.length);
      }
    } else {
      bytes = new TextEncoder().encode(decoder.decode(prefix, { stream: !eof }));
      encoding = decoder.encoding;
    }
  }
  if (delimiter !== 'auto') {
    delimiterByte(delimiter, encoding === 'latin1' ? 'latin1' : 'utf8');
  }
  const choice = delimiter === 'auto'
    ? inspectDelimiter(path, scores ?? scanDelimiterScores(bytes, eof), eof, prefix.length, options.explain)
    : { delimiter, delimiterSource: 'explicit', delimiterReason: null, detail: 'Set by --delimiter' } as const;
  const { detail, ...delimiterReport } = choice;
  const explanation = options.explain
    ? { encoding: explainEncoding(prefix, encoding, encodingSource, hasBom), delimiter: detail }
    : undefined;
  return {
    encoding,
    encodingSource,
    ...delimiterReport,
    ...inspectRecords(bytes, eof, choice.delimiter),
    ...(explanation === undefined ? {} : { explanation }),
  } as const;
}

function explainEncoding(prefix: Uint8Array, encoding: string, source: FormatSource, hasBom: boolean): string {
  if (source === 'explicit') {
    return 'Set by --encoding';
  }
  if (hasBom) {
    return 'Identified by a byte-order mark (BOM)';
  }
  if (prefix.length === 0) {
    return 'Using UTF-8 for an empty sample';
  }
  if (encoding === 'utf8') {
    return prefix.every((byte) => byte < 0x80)
      ? 'ASCII-only sample fits UTF-8, Latin-1, and Windows-1252. Using UTF-8.'
      : 'Sample bytes are consistent with UTF-8';
  }
  return encoding === 'windows-1252'
    ? 'Sample is invalid UTF-8 and contains bytes in the range 0x80–0x9F'
    : 'Sample is invalid UTF-8 and contains no bytes in the range 0x80–0x9F';
}

function inspectDelimiter(
  path: string,
  scores: ReturnType<typeof scanDelimiterScores>,
  eof: boolean,
  sampleBytes: number,
  explain: boolean | undefined,
) {
  const choice = selectDelimiter(path, scores);
  if ('delimiter' in choice) {
    let detail = 'Separator count is consistent across the records used for detection';
    if (explain && choice.extensionHint !== undefined) {
      detail = choice.extensionBrokeTie
        ? `The ${choice.extensionHint} filename hint resolved a tie in quoting evidence`
        : `Stable separator counts and quoting evidence support the ${choice.extensionHint} filename hint`;
    }
    return { delimiter: choice.delimiter, delimiterSource: 'inferred', delimiterReason: null, detail } as const;
  }
  let reason: string;
  switch (choice.reason) {
    case 'no-records':
      reason = sampleBytes === 0
        ? 'Empty payload'
        : eof
        ? 'No complete non-empty record in the payload'
        : `No complete non-empty record in the ${formatBytes(sampleBytes)} sample`;
      break;
    case 'no-stable-separator': {
      reason = scores.hasSeparator
        ? 'Separator counts vary across sampled records'
        : 'No supported separator found in sampled records';
      break;
    }
    case 'ambiguous':
      if (choice.conflictingHint) {
        throw delimiterAmbiguityError(choice.candidates);
      }
      reason = `Ambiguous between ${choice.candidates.map((c) => JSON.stringify(c)).join(' and ')}`;
      break;
    case 'weak-separator':
      reason = `Could not confirm ${JSON.stringify(choice.candidate)} from one separator per record without stronger quoting evidence`;
      break;
  }
  return { delimiter: null, delimiterSource: null, delimiterReason: reason, detail: reason } as const;
}

function inspectRecords(bytes: Uint8Array, eof: boolean, delimiter: string | null) {
  const separator = delimiter?.charCodeAt(0);
  const endings = new Set<string>();
  let quoted = false;
  let atFieldStart = true;
  let recordStart = 0;
  let columns = 1;
  let count = 0;
  let firstRecordColumns: number | null = bytes.length === 0 ? 0 : null;
  let minColumns = Infinity;
  let maxColumns = 0;
  let unknownWidth = false;

  function finishRecord(): void {
    if (count === 0 && !unknownWidth) {
      firstRecordColumns = columns;
    }
    ++count;
    minColumns = Math.min(minColumns, columns);
    maxColumns = Math.max(maxColumns, columns);
    columns = 1;
  }

  for (let i = 0; i < bytes.length; ++i) {
    const byte = bytes[i];
    if (quoted) {
      if (byte === 0x22) {
        if (bytes[i + 1] === 0x22) {
          ++i;
        } else {
          quoted = false;
        }
      }
      continue;
    }
    if (byte === 13 || byte === 10) {
      finishRecord();
      atFieldStart = true;
      if (byte === 13 && bytes[i + 1] === 10) {
        endings.add('CRLF');
        ++i;
      } else if (byte === 13 && i + 1 === bytes.length && !eof) {
        // The LF of a CRLF pair might be outside the sample.
        break;
      } else {
        endings.add(byte === 10 ? 'LF' : 'CR');
      }
      recordStart = i + 1;
      continue;
    }
    if (byte === 0x22 && atFieldStart) {
      quoted = true;
    }
    atFieldStart = separator === undefined ? isDelimiterCandidate(byte) : byte === separator;
    if (atFieldStart) {
      ++columns;
      unknownWidth ||= separator === undefined;
    }
  }
  if (eof && !quoted && recordStart < bytes.length) {
    finishRecord();
  }
  return {
    firstRecordColumns,
    lineEnding: endings.size > 1 ? 'mixed' : endings.values().next().value ?? (eof ? 'none' : 'unknown'),
    sampledRecords: unknownWidth ? null : count,
    minRecordColumns: unknownWidth || count === 0 ? null : minColumns,
    maxRecordColumns: unknownWidth || count === 0 ? null : maxColumns,
  };
}
