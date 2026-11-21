import { createWriteStream } from 'node:fs';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isZipSignature } from './file-stream.js';
import {
  NativeZipReader,
  readZipDirectory,
} from './zip-reader.js';

const MAX_NESTED_ZIP_DEPTH = 32;
const ZIP_COPY_CHUNK_SIZE = 64 * 1024;
const ZIP_ENTRY_SEPARATOR = '!/';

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

type ZipSelection = ZipEntrySample | { readonly error: unknown; };

interface ZipInspection {
  readonly archive?: ZipTree;
  readonly selection: ZipSelection;
}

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

export async function inspectZipArchive(path: string, request: ZipEntryRequest): Promise<ZipInspection> {
  const archive = request.entry === undefined ? await inspectZipTree(path) : undefined;
  try {
    const selection = request.entry === undefined
      ? await sampleZipEntry(path, '*', request, archive)
      : await sampleRequestedEntry(path, request.entry, request, 0, '');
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

async function sampleRequestedEntry(
  path: string,
  entry: string,
  request: ZipEntryRequest,
  depth: number,
  prefix: string,
): Promise<ZipEntrySample> {
  const hasBoundary = hasZipBoundary(entry);
  const isPattern = isZipGlob(entry);
  const zipEntries = hasBoundary || isPattern ? readZipDirectory(path) : undefined;
  const exact = zipEntries?.includes(entry) === true;
  const nested = hasBoundary && !exact && zipEntries !== undefined ? nestedZipRoute(zipEntries, entry) : undefined;
  if (nested === undefined) {
    const member = isPattern && !exact && zipEntries !== undefined ? matchZipGlob(zipEntries, entry, prefix) : entry;
    const selection = await sampleZipEntry(path, member, request);
    return { ...selection, zipEntry: prefix + selection.zipEntry };
  }
  const [archive,] = nested.archives;
  if (nested.archives.length === 1) {
    return inspectNestedMember(
      path,
      archive,
      depth,
      (innerPath) => sampleRequestedEntry(innerPath, nested.entry, request, depth + 1, `${prefix}${archive}${ZIP_ENTRY_SEPARATOR}`),
    );
  }

  const matches = await findNestedZipMatches(path, nested, depth);
  const [match,] = matches;
  if (match === undefined) {
    throw new Error('ZIP entry glob did not match any files');
  }
  if (matches.length > 1) {
    throw new AmbiguousZipGlobError(matches.map(({ archives, entry }) => prefix + [...archives, entry].join(ZIP_ENTRY_SEPARATOR)).sort());
  }
  return sampleResolvedEntry(path, match, request, prefix, depth, 0);
}

async function inspectNestedMember<T>(
  path: string,
  archive: string,
  depth: number,
  inspect: (innerPath: string) => Promise<T>,
): Promise<T> {
  if (depth >= MAX_NESTED_ZIP_DEPTH) {
    throw new Error(`ZIP nesting exceeds ${MAX_NESTED_ZIP_DEPTH} levels`);
  }
  try {
    return await withNestedArchive(path, archive, inspect);
  } catch (error) {
    if (error instanceof AmbiguousZipGlobError) {
      throw error;
    }
    const message = error instanceof Error && !('path' in error) ? error.message : 'Failed to read nested ZIP archive';
    throw new Error(`Cannot open nested ZIP ${JSON.stringify(archive)}: ${message}`, { cause: error });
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

async function findNestedZipMatches(path: string, route: NestedZipRoute, depth: number): Promise<ZipMemberMatch[]> {
  const matches: ZipMemberMatch[] = [];
  for (const archive of new Set(route.archives)) {
    const resolved = await inspectNestedMember(path, archive, depth, async (innerPath) => {
      const { entry } = route;
      if (entry === '*') {
        using reader = new NativeZipReader(innerPath, { format: 'zip', entry });
        return [{ archives: [], entry: reader.entryName }];
      }
      const zipEntries = readZipDirectory(innerPath);
      if (zipEntries.includes(entry)) {
        return entry.endsWith('/') ? [] : [{ archives: [], entry }];
      }
      const nested = hasZipBoundary(entry) ? nestedZipRoute(zipEntries, entry) : undefined;
      if (nested !== undefined) {
        return findNestedZipMatches(innerPath, nested, depth + 1);
      }
      return isZipGlob(entry) ? zipGlobMatches(zipEntries, entry).map((name) => ({ archives: [], entry: name })) : [];
    });
    for (const match of resolved) {
      matches.push({ ...match, archives: [archive, ...match.archives] });
    }
  }
  return matches;
}

async function sampleResolvedEntry(
  path: string,
  match: ZipMemberMatch,
  request: ZipEntryRequest,
  prefix: string,
  depth: number,
  archiveIndex: number,
): Promise<ZipEntrySample> {
  const archive = match.archives[archiveIndex];
  if (archive === undefined) {
    const selection = await sampleZipEntry(path, match.entry, request);
    return { ...selection, zipEntry: prefix + selection.zipEntry };
  }
  return inspectNestedMember(
    path,
    archive,
    depth + archiveIndex,
    (innerPath) => sampleResolvedEntry(innerPath, match, request, `${prefix}${archive}${ZIP_ENTRY_SEPARATOR}`, depth, archiveIndex + 1),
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

async function sampleZipEntry(path: string, entry: string, request: ZipEntryRequest, archive?: ZipTree): Promise<ZipEntrySample> {
  using reader = new NativeZipReader(path, { format: 'zip', entry });
  const zipEntry = reader.entryName;
  if (archive?.zipArchives?.some((nested) => nested.path === zipEntry && 'zipEntries' in nested)) {
    throw new Error('Selected entry is a nested ZIP archive');
  }
  const sample = await request.readSample(reader.chunks(request.chunkSize));
  if (isZipMember(zipEntry) && isZipSignature(sample)) {
    throw new Error('Selected entry is a nested ZIP archive');
  }
  return { zipEntry, sample };
}

async function inspectZipTree(path: string, depth = 0): Promise<ZipTree> {
  const zipEntries = readZipDirectory(path);
  const zipArchives: NestedZipArchive[] = [];
  for (const entry of new Set(zipEntries.filter(isZipMember))) {
    if (depth >= MAX_NESTED_ZIP_DEPTH) {
      zipArchives.push({ path: entry, error: `ZIP nesting exceeds ${MAX_NESTED_ZIP_DEPTH} levels` });
      continue;
    }
    try {
      const tree = await withNestedArchive(path, entry, (innerPath) => inspectZipTree(innerPath, depth + 1));
      zipArchives.push({ path: entry, ...tree });
    } catch (error) {
      zipArchives.push({ path: entry, error: nestedArchiveError(error) });
    }
  }
  return { zipEntries, ...(zipArchives.length === 0 ? {} : { zipArchives }) };
}

async function withNestedArchive<T>(path: string, entry: string, inspect: (innerPath: string) => Promise<T>): Promise<T> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'csv-probe-zip-'));
  try {
    const temporaryPath = join(temporaryDirectory, 'entry.zip');
    {
      using reader = new NativeZipReader(path, { format: 'zip', entry });
      await pipeline(reader.chunks(ZIP_COPY_CHUNK_SIZE), createWriteStream(temporaryPath, { flags: 'wx' }));
    }
    return await inspect(temporaryPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function nestedArchiveError(error: unknown): string {
  return error instanceof Error && error.message.startsWith('native ZIP reader failed: ')
    ? error.message
    : 'Failed to read nested ZIP archive';
}

function isZipMember(path: string): boolean {
  return path.toLowerCase().endsWith('.zip');
}

function hasZipBoundary(entry: string): boolean {
  return entry.includes(ZIP_ENTRY_SEPARATOR) || /\.zip\//i.test(entry);
}

function isZipGlob(entry: string): boolean {
  return entry !== '*' && /[*?[{\\]|^!|[!+@]\(/.test(entry);
}
