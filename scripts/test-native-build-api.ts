// Runs the Bun test suite with coverage against the current host's newly built native library.
import {
  currentNativeTargetName,
  repoRoot,
} from './native-target.ts';
import { requireNativeBuildLibraryPath } from './run-with-native-build.ts';

const child = Bun.spawn([
  process.execPath,
  'test',
  '--dots',
  '--coverage',
], {
  cwd: repoRoot,
  env: {
    ...process.env,
    CSV_NATIVE_LIBRARY_PATH: requireNativeBuildLibraryPath(),
  },
  stderr: 'inherit',
  stdin: 'ignore',
  stdout: 'inherit',
});
const exitCode = await child.exited;
if (exitCode !== 0) {
  throw new Error(`Bun tests against ${currentNativeTargetName()} build failed with exit code ${String(exitCode)}`);
}
