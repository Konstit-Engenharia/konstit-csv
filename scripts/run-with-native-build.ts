import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  currentNativeBuildDir,
  currentNativeTargetName,
  nativeLibraryFileName,
} from './native-target.ts';

await (import.meta.main ? main() : Promise.resolve());

async function main(): Promise<void> {
  const [command, ...args] = Bun.argv.slice(2);
  if (command === undefined) {
    throw new Error('usage: bun scripts/run-with-native-build.ts <command> [args...]');
  }

  const libraryPath = process.env['CSV_NATIVE_LIBRARY_PATH'] ?? requireNativeBuildLibraryPath();
  console.error(`Native library: ${libraryPath}`);

  const child = Bun.spawn([command, ...args], {
    env: { ...process.env, CSV_NATIVE_LIBRARY_PATH: libraryPath },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exitCode = await child.exited;
}

export function requireNativeBuildLibraryPath(): string {
  const target = currentNativeTargetName();
  const fileName = nativeLibraryFileName(target);
  const buildDirectory = currentNativeBuildDir();
  const libraryPath = [
    join(buildDirectory, fileName),
    join(buildDirectory, 'Release', fileName),
  ].find((candidate) => existsSync(candidate));
  if (libraryPath === undefined) {
    throw new Error(`native library not found for ${target}; run bun run build:native first`);
  }
  return libraryPath;
}
