// Builds the Linux x64 native library in the repository's Docker builder image.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './native-target.ts';

const image = 'konstit-csv-parser-linux-x64-builder:ubuntu-latest';
const preset = 'linux-x64-release';
const dockerDirectory = join(repoRoot, 'docker');
const buildDirectory = join(repoRoot, 'build', 'linux-x64');
const imageStamp = Bun.file(join(buildDirectory, '.builder-image-key'));

requireDocker();
run([
  'docker',
  'build',
  '--pull',
  '--platform',
  'linux/amd64',
  '--file',
  join(dockerDirectory, 'linux-x64.Dockerfile'),
  '--tag',
  image,
  dockerDirectory,
]);
const imageId = run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image], true);
// The image index digest also contains BuildKit attestation metadata.
const runtimeImage = run(['docker', 'image', 'inspect', '--format', '{{json .RootFS.Layers}} {{json .Config}}', imageId], true);
const imageKey = new Bun.CryptoHasher('sha256').update(runtimeImage).digest('hex');

const build = ['cmake', '--build', '--preset', preset];
if (!existsSync(join(buildDirectory, 'CMakeCache.txt')) || !(await imageStamp.exists()) || await imageStamp.text() !== imageKey) {
  runInBuilder(['cmake', '--fresh', '--preset', preset]);
  build.push('--clean-first');
}
runInBuilder(build);
await Bun.write(imageStamp, imageKey);

function requireDocker(): void {
  const result = Bun.spawnSync({
    cmd: ['docker', 'info'],
    cwd: repoRoot,
    stderr: 'ignore',
    stdout: 'ignore',
  });
  if (!result.success) {
    throw new Error('Docker is unavailable; install Docker and start its daemon before building the Linux x64 prebuild');
  }
}

function runInBuilder(command: readonly string[]): void {
  run([
    'docker',
    'run',
    '--platform',
    'linux/amd64',
    '--rm',
    '--mount',
    `type=bind,source=${repoRoot},target=/work`,
    '--workdir',
    '/work',
    imageId,
    ...command,
  ]);
}

function run(command: readonly string[], captureOutput = false): string {
  console.log(`$ ${command.join(' ')}`);
  const result = Bun.spawnSync({
    cmd: [...command],
    cwd: repoRoot,
    stderr: 'inherit',
    stdout: captureOutput ? 'pipe' : 'inherit',
  });
  if (!result.success) {
    throw new Error(`${command[0] ?? 'command'} failed with exit code ${String(result.exitCode)}`);
  }
  return result.stdout?.toString().trim() ?? '';
}
