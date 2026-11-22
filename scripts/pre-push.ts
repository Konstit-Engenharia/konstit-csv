import { packagedNativeTargets } from './native-target.ts';

await (import.meta.main ? main({ checkOnly: Bun.argv[2] === '--check-only' }) : Promise.resolve());

export interface PrePushDependencies {
  readonly checkOnly?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly run?: typeof run;
}

export async function main(dependencies: PrePushDependencies = {}): Promise<void> {
  const runCommand = dependencies.run ?? run;
  const platform = dependencies.platform ?? process.platform;
  const bun = process.execPath;
  await runCommand([bun, 'run', 'build:native'], 'build native libraries');
  if (platform === 'darwin') {
    await runCommand([bun, 'run', 'build:native:linux'], 'build the Linux x64 library');
  }
  await runCommand([bun, 'run', 'fmt:check'], 'check formatting');
  await runCommand([bun, 'run', 'fmt:native:check'], 'check native formatting');
  await runCommand([bun, 'run', 'lint'], 'check types and lint');
  await runCommand([bun, 'run', 'test:source-native'], 'check coverage against the native build');
  await runCommand([bun, 'scripts/test-native.ts'], 'run native tests');
  if (dependencies.checkOnly === true) {
    return;
  }

  const targets = platform === 'darwin' ? packagedNativeTargets : ['linux-x64'];
  await runCommand([bun, 'run', 'stage:native', ...targets], 'stage native prebuilds');
}

export async function run(command: string[], label: string): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: process.cwd(),
    stderr: 'inherit',
    stdin: 'ignore',
    stdout: 'inherit',
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`${label} failed with exit code ${String(exitCode)}`);
  }
}
