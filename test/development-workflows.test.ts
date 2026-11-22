import {
  expect,
  test,
} from 'bun:test';
import {
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  currentNativeTargetName,
  nativeLibraryFileName,
  repoRoot,
} from '../scripts/native-target.ts';

const env = Object.fromEntries(
  Object.entries(process.env).filter(([key,]) => !key.startsWith('CSV_') || key === 'CSV_NATIVE_LIBRARY_PATH'),
);

test.each([
  'api-batches',
  'api-count',
  'api-rows',
  'api-shards',
  'api-strict-options',
  'api-typed-options',
  'print-first-rows',
])('runs the %s example with its bundled CSV', (name) => {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', join(repoRoot, 'examples', `${name}.ts`)], { env });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).not.toBe('');
});

test('passes the host build path to benchmarks unless a library is configured', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'konstit-csv-bench-test-'));
  try {
    const scripts = join(directory, 'scripts');
    await mkdir(scripts);
    const script = join(scripts, 'run-with-native-build.ts');
    await cp(join(repoRoot, 'scripts', 'run-with-native-build.ts'), script);
    await cp(join(repoRoot, 'scripts', 'native-target.ts'), join(scripts, 'native-target.ts'));
    const target = currentNativeTargetName();
    const filename = nativeLibraryFileName(target);
    const library = join(directory, 'build', target, filename);
    const override = join(directory, filename);
    await Bun.write(library, 'fixture');
    const command = [
      process.execPath,
      '--no-env-file',
      script,
      process.execPath,
      '-e',
      'console.log(process.env.CSV_NATIVE_LIBRARY_PATH, Bun.argv[1])',
      'argument with spaces',
    ];
    for (const configured of [undefined, override]) {
      const selected = configured ?? library;
      const result = Bun.spawnSync(command, { env: { ...env, CSV_NATIVE_LIBRARY_PATH: configured } });
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe(`Native library: ${selected}\n`);
      expect(result.stdout.toString()).toBe(`${selected} argument with spaces\n`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
