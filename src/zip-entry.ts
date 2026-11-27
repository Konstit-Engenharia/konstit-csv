import { createWriteStream } from 'node:fs';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { validateChunkSize } from './normalize.js';
import type { CsvZipCompression } from './types.js';
import {
  NativeZipReader,
  readZipDirectory,
  type VerifiedNestedZip,
  type ZipSource,
} from './zip-reader.js';

export const MAX_NESTED_ZIP_DEPTH = 32;
const ZIP_COPY_CHUNK_SIZE = 64 * 1024;
const ZIP_ENTRY_SEPARATOR = '!/';

type ReadZipEntry<T> = (reader: NativeZipReader, prefix: string) => T | Promise<T>;

interface NestedZipRoute {
  readonly archives: readonly [string, ...string[]];
  readonly entry: string;
}

interface ZipMemberMatch {
  readonly archives: readonly string[];
  readonly entry: string;
}

export class AmbiguousZipGlobError extends Error {
  constructor(readonly candidates: readonly string[]) {
    super(`ZIP entry glob matches ${candidates.length} files`);
  }
}

export async function* readZipEntryChunks(
  path: string,
  options: CsvZipCompression,
  chunkSize: number,
  readAhead = false,
  onEntryName?: (name: string) => void,
): AsyncGenerator<Uint8Array, void> {
  validateChunkSize(chunkSize);
  await using resources = new AsyncDisposableStack();
  const reader = await withZipEntry(path, options, resources, (entry) => entry);
  onEntryName?.(reader.entryName);
  yield* reader.chunks(chunkSize, readAhead);
}

/** Resolve a selector and keep its staged archives and reader open in the caller's scope. */
export async function withZipEntry<T>(
  source: ZipSource,
  options: CsvZipCompression,
  resources: AsyncDisposableStack,
  read: ReadZipEntry<T>,
  depth = 0,
  prefix = '',
): Promise<T> {
  const { entry } = options;
  const hasBoundary = hasZipBoundary(entry);
  const isPattern = isZipGlob(entry);
  const zipEntries = hasBoundary || isPattern ? readZipDirectory(source) : undefined;
  const exact = zipEntries?.includes(entry) === true;
  const nested = hasBoundary && !exact && zipEntries !== undefined ? nestedZipRoute(zipEntries, entry) : undefined;
  if (nested === undefined) {
    const member = isPattern && !exact && zipEntries !== undefined ? matchZipGlob(zipEntries, entry, prefix) : entry;
    return read(resources.use(new NativeZipReader(source, { ...options, entry: member })), prefix);
  }
  const [archive,] = nested.archives;
  if (nested.archives.length === 1) {
    return withNestedZip(
      source,
      { ...options, entry: archive },
      depth,
      resources,
      (innerSource) =>
        withZipEntry(
          innerSource,
          { ...options, entry: nested.entry },
          resources,
          read,
          depth + 1,
          `${prefix}${archive}${ZIP_ENTRY_SEPARATOR}`,
        ),
    );
  }

  const matches = await findNestedZipMatches(source, options, nested, depth);
  const [match,] = matches;
  if (match === undefined) {
    throw new Error('ZIP entry glob did not match any files');
  }
  if (matches.length > 1) {
    throw new AmbiguousZipGlobError(matches.map(({ archives, entry }) => prefix + [...archives, entry].join(ZIP_ENTRY_SEPARATOR)).sort());
  }
  return readResolvedEntry(source, match, options, resources, read, prefix, depth, 0);
}

async function withNestedZip<T>(
  source: ZipSource,
  options: CsvZipCompression,
  depth: number,
  resources: AsyncDisposableStack,
  read: (innerSource: VerifiedNestedZip) => Promise<T>,
): Promise<T> {
  if (depth >= MAX_NESTED_ZIP_DEPTH) {
    throw new Error(`ZIP nesting exceeds ${MAX_NESTED_ZIP_DEPTH} levels`);
  }
  try {
    return await read(await openNestedZip(source, options, resources));
  } catch (error) {
    if (error instanceof AmbiguousZipGlobError) {
      throw error;
    }
    const message = error instanceof Error && !('path' in error) ? error.message : 'Failed to read nested ZIP archive';
    throw new Error(`Cannot open nested ZIP ${JSON.stringify(options.entry)}: ${message}`, { cause: error });
  }
}

function matchZipGlob(zipEntries: readonly string[], pattern: string, prefix: string): string {
  const matches = zipGlobMatches(zipEntries, pattern);
  const [match,] = matches;
  if (match === undefined) {
    throw new Error('ZIP entry glob did not match any files');
  }
  if (matches.length > 1) {
    matches.sort();
    throw new AmbiguousZipGlobError(matches.map((entry) => prefix + entry));
  }
  return match;
}

function zipGlobMatches(zipEntries: readonly string[], pattern: string): string[] {
  const glob = new Bun.Glob(pattern);
  return zipEntries.filter((entry) => !entry.endsWith('/') && glob.match(entry));
}

function nestedZipRoute(zipEntries: readonly string[], entry: string): NestedZipRoute | undefined {
  const literal = nestedArchiveInPath(zipEntries, entry);
  const literalRoute: NestedZipRoute | undefined = literal === undefined
    ? undefined
    : { archives: [literal.path], entry: entry.slice(literal.path.length + literal.separator.length) };
  if (literal?.separator === ZIP_ENTRY_SEPARATOR) {
    return literalRoute;
  }

  let archives: readonly string[] | undefined;
  let explicit: NestedZipRoute | undefined;
  let implicit: NestedZipRoute | undefined;
  for (const boundary of entry.matchAll(/!\/|(?<=\.zip)\//gi)) {
    const pattern = entry.slice(0, boundary.index);
    if (!isZipGlob(pattern)) {
      continue;
    }
    archives ??= zipEntries.filter(isZipMember);
    const [first, ...others] = zipGlobMatches(archives, pattern);
    if (first === undefined) {
      continue;
    }
    const route: NestedZipRoute = { archives: [first, ...others], entry: entry.slice(boundary.index + boundary[0].length) };
    if (boundary[0] === ZIP_ENTRY_SEPARATOR) {
      explicit = route;
    } else {
      implicit = route;
    }
  }
  return explicit ?? literalRoute ?? implicit;
}

async function findNestedZipMatches(
  source: ZipSource,
  options: CsvZipCompression,
  route: NestedZipRoute,
  depth: number,
): Promise<ZipMemberMatch[]> {
  const matches: ZipMemberMatch[] = [];
  for (const archive of new Set(route.archives)) {
    await using resources = new AsyncDisposableStack();
    const resolved = await withNestedZip(source, { ...options, entry: archive }, depth, resources, async (innerSource) => {
      const { entry } = route;
      if (entry === '*') {
        using reader = new NativeZipReader(innerSource, { ...options, entry });
        return [{ archives: [], entry: reader.entryName }];
      }
      const zipEntries = readZipDirectory(innerSource);
      if (zipEntries.includes(entry)) {
        return entry.endsWith('/') ? [] : [{ archives: [], entry }];
      }
      const nested = hasZipBoundary(entry) ? nestedZipRoute(zipEntries, entry) : undefined;
      if (nested !== undefined) {
        return findNestedZipMatches(innerSource, options, nested, depth + 1);
      }
      return isZipGlob(entry) ? zipGlobMatches(zipEntries, entry).map((name) => ({ archives: [], entry: name })) : [];
    });
    for (const match of resolved) {
      matches.push({ ...match, archives: [archive, ...match.archives] });
    }
  }
  return matches;
}

async function readResolvedEntry<T>(
  source: ZipSource,
  match: ZipMemberMatch,
  options: CsvZipCompression,
  resources: AsyncDisposableStack,
  read: ReadZipEntry<T>,
  prefix: string,
  depth: number,
  archiveIndex: number,
): Promise<T> {
  const archive = match.archives[archiveIndex];
  if (archive === undefined) {
    return read(resources.use(new NativeZipReader(source, { ...options, entry: match.entry })), prefix);
  }
  return withNestedZip(
    source,
    { ...options, entry: archive },
    depth + archiveIndex,
    resources,
    (innerSource) =>
      readResolvedEntry(innerSource, match, options, resources, read, `${prefix}${archive}${ZIP_ENTRY_SEPARATOR}`, depth, archiveIndex + 1),
  );
}

function nestedArchiveInPath(
  zipEntries: readonly string[],
  entry: string,
): { path: string; separator: typeof ZIP_ENTRY_SEPARATOR | '/'; } | undefined {
  // Favor an explicit boundary, then the longest matching member name.
  let explicit: string | undefined;
  let implicit: string | undefined;
  for (const nested of zipEntries) {
    if (!isZipMember(nested)) {
      continue;
    }
    if (entry.startsWith(nested + ZIP_ENTRY_SEPARATOR) && nested.length > (explicit?.length ?? 0)) {
      explicit = nested;
    } else if (entry.startsWith(`${nested}/`) && nested.length > (implicit?.length ?? 0)) {
      implicit = nested;
    }
  }
  if (explicit !== undefined) {
    return { path: explicit, separator: ZIP_ENTRY_SEPARATOR };
  }
  return implicit === undefined ? undefined : { path: implicit, separator: '/' };
}

export async function openNestedZip(
  source: ZipSource,
  options: CsvZipCompression,
  resources: AsyncDisposableStack,
): Promise<VerifiedNestedZip> {
  using entry = new DisposableStack();
  const reader = entry.use(new NativeZipReader(source, options));
  const stored = reader.verifyStoredArchive();
  if (stored !== undefined) {
    resources.use(entry.move());
    return stored;
  }

  await using staging = new AsyncDisposableStack();
  const directory = staging.adopt(await mkdtemp(join(tmpdir(), 'csv-nested-zip-')), (name) => rm(name, { recursive: true, force: true }));
  const temporaryPath = join(directory, 'entry.zip');
  await pipeline(reader.chunks(ZIP_COPY_CHUNK_SIZE), createWriteStream(temporaryPath, { flags: 'wx' }));
  reader.assertEntryVerified();
  resources.use(staging.move());
  return { kind: 'staged', path: temporaryPath };
}

export function isZipMember(path: string): boolean {
  return path.toLowerCase().endsWith('.zip');
}

function hasZipBoundary(entry: string): boolean {
  return entry.includes(ZIP_ENTRY_SEPARATOR) || /\.zip\//i.test(entry);
}

function isZipGlob(entry: string): boolean {
  return entry !== '*' && /[*?[{\\]|^!|[!+@]\(/.test(entry);
}
