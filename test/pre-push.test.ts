import {
  describe,
  expect,
  test,
} from 'bun:test';
import {
  main,
  run,
} from '../scripts/pre-push.ts';

async function rejectedError(operation: Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) {
    throw new Error('expected operation to reject');
  }
  return caught;
}

describe('pre-push checks', () => {
  test.each(['darwin', 'linux'] as const)('builds and stages the right libraries on %s', async (platform) => {
    const commands: string[][] = [];

    await main({
      platform,
      run: async (command) => {
        commands.push(command.slice(1));
      },
    });

    const targets = platform === 'darwin' ? ['darwin-arm64', 'darwin-x64', 'linux-x64'] : ['linux-x64'];
    expect(commands).toEqual([
      ['run', 'build:native'],
      ...(platform === 'darwin' ? [['run', 'build:native:linux']] : []),
      ['run', 'fmt:check'],
      ['run', 'fmt:native:check'],
      ['run', 'lint'],
      ['run', 'test:source-native'],
      ['scripts/test-native.ts'],
      ['run', 'stage:native', ...targets],
    ]);
  });

  test('runs validation without staging in check-only mode', async () => {
    const commands: string[][] = [];
    await main({
      checkOnly: true,
      platform: 'linux',
      run: async (command) => {
        commands.push(command.slice(1));
      },
    });
    expect(commands.at(-1)).toEqual(['scripts/test-native.ts']);
    expect(commands.some((command) => command.includes('stage:native'))).toBe(false);
  });

  test('skips staging when prepush validation fails', async () => {
    const labels: string[] = [];
    const failure = new Error('validation failed');

    const error = await rejectedError(main({
      run: async (_command, label) => {
        labels.push(label);
        throw failure;
      },
    }));
    expect(error).toBe(failure);
    expect(labels).toEqual(['build native libraries']);
  });

  test('runs commands and reports failures', async () => {
    await run([process.execPath, '-e', 'void 0'], 'success');
    expect((await rejectedError(run([process.execPath, '-e', 'process.exit(7)'], 'checks'))).message).toBe(
      'checks failed with exit code 7',
    );
  });
});
