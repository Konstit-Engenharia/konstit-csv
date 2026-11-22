import { isZipSignature } from './file-stream.js';
import {
  AmbiguousZipGlobError,
  isZipMember,
  MAX_NESTED_ZIP_DEPTH,
  openNestedZip,
  withZipEntry,
} from './zip-entry.js';
import {
  readZipDirectory,
  type ZipSource,
} from './zip-reader.js';

export interface ZipTree {
  readonly zipEntries: readonly string[];
  readonly zipArchives?: readonly NestedZipArchive[];
}

export type NestedZipArchive = { readonly path: string; } & (ZipTree | { readonly error: string; });

interface ZipEntrySample {
  readonly zipEntry: string;
  readonly sample: Uint8Array<ArrayBuffer>;
}

interface ZipEntryRequest {
  readonly entry?: string;
  readonly chunkSize: number;
  readonly readSample: (chunks: Iterable<Uint8Array>) => Promise<Uint8Array<ArrayBuffer>>;
}

interface ZipInspection {
  readonly archive?: ZipTree;
  readonly selection: ZipEntrySample | { readonly error: unknown; };
}

export async function inspectZipArchive(path: string, request: ZipEntryRequest): Promise<ZipInspection> {
  const archive = request.entry === undefined ? await inspectZipTree(path) : undefined;
  try {
    await using resources = new AsyncDisposableStack();
    const selection = await withZipEntry(path, { format: 'zip', entry: request.entry ?? '*' }, resources, async (reader, prefix) => {
      const entry = reader.entryName;
      if (archive?.zipArchives?.some((nested) => nested.path === entry && 'zipEntries' in nested)) {
        throw new Error('Selected entry is a nested ZIP archive');
      }
      const sample = await request.readSample(reader.chunks(request.chunkSize));
      if (isZipMember(entry) && isZipSignature(sample)) {
        throw new Error('Selected entry is a nested ZIP archive');
      }
      return { zipEntry: prefix + entry, sample };
    });
    return { archive, selection };
  } catch (error) {
    if (archive !== undefined) {
      return { archive, selection: { error } };
    }
    if (error instanceof AmbiguousZipGlobError) {
      return { selection: { error } };
    }
    try {
      return { archive: await inspectZipTree(path), selection: { error } };
    } catch {
      // Listing is a diagnostic. Keep the selection error if the directory cannot be read.
      return { selection: { error } };
    }
  }
}

async function inspectZipTree(source: ZipSource, depth = 0): Promise<ZipTree> {
  const zipEntries = readZipDirectory(source);
  const zipArchives: NestedZipArchive[] = [];
  for (const entry of new Set(zipEntries.filter(isZipMember))) {
    if (depth >= MAX_NESTED_ZIP_DEPTH) {
      zipArchives.push({ path: entry, error: `ZIP nesting exceeds ${MAX_NESTED_ZIP_DEPTH} levels` });
      continue;
    }
    try {
      await using resources = new AsyncDisposableStack();
      const innerSource = await openNestedZip(source, { format: 'zip', entry }, resources);
      const tree = await inspectZipTree(innerSource, depth + 1);
      zipArchives.push({ path: entry, ...tree });
    } catch (error) {
      zipArchives.push({ path: entry, error: nestedArchiveError(error) });
    }
  }
  return { zipEntries, ...(zipArchives.length === 0 ? {} : { zipArchives }) };
}

function nestedArchiveError(error: unknown): string {
  return error instanceof Error && error.message.startsWith('native ZIP reader failed: ')
    ? error.message
    : 'Failed to read nested ZIP archive';
}
