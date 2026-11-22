import {
  cp,
  mkdir,
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  join,
  resolve,
} from 'node:path';
import { repoRoot } from './native-target.ts';

const [filename, releaseTag,] = Bun.argv.slice(2);
if (!filename) {
  throw new Error('usage: bun scripts/pack.ts <package.tgz> [release-tag]');
}
const output = resolve(filename);
const docsRef = releaseTag || currentCommit();
if (!/^(?:[a-f0-9]{40}|v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/u.test(docsRef)) {
  throw new Error('documentation reference must be a Git commit or release tag');
}

const manifest: unknown = await Bun.file(join(repoRoot, 'package.json')).json();
if (typeof manifest !== 'object' || manifest === null || !('files' in manifest) || !Array.isArray(manifest.files)) {
  throw new Error('package.json must list the files to pack');
}
const files: readonly unknown[] = manifest.files;

const staging = await mkdtemp(join(tmpdir(), 'konstit-csv-pack-'));
try {
  for (const file of ['package.json', '.npmignore', ...files]) {
    if (typeof file !== 'string' || file === '' || file === '.' || file === '..' || file !== basename(file)) {
      throw new Error('package files must be top-level file or directory names');
    }
    if (file !== 'README.md') {
      await cp(join(repoRoot, file), join(staging, file), { recursive: true });
    }
  }

  const readme = await Bun.file(join(repoRoot, 'README.md')).text();
  const docsRoot = 'https://github.com/Konstit-Engenharia/csv-parser/blob';
  await Bun.write(join(staging, 'README.md'), readme.replaceAll(`${docsRoot}/main/`, `${docsRoot}/${docsRef}/`));
  await mkdir(dirname(output), { recursive: true });
  const child = Bun.spawn([
    process.execPath,
    'pm',
    'pack',
    '--ignore-scripts',
    '--filename',
    output,
  ], { cwd: staging, stdout: 'inherit', stderr: 'inherit' });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`package assembly failed with exit code ${String(exitCode)}`);
  }
} finally {
  await rm(staging, { force: true, recursive: true });
}

function currentCommit(): string {
  const git = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repoRoot, stderr: 'inherit' });
  if (!git.success) {
    throw new Error('could not resolve the checkout commit for the package documentation');
  }
  return git.stdout.toString().trim();
}
