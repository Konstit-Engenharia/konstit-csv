import { invoke } from '@konstit/cli/testing';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import {
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csv } from '../src/api.ts';
import {
  csvCommand,
  runCli as runCommand,
} from '../src/cli-schema.ts';
import { csvFixturePath } from './fixtures.ts';
import { createZip } from './zip-fixture.ts';

const cliPath = join(import.meta.dir, '..', 'src', 'cli.ts');
const gzipPath = csvFixturePath('cli/input.csv.gz');
const zipPath = csvFixturePath('cli/input.zip');
const highRatioZipPath = csvFixturePath('cli/high-ratio.zip');
const equalsPath = csvFixturePath('cli/equals.csv');
const windows1252Path = csvFixturePath('cli/windows-1252.csv');
const quotedPath = csvFixturePath('cli/quoted.csv');
const strictPrefixPath = csvFixturePath('cli/strict-prefix.csv');
let temporaryDirectory: string;

beforeAll(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'csv-cli-'));
  await Bun.write(
    join(temporaryDirectory, 'large.csv'),
    `id,value\n${Array.from({ length: 10_000 }, (_, index) => `${String(index)},value-${String(index)}\n`).join('')}`,
  );
});

afterAll(async () => {
  await rm(temporaryDirectory, { force: true, recursive: true });
});

describe('csv CLI', () => {
  test('skips empty lines in strict count and lines output', async () => {
    const path = join(temporaryDirectory, 'blank-lines.csv');
    await Bun.write(path, '\r\nid,value\r\n\r\n1,""\r\n\r\n');
    const args = [path, '--strict', '--skip-empty-lines', '--chunk-size', '1'];
    const count = await runCli('count', ...args);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('2\n');
    const lines = await runCli('lines', ...args, '--json');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.toString()).toBe('["id","value"]\n["1",""]\n');
  });

  test('the executable forwards its arguments, output, and exit status', async () => {
    const originalArgs = Bun.argv.slice(2);
    const status = process.exitCode;
    using write = spyOn(Bun, 'write');
    write.mockResolvedValue(0);
    try {
      Bun.argv.splice(2, originalArgs.length, 'lines', equalsPath, '--limit', '1');
      process.exitCode = 42;
      await import('../src/cli.ts');
      expect(process.exitCode).toBe(0);
      expect(write).toHaveBeenCalledWith(Bun.stdout, 'id,value\n');
    } finally {
      Bun.argv.splice(2, Bun.argv.length - 2, ...originalArgs);
      process.exitCode = status;
    }
  });

  test('the CLI sends usage errors to process stderr by default', async () => {
    using write = spyOn(Bun, 'write');
    write.mockResolvedValue(0);
    const exitCode = await runCommand(['lines', equalsPath, '--limit=-1']);

    expect(exitCode).toBe(2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(Bun.stderr, expect.stringContaining('Run \'csv lines --help\' for usage.\n'));
  });

  test('rejects abbreviated and unknown subcommand names', async () => {
    for (const name of ['c', 'cou', 'unknown']) {
      const result = await runCli(name);
      expect(result.exitCode).toBe(2);
      expect(result.stdout.length).toBe(0);
      expect(result.stderr.toString()).toContain(`csv: unexpected argument '${name}'`);
      expect(result.stderr.toString()).toContain('Run \'csv --help\' for usage.');
    }
  });

  test('stops writing when the output stream closes', async () => {
    const exitCode = await runCommand(['lines', join(temporaryDirectory, 'large.csv')], {
      stderr: () => {
        throw new Error('unexpected diagnostic');
      },
      stdout: () => {
        return Promise.reject(Object.assign(new Error('closed pipe'), { code: 'EPIPE' }));
      },
    });
    expect(exitCode).toBe(0);
  });

  test('count and lines read their injected stdin streams', async () => {
    const input = new Blob(['id,name\n1,Ada\n']);
    const [count, lines,] = await Promise.all([
      invoke(csvCommand, ['count', '-'], { stdin: input.stream() }),
      invoke(csvCommand, ['lines', '-', '--json'], { stdin: input.stream() }),
    ]);
    expect(count).toMatchObject({ exitCode: 0, stdout: '2\n', stderr: '' });
    expect(lines).toMatchObject({ exitCode: 0, stdout: '["id","name"]\n["1","Ada"]\n', stderr: '' });
  });

  test('streams header-based projections as arrays and opts into mapped NDJSON objects', async () => {
    const path = join(temporaryDirectory, 'named-rows.csv');
    await Bun.write(path, 'id;0;state\n1; Ana ;SP\n2;Bia;RJ\n3; Caio ;SP\n');
    const args = [
      'lines',
      path,
      '--headers',
      '--chunk-size',
      '1',
      '--column-name',
      '0',
      '--column-name',
      'id',
      '--json',
      '--where',
      '{"all":[{"column":"state","regex":{"source":"^SP$"}},{"not":{"column":0,"equals":"0"}}]}',
      '--where-neq',
      '0=2',
      '--transform-json',
      '[{"columns":["0"],"steps":[{"op":"trim"},{"op":"upper"}]}]',
    ];
    const arrays = await runCli(...args);
    expect(arrays.exitCode).toBe(0);
    expect(arrays.stdout.toString()).toBe('["ANA","1"]\n["CAIO","3"]\n');
    expect(arrays.stderr.toString()).toBe('');

    const objects = await runCli(...args, '--mapped');
    expect(objects.exitCode).toBe(0);
    expect(objects.stdout.toString()).toBe('{"0":"ANA","id":"1"}\n{"0":"CAIO","id":"3"}\n');
    expect(objects.stderr.toString()).toBe('');
  });

  test.each(
    [
      [[], ['["1","Ada"]\n', '["2","Grace"]\n']],
      [['--mapped'], ['{"id":"1","name":"Ada"}\n', '{"id":"2","name":"Grace"}\n']],
    ] as const,
  )('writes NDJSON for flags %j before requesting more stdin data', async (flags, expected) => {
    const chunks = ['id,name\n1,Ada\n', '2,Grace\n'];
    let pulls = 0;
    const stdin = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[pulls++];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(Buffer.from(chunk));
      },
    }, { highWaterMark: 0 });
    const writes: { chunk: string; pulls: number; }[] = [];
    const exitCode = await runCommand([
      'lines',
      '-',
      '--headers',
      '--json',
      '--delimiter',
      ',',
      '--encoding',
      'utf8',
      '--compression',
      'none',
      ...flags,
    ], { stdin, stdout: (chunk) => writes.push({ chunk, pulls }) });
    expect(exitCode).toBe(0);
    expect(writes).toEqual(expected.map((chunk, index) => ({ chunk, pulls: index + 1 })));
  });

  test('assigns supplied headers on compressed stdin and keeps the first input record', async () => {
    const input = new Blob([Bun.gzipSync('1;Ada\n2;Grace\n')]);
    const result = await invoke(csvCommand, [
      'lines',
      '-',
      '--headers-json',
      '["id","name"]',
      '--column-name',
      'name',
    ], { stdin: input.stream() });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'Ada\nGrace\n', stderr: '' });
  });

  test('supports literal quote input, LF-only records, and native Latin-1 delimiters', async () => {
    const path = join(temporaryDirectory, 'latin1-dialect.csv');
    await Bun.write(path, Buffer.from('id§name\r\n1§"café"\r\n', 'latin1'));
    const result = await runCli(
      'lines',
      path,
      '--encoding',
      'latin1',
      '--delimiter',
      '§',
      '--no-quote',
      '--record-delimiter',
      'lf',
      '--json',
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('["id","name\\r"]\n["1","\\"café\\"\\r"]\n');
    expect(result.stderr.toString()).toBe('');
    const options = [path, '--encoding', 'latin1', '--delimiter', '§'];
    const count = await runCli('count', ...options, '--where-eq', '1=café');
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('1\n');
    const probe = await runCli('probe', ...options, '--json');
    expect(probe.exitCode).toBe(0);
    expect(JSON.parse(probe.stdout.toString())).toMatchObject({
      encoding: 'latin1',
      delimiter: '§',
      delimiterSource: 'explicit',
      firstRecordColumns: 2,
      sampledRecords: 2,
    });
    for (const command of ['count', 'lines', 'probe']) {
      expectCommandError(await runCli(command, path, '--encoding', 'utf8', '--delimiter', '§'), 'delimiter must fit in one utf8 byte');
    }
  });

  test('limits filter nesting to 128 operators, including the AND for friendly options', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const filter = JSON.stringify(nestedNotFilter(128));
    const result = await runCli('count', path, '--where', filter);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1\n');
    expectUsageError(
      await runCli('lines', path, '--headers', '--where', filter, '--where-eq', '0=id'),
      '--where nesting exceeds 128',
      'lines',
    );
  });

  test('requires a safe integer for the minimum data row count', async () => {
    const args = ['count', csvFixturePath('rfc4180/simple-lf.csv'), '--strict', '--min-data-rows'];
    expectCommandError(await runCli(...args, '9007199254740991'), 'expected at least 9007199254740991 data row(s), got 1');
    expectUsageError(
      await runCli(...args, '9007199254740992'),
      'invalid value \'9007199254740992\' for \'--min-data-rows\': integer is outside the safe range',
    );
  });

  test('accepts hexadecimal byte operands for lines JSON filters', async () => {
    const path = join(temporaryDirectory, 'binary-filter.csv');
    await Bun.write(path, Buffer.from('1,café\n2,cafe\n', 'latin1'));
    const args = ['lines', path, '--encoding', 'latin1', '--json'];
    const result = await runCli(...args, '--where', '{"column":1,"in":[{"hex":"636166c3a9"}]}');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('["1","café"]\n');
    expect(result.stderr.toString()).toBe('');
    expectUsageError(
      await runCli(...args, '--where', '{"column":1,"equals":{"hex":"a"}}'),
      '--where.equals.hex must contain complete hexadecimal byte pairs',
      'lines',
    );
  });

  test('lines accepts 64 MiB and rejects larger chunk sizes', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const result = await runCli('lines', path, '--chunk-size', '64MiB', '--limit', '1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name,total\n');
    expect(result.stderr.toString()).toBe('');
    expectUsageError(
      await runCli('lines', path, '--chunk-size', '67108865'),
      'invalid value \'67108865\' for \'--chunk-size\': expected at most 64 MiB',
      'lines',
    );
  });

  test('checks header, projection, output, and input dialect combinations', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    for (
      const [args, message,] of [
        [['--mapped', '--headers'], 'argument \'--mapped\' requires \'--json\''],
        [['--mapped', '--json'], 'argument \'--mapped\' requires one of --headers, --headers-json'],
        [['--column-name', 'name'], 'argument \'--column-name\' requires one of --headers, --headers-json'],
        [['--headers', '--headers-json', '[]'], 'arguments in group \'header-source\' cannot be used together'],
        [['--headers', '--columns', '0'], 'arguments \'--columns\' and \'--headers\' cannot be used together'],
        [['--headers-json', '["id","id"]'], 'for \'--headers-json\''],
        [['--strict', '--no-quote'], 'arguments \'--strict\' and \'--no-quote\' cannot be used together'],
        [['--strict', '--record-delimiter', 'lf'], 'arguments \'--strict\' and \'--record-delimiter\' cannot be used together'],
      ] as const
    ) {
      const result = await runCli('lines', path, ...args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toContain(message);
    }
    expectCommandError(await runCli('lines', path, '--headers', '--column-name', 'missing'), 'unknown header: "missing"');
  });

  test('rejects incompatible ZIP flags and incomplete filter predicates', async () => {
    for (
      const [args, message,] of [
        [['--max-compression-ratio', '3'], 'argument group \'zip-limits\' requires \'--zip-entry\''],
        [['--max-decompressed-bytes', '1KiB'], 'argument group \'zip-limits\' requires \'--zip-entry\''],
        [['--compression', 'gzip', '--zip-entry', 'rows.csv'], '--zip-entry requires --compression auto or zip'],
        [['--compression', 'zip', '--zip-entry='], 'invalid value \'\' for \'--zip-entry\': expected a non-empty ZIP entry name'],
        [['--where', '{"column":1,"regex":false}'], '--where.regex must contain source and optional flags strings'],
        [['--where', '{"column":1}'], '--where must contain equals, in, notEquals, notIn, startsWith, or regex'],
      ] as const
    ) {
      expectUsageError(await runCli('count', 'input.csv', ...args), message);
    }
  });

  test('an inherited predicate cannot supply a missing filter key', async () => {
    // Model an inherited property without changing Object.prototype for the process.
    using parse = spyOn(JSON, 'parse');
    parse.mockReturnValueOnce(Object.assign(Object.create({ equals: 'x' }), { column: 0 }));
    expectUsageError(await runCli('count', 'input.csv', '--where', '{"column":0}'), '--where is missing property: equals');
  });

  test('an invalid option value fails before a repeated option or help request', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    for (const suffix of [['--limit', '1'], ['--help']]) {
      expectUsageError(await runCli('lines', path, '--limit', 'bad', ...suffix), 'invalid value \'bad\' for \'--limit\'', 'lines');
    }
    expectUsageError(await runCli('count', path, '--where', '{', '--help'), 'invalid value \'{\' for \'--where\': expected valid JSON');
    expectUsageError(
      await runCli('count', path, '--where-in', '=x', '--help'),
      'invalid value \'=x\' for \'--where-in\': expected KEY=VALUE',
    );
    expectUsageError(
      await runCli('probe', path, '--zip-entry=', '--help'),
      'invalid value \'\' for \'--zip-entry\': expected a non-empty ZIP entry name',
      'probe',
    );
    expect(await runCli('lines', '--help', '--limit', 'bad')).toEqual(await runCli('lines', '--help'));
  });

  test.each(['count', 'lines'])('%s rejects an invalid --columns value at its first occurrence', async (command) => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    for (
      const [value, reason,] of [
        ['bogus', 'columns must be an integer greater than or equal to 0: bogus'],
        ['0,0', 'selected column repeated: 0'],
      ] as const
    ) {
      const result = await runCli(command, path, '--columns', value, '--columns', '1');
      expectUsageError(result, `invalid value '${value}' for '--columns': ${reason}`, command);
    }
  });

  for (
    const [command, args,] of [
      ['count', ['--columns', '0', '--columns', '1']],
      ['count', ['--skip-rows', '2', '--skip-rows=1']],
      ['count', ['--limit', '2', '--limit=1']],
      ['lines', ['--columns', '0', '--columns', '2,1']],
      ['lines', ['--limit', '2', '--limit=1']],
      ['lines', ['--json', '--json']],
      ['lines', ['--transform-json', '[]', '--transform-json', '[]']],
      ['probe', ['--zip-entry', 'rows.csv', '--zip-entry', 'rows.csv']],
    ] as const
  ) {
    test(`${command} rejects duplicate ${args[0]}`, async () => {
      const result = await runCli(command, csvFixturePath('rfc4180/simple-lf.csv'), ...args);
      expectUsageError(result, `argument '${args[0]}' cannot be used more than once`, command);
    });
  }

  test('accepts decimal counts and a signed positive limit', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const result = await runCli('lines', path, '--strict', '--fixed-columns', '03', '--limit', '+1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name,total\n');
    const count = await runCli('count', path, '--strict', '--min-data-rows=0');
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('2\n');
  });

  test('requires decimal integer text for counts, limits, and the compression ratio', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    for (
      const [option, value,] of [
        ['--fixed-columns', '3.0'],
        ['--min-data-rows', ''],
        ['--limit', '2e0'],
        ['--max-compression-ratio', '0x10'],
      ] as const
    ) {
      expectUsageError(
        await runCli('lines', path, `${option}=${value}`, '--help'),
        `invalid value '${value}' for '${option}': expected an integer`,
        'lines',
      );
    }
  });

  test('counts every record in a CSV file', async () => {
    const result = await runCli('count', csvFixturePath('rfc4180/simple-lf.csv'));

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('supports delimiter and chunk size options', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('api/unquoted-people-sp-filter.csv'),
      '--delimiter',
      ';',
      '--chunk-size',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('4\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('supports automatic delimiter detection', async () => {
    const result = await runCli('count', csvFixturePath('api/unquoted-people-sp-filter.csv'), '--delimiter', 'auto');

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('4\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('accepts unitless, SI, and IEC chunk sizes and enforces the byte limit after conversion', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    for (const [size, bytes,] of [['1024', 1024], ['1.5KB', 1500], ['1.5KiB', 1536], ['64MiB', 67_108_864]] as const) {
      const argv = ['count', path, '--chunk-size', size];
      expect(csvCommand.tryParse(argv)).toMatchObject({
        type: 'value',
        value: { subcommand: { name: 'count', args: { 'chunk-size': bytes } } },
      });
      const result = await runCli(...argv);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe('2\n');
    }
    expectUsageError(
      await runCli('count', path, '--chunk-size', '65MiB'),
      'invalid value \'65MiB\' for \'--chunk-size\': expected at most 64 MiB',
    );
    for (const size of ['0x400', '1e3', ' 1024 ', '0.1B', '1.5', '8PiB']) {
      expectUsageError(await runCli('count', path, '--chunk-size', size), `invalid value '${size}' for '--chunk-size'`);
    }
  });

  test('detects the encoding with a fixed delimiter and detects both for filtered counts', async () => {
    const lines = await runCli('lines', windows1252Path, '--encoding', 'auto', '--delimiter', ';', '--json');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.toString()).toBe('["id","name"]\n["1","€"]\n["2","“quoted”"]\n');
    const count = await runCli('count', windows1252Path, '--where-eq', '1=€');
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('1\n');
    expect((await runCli('lines', windows1252Path, '--json')).stdout.toString()).toBe(lines.stdout.toString());
  });

  test('probe reports the compressed size and the format of quoted UTF-16 records', async () => {
    const path = join(temporaryDirectory, 'compressed-without-extension');
    const payload = Buffer.from('\ufeff"first\nfield"\t"say ""hi""\there"\t\r\n1\t2\t3\r\n', 'utf16le');
    const compressed = Bun.gzipSync(payload);
    await Bun.write(path, compressed);
    const result = await runCli('probe', path);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString()).toBe(
      `File size: ${
        String(compressed.length)
      } B\nEncoding: utf-16le\nDelimiter: "\\t"\nLine endings: CRLF\nCompression: gzip\nFirst record columns: 3\nSample: ${
        String(payload.length)
      } B of decompressed data (complete)\nSampled records: 2\nSampled columns: 3\n`
        + 'Encoding detail: Identified by a byte-order mark (BOM)\n'
        + 'Delimiter detail: Separator count is consistent across the records used for detection\n',
    );
    const json = await runCli('probe', path, '--json');
    expect(json.exitCode).toBe(0);
    expect(json.stderr.toString()).toBe('');
    expect(JSON.parse(json.stdout.toString())).toEqual({
      fileSizeBytes: compressed.length,
      sampleBytes: payload.length,
      sampleReachedEof: true,
      encoding: 'utf-16le',
      encodingSource: 'inferred',
      delimiter: '\t',
      delimiterSource: 'inferred',
      delimiterReason: null,
      lineEnding: 'CRLF',
      compression: 'gzip',
      compressionSource: 'inferred',
      zipEntry: null,
      firstRecordColumns: 3,
      sampledRecords: 2,
      minRecordColumns: 3,
      maxRecordColumns: 3,
      explanation: {
        encoding: 'Identified by a byte-order mark (BOM)',
        delimiter: 'Separator count is consistent across the records used for detection',
      },
    });
  });

  test('probe reports mixed record endings and plain CSV with a zlib-like prefix', async () => {
    const path = join(temporaryDirectory, 'plain.csv');
    await Bun.write(path, Buffer.from('H,name\r1,\x80\n2,João\r\n', 'latin1'));
    const result = await runCli('probe', path);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      'Encoding: windows-1252\nDelimiter: ","\nLine endings: mixed\nCompression: none\nFirst record columns: 2',
    );
  });

  test('path reads, split streams, and probe agree on printable zlib headers', async () => {
    const path = join(temporaryDirectory, 'printable-zlib.csv');
    const cases = [
      { bytes: Buffer.from('H,'), compression: 'none', rows: [['H', '']] },
      { bytes: Buffer.from('H,name\n1,Ada\n'), compression: 'none', rows: [['H', 'name'], ['1', 'Ada']] },
      // Both the zlib header and the first DEFLATE bytes are printable.
      { bytes: Buffer.from('785e4b4cd449e2020004c0015b', 'hex'), compression: 'deflate', rows: [['aa', 'b']] },
    ];
    const options = { delimiter: ',', encoding: 'utf8', chunkSize: 1 } as const;
    for (const { bytes, compression, rows } of cases) {
      await Bun.write(path, bytes);
      async function* splitBytes() {
        const chunk = new Uint8Array(1);
        for (const byte of bytes) {
          chunk[0] = byte;
          yield chunk;
        }
      }
      expect((await Array.fromAsync(csv.rows(path, options))).flat()).toEqual(rows);
      expect((await Array.fromAsync(csv.rows(splitBytes(), options))).flat()).toEqual(rows);
      const result = await runCli('probe', path, '--delimiter', ',', '--json');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ compression, sampledRecords: rows.length });
    }
  });

  test('probe uses the same compression prefix for every inspection sample size', async () => {
    const path = join(temporaryDirectory, 'unmarked-zlib-lookalike');
    await Bun.write(path, `H,name\n1,${'a'.repeat(80)}\v\n`);
    for (const sampleSize of ['8', '128']) {
      const result = await runCli('probe', path, '--sample-size', sampleSize, '--delimiter', ',', '--json');
      expect(result.stderr.toString()).toBe('');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ compression: 'none' });
    }
  });

  test('probe counts records and columns when quotes are literal or escaped', async () => {
    const path = join(temporaryDirectory, 'literal-quotes.csv');
    await Bun.write(path, 'a:"b,c\r\nx,"a""b\nc"\r\n');
    for (const delimiter of [',', 'auto']) {
      const result = await runCli('probe', path, '--delimiter', delimiter, '--json');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ delimiter: ',', lineEnding: 'CRLF', firstRecordColumns: 2 });
    }
  });

  test('probe rejects delimiter evidence that conflicts with a stable filename hint', async () => {
    const path = csvFixturePath('detection/conflicting-hint.csv');
    expectCommandError(await runCli('probe', path, '--json'), 'delimiter auto-detection is ambiguous between ",", ":"');
    const explicit = await runCli('probe', path, '--json', '--delimiter', ':');
    expect(explicit.exitCode).toBe(0);
    expect(JSON.parse(explicit.stdout.toString())).toMatchObject({ delimiter: ':', firstRecordColumns: 3 });
  });

  test('probe removes a UTF-8 BOM before inspecting a quoted first field', async () => {
    const path = join(temporaryDirectory, 'utf8-bom.csv');
    await Bun.write(path, '\uFEFF"first\nsecond",x\r\n');
    const result = await runCli('probe', path, '--encoding', 'utf8', '--json');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ delimiter: ',', lineEnding: 'CRLF', firstRecordColumns: 2 });
  });

  test('probe uses the only ZIP entry or the named entry in a multi-file archive', async () => {
    const single = await runCli('probe', zipPath);
    expect(single.exitCode).toBe(0);
    expect(single.stdout.toString()).toContain('Delimiter: ";"\nLine endings: LF\nCompression: zip\nFirst record columns: 2');
    expect(single.stdout.toString()).toContain('ZIP archive entries:\n  nested/\n    input.csv');
    const path = join(temporaryDirectory, 'tables.zip');
    const entries = ['tables/2026/data.psv', 'empty/', 'tables/2025/data.csv'] as const;
    await Bun.write(
      path,
      createZip([
        { data: Buffer.from('a|b,c\r1|2,ç', 'latin1'), method: 0, name: entries[0] },
        { data: Buffer.alloc(0), method: 0, name: entries[1] },
        { data: Buffer.from('á,b\n'), method: 8, name: entries[2] },
      ]),
    );
    const tree = 'ZIP archive entries:\n  empty/\n  tables/\n    2025/\n      data.csv\n    2026/\n      data.psv';
    for (const [args, message,] of [[[], 'exactly one file'], [['--zip-entry', 'missing.csv'], 'was not found']] as const) {
      const result = await runCli('probe', path, ...args);
      expectCommandError(result, message, 'ZIP archive entries:');
      expect(result.stdout.toString()).toContain(`${tree}\nSelect an archive file with --zip-entry <path>.`);
    }

    const unselected = await runCli('probe', path, '--json');
    expect(unselected.exitCode).toBe(1);
    expect(unselected.stderr.toString()).toContain('exactly one file');
    expect(JSON.parse(unselected.stdout.toString())).toMatchObject({
      compression: 'zip',
      zipEntries: entries,
      error: expect.stringContaining('exactly one file'),
    });
    const chosen = await runCli('probe', path, '--zip-entry', 'tables/2026/data.psv');
    expect(chosen.exitCode).toBe(0);
    expect(chosen.stdout.toString()).toContain('Delimiter: "|"\nLine endings: CR\nCompression: zip\nFirst record columns: 2');
    expect(chosen.stdout.toString()).toContain('Encoding detail: Sample is invalid UTF-8 and contains no bytes in the range 0x80–0x9F');
    expect(chosen.stdout.toString()).not.toContain('ZIP archive entries:');
    const chosenJson = await runCli('probe', path, '--zip-entry', 'tables/2025/data.csv', '--json');
    expect(chosenJson.exitCode).toBe(0);
    const report = JSON.parse(chosenJson.stdout.toString());
    expect(report).toMatchObject({
      zipEntry: 'tables/2025/data.csv',
      explanation: { encoding: 'Sample bytes are consistent with UTF-8' },
    });
    expect(report).not.toHaveProperty('zipEntries');
  });

  test('probe escapes control characters when listing ZIP names and shows directory-only archives', async () => {
    const path = join(temporaryDirectory, 'names.zip');
    const directory = 'parts/\n\u001b[31m\u009b/';
    await Bun.write(path, createZip([{ data: Buffer.alloc(0), method: 0, name: directory }]));
    const result = await runCli('probe', path);
    expectCommandError(result, 'exactly one file', 'ZIP archive entries:');
    expect(result.stdout.toString()).toContain('ZIP archive entries:\n  parts/\n    "\\n\\u001b[31m\\u{9b}/"');
    expect(result.stdout.toString()).not.toContain('\u001b[31m');
    expect(result.stdout.toString()).not.toContain('\u009b');
    expect(result.stdout.toString()).not.toContain('Select an archive file');
  });

  test('probe shows nested ZIP trees in text and JSON, including damaged and empty archives', async () => {
    const path = join(temporaryDirectory, 'nested-trees.zip');
    const rows = Buffer.from('id,name\n1,Ada\n');
    const inner = createZip([
      { data: rows, method: 0, name: 'batch/data.csv' },
      { data: createZip([{ data: rows, method: 0, name: 'deep.csv' }]), method: 0, name: 'more.zip' },
      { data: createZip([]), method: 0, name: 'empty.zip' },
    ]);
    await Bun.write(
      path,
      createZip([
        { data: inner, method: 8, name: 'uploads/first.ZIP' },
        { data: Buffer.from('invalid'), method: 0, name: 'bad.zip' },
        { data: rows, method: 0, name: 'root.csv' },
      ]),
    );
    const output = await runCli('probe', path);
    expectCommandError(output, 'exactly one file', 'ZIP archive entries:');
    expect(output.stdout.toString()).toContain(
      'ZIP archive entries:\n  bad.zip\n    (native ZIP reader failed: ZIP file is too small)\n  root.csv\n  uploads/\n'
        + '    first.ZIP\n      batch/\n        data.csv\n      empty.zip\n        (empty archive)\n      more.zip\n        deep.csv\n',
    );
    expect(output.stdout.toString()).toContain('Use --zip-entry <archive.zip>/<path>');

    const inventory = await runCli('probe', path, '--json');
    expect(inventory.exitCode).toBe(1);
    expect(JSON.parse(inventory.stdout.toString())).toMatchObject({
      zipEntries: ['uploads/first.ZIP', 'bad.zip', 'root.csv'],
      zipArchives: [
        {
          path: 'uploads/first.ZIP',
          zipEntries: ['batch/data.csv', 'more.zip', 'empty.zip'],
          zipArchives: [{ path: 'more.zip', zipEntries: ['deep.csv'] }, { path: 'empty.zip', zipEntries: [] }],
        },
        { path: 'bad.zip', error: expect.stringContaining('ZIP file is too small') },
      ],
    });

    const deepEntry = 'uploads/first.ZIP!/more.zip!/deep.csv';
    for (const entry of [deepEntry, 'uploads/first.ZIP/more.zip/deep.csv', 'uploads/first.ZIP/more.zip!/deep.csv']) {
      const deep = await runCli('probe', path, '--zip-entry', entry, '--sample-size', '8', '--json');
      expect(deep.exitCode).toBe(0);
      const report = JSON.parse(deep.stdout.toString());
      expect(report).toMatchObject({
        zipEntry: deepEntry,
        sampleBytes: 8,
        sampleReachedEof: false,
        firstRecordColumns: 2,
        delimiter: ',',
      });
      expect(report).not.toHaveProperty('zipEntries');
      expect(report).not.toHaveProperty('zipArchives');
    }
    const count = await runCli('count', path, '--compression', 'zip', '--zip-entry', deepEntry);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('2\n');
    const container = await runCli('probe', path, '--zip-entry', 'uploads/first.ZIP');
    expectCommandError(container, 'Selected entry is a nested ZIP archive', 'ZIP archive entries:');
    for (const entry of ['uploads/first.ZIP/missing.csv', 'missing.zip/rows.csv']) {
      const missing = await runCli('probe', path, '--zip-entry', entry);
      expectCommandError(missing, 'requested ZIP entry was not found', 'ZIP archive entries:');
      expect(missing.stdout.toString()).toContain('first.ZIP');
    }
    const damaged = await runCli('probe', path, '--zip-entry', 'bad.zip!/rows.csv');
    expectCommandError(damaged, 'Cannot open nested ZIP "bad.zip"', 'ZIP archive entries:');
  });

  test('probe preserves literal ZIP member names with the nested separator', async () => {
    const path = join(temporaryDirectory, 'literal-nested-path.zip');
    const literal = 'parts.zip!/table.psv';
    await Bun.write(
      path,
      createZip([
        {
          name: 'parts.zip',
          data: createZip([{ name: 'table.psv', method: 0, data: Buffer.from('a|b,c\n1|2,3\n') }]),
          method: 8,
        },
        { name: literal, data: Buffer.from('a;b;c\n1;2;3\n'), method: 0 },
      ]),
    );
    for (const [entry, delimiter, columns,] of [[literal, ';', 3], ['parts.zip!/*', '|', 2]] as const) {
      const result = await runCli('probe', path, '--zip-entry', entry, '--json');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        zipEntry: literal,
        delimiter,
        firstRecordColumns: columns,
      });
    }
  });

  test('probe checks literal member paths first and lets explicit ZIP boundaries disambiguate', async () => {
    const path = join(temporaryDirectory, 'ambiguous-zip-path.zip');
    const bundle = createZip([
      { name: 'rows.csv', data: Buffer.from('a,b\n1,2\n'), method: 0 },
      {
        name: 'reports.zip',
        data: createZip([{ name: 'table.psv', data: Buffer.from('a|b|c\n1|2|3\n'), method: 0 }]),
        method: 0,
      },
    ]);
    await Bun.write(
      path,
      createZip([
        { name: 'bundle.zip', data: bundle, method: 0 },
        { name: 'bundle.zip/rows.csv', data: Buffer.from('a;b;c\n1;2;3\n'), method: 0 },
        {
          name: 'bundle.zip/reports.zip',
          data: createZip([{ name: 'table.psv', data: Buffer.from('a|b\n1|2\n'), method: 0 }]),
          method: 0,
        },
      ]),
    );
    for (
      const [entry, selected, columns,] of [
        ['bundle.zip/rows.csv', 'bundle.zip/rows.csv', 3],
        ['bundle.zip!/rows.csv', 'bundle.zip!/rows.csv', 2],
        ['bundle.zip/reports.zip/table.psv', 'bundle.zip/reports.zip!/table.psv', 2],
        ['bundle.zip!/reports.zip/table.psv', 'bundle.zip!/reports.zip!/table.psv', 3],
      ] as const
    ) {
      const result = await runCli('probe', path, '--zip-entry', entry, '--json');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ zipEntry: selected, firstRecordColumns: columns });
      const lines = await runCli('lines', path, '--zip-entry', entry, '--json', '--limit', '1');
      expect(lines.exitCode).toBe(0);
      expect(JSON.parse(lines.stdout.toString())).toEqual(['a', 'b', 'c'].slice(0, columns));
    }
  });

  test('probe matches ZIP member globs after exact names and skips directory entries', async () => {
    const path = join(temporaryDirectory, 'glob-members.zip');
    await Bun.write(
      path,
      createZip([
        { name: 'reports/price[1].csv', data: Buffer.from('a;b;c\n1;2;3\n'), method: 0 },
        { name: 'reports/price1.csv', data: Buffer.from('a,b\n1,2\n'), method: 0 },
        { name: 'single/rows.csv', data: Buffer.from('a,b\n1,2\n'), method: 0 },
        { name: 'single/empty/', data: Buffer.alloc(0), method: 0 },
      ]),
    );
    for (
      const [entry, selected, columns,] of [
        ['reports/price[1].csv', 'reports/price[1].csv', 3],
        ['**/price[01].csv', 'reports/price1.csv', 2],
        ['single/**', 'single/rows.csv', 2],
      ] as const
    ) {
      const result = await runCli('probe', path, '--zip-entry', entry, '--json');
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.toString());
      expect(report).toMatchObject({ zipEntry: selected, firstRecordColumns: columns });
      expect(report).not.toHaveProperty('zipEntries');
    }
    expectCommandError(
      await runCli('probe', path, '--zip-entry', '**/*.tsv'),
      'ZIP entry glob did not match any files',
      'ZIP archive entries:',
    );
    expectCommandError(await runCli('probe', path, '--zip-entry', '*'), 'requires exactly one file', 'ZIP archive entries:');
  });

  test('probe matches globs inside nested ZIPs and reports qualified candidates for ambiguous patterns', async () => {
    const path = join(temporaryDirectory, 'nested-glob-members.zip');
    const data = Buffer.from('a;b\n1;2\n');
    const archive = createZip([
      { name: 'Delimitado/LOG_CEP.TXT', data, method: 0 },
      { name: 'Delimitado/LOG_BAIRRO.TXT', data, method: 0 },
      { name: 'ignore.TXT/', data: Buffer.alloc(0), method: 0 },
    ]);
    await Bun.write(path, createZip([{ name: 'imports.zip', data: archive, method: 8 }]));
    for (const separator of ['/', '!/']) {
      const selected = await runCli('probe', path, '--zip-entry', `imports.zip${separator}**/LOG_BAIRRO.TXT`, '--json');
      expect(selected.exitCode).toBe(0);
      expect(JSON.parse(selected.stdout.toString())).toMatchObject({
        zipEntry: 'imports.zip!/Delimitado/LOG_BAIRRO.TXT',
        delimiter: ';',
      });
    }
    const candidates = ['imports.zip!/Delimitado/LOG_BAIRRO.TXT', 'imports.zip!/Delimitado/LOG_CEP.TXT'];
    const ambiguous = await runCli('probe', path, '--zip-entry', 'imports.zip!/**/*.TXT');
    expectCommandError(ambiguous, 'ZIP entry glob matches 2 files');
    expect(ambiguous.stderr.toString()).toContain(`Matching ZIP entries:\n  ${candidates.join('\n  ')}\n`);
    expect(ambiguous.stderr.toString()).not.toContain('ZIP archive entries:');
    for (const command of ['count', 'lines']) {
      const result = await runCli(command, path, '--compression', 'zip', '--zip-entry', 'imports.zip!/**/*.TXT');
      expectCommandError(result, 'ZIP entry glob matches 2 files');
      expect(result.stderr.toString()).toContain(`Matching ZIP entries:\n  ${candidates.join('\n  ')}\n`);
      expect(result.stdout.toString()).toBe('');
    }
    const json = await runCli('probe', path, '--zip-entry', 'imports.zip/**/*.TXT', '--json');
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout.toString())).toEqual({
      compression: 'zip',
      error: 'ZIP entry glob matches 2 files',
      candidates,
    });
  });

  test('probe resolves a glob in a nested ZIP name and checks file matches across the matching archives', async () => {
    const path = join(temporaryDirectory, 'glob-archive-names.zip');
    const data = Buffer.from('a;b\n1;2\n');
    const archives = ['LOG_BAIRRO.TXT', 'LOG_CEP.TXT'].map((name, index) => ({
      name: `batch-${index + 1}.zip`,
      method: 8 as const,
      data: createZip([{
        name: 'wrap.zip',
        method: 0,
        data: createZip([{ name: `Delimitado/${name}`, method: 0, data }]),
      }]),
    }));
    await Bun.write(path, createZip(archives));

    for (
      const pattern of [
        'batch-1*.zip/wrap.zip/Delimitado/LOG_BAIRRO.TXT',
        'batch-*.zip/wrap.zip/Delimitado/LOG_BAIRRO.TXT',
        'batch-*!/wrap.zip!/Delimitado/LOG_BAIRRO.TX?',
      ]
    ) {
      const result = await runCli('probe', path, '--zip-entry', pattern, '--json');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        zipEntry: 'batch-1.zip!/wrap.zip!/Delimitado/LOG_BAIRRO.TXT',
        delimiter: ';',
      });
    }

    const ambiguous = await runCli('probe', path, '--zip-entry', 'batch-*.zip!/wrap.zip!/**/*.TXT', '--json');
    expect(ambiguous.exitCode).toBe(1);
    expect(JSON.parse(ambiguous.stdout.toString())).toMatchObject({
      candidates: ['batch-1.zip!/wrap.zip!/Delimitado/LOG_BAIRRO.TXT', 'batch-2.zip!/wrap.zip!/Delimitado/LOG_CEP.TXT'],
    });
    const automatic = await runCli('probe', path, '--zip-entry', 'batch-*.zip!/*', '--json');
    expect(automatic.exitCode).toBe(1);
    expect(JSON.parse(automatic.stdout.toString())).toMatchObject({
      candidates: ['batch-1.zip!/wrap.zip', 'batch-2.zip!/wrap.zip'],
    });
    for (const pattern of ['missing-*.zip/rows.csv', 'batch-*.zip/wrap.zip/missing.csv']) {
      expectCommandError(
        await runCli('probe', path, '--zip-entry', pattern),
        'ZIP entry glob did not match any files',
        'ZIP archive entries:',
      );
    }
  });

  test('probe lists a sole nested archive and reports when the nesting limit is reached', async () => {
    const path = join(temporaryDirectory, 'deep-trees.zip');
    let archive = createZip([{ data: Buffer.from('a,b\n'), method: 0, name: 'rows.csv' }]);
    for (let depth = 0; depth < 33; ++depth) {
      archive = createZip([{ data: archive, method: 0, name: 'next.zip' }]);
    }
    await Bun.write(path, archive);
    const result = await runCli('probe', path, '--json');
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout.toString());
    expect(report).toMatchObject({
      error: 'Selected entry is a nested ZIP archive',
      zipArchives: [{ path: 'next.zip', zipEntries: ['next.zip'] }],
    });
    expect(result.stdout.toString()).toContain('ZIP nesting exceeds 32 levels');
    const tooDeep = `${'next.zip!/'.repeat(33)}rows.csv`;
    expectCommandError(await runCli('probe', path, '--zip-entry', tooDeep), 'ZIP nesting exceeds 32 levels', 'ZIP archive entries:');
  });

  test('probe ignores OS metadata when automatically selecting a ZIP entry', async () => {
    const path = join(temporaryDirectory, 'with-metadata.zip');
    await Bun.write(
      path,
      createZip([
        { data: Buffer.from('metadata'), method: 0, name: '__MACOSX/._example.csv' },
        { data: Buffer.from('id\tname,unit\n1\tbolt,mm\n'), method: 8, name: 'tables/peças.tsv' },
        { data: Buffer.from('metadata'), method: 0, name: '.DS_Store' },
        { data: Buffer.from('metadata'), method: 0, name: 'Thumbs.db' },
      ]),
    );
    for (const arguments_ of [[], ['--zip-entry', '*'], ['--zip-entry', 'tables/peças.tsv']]) {
      const result = await runCli('probe', path, ...arguments_);
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe('');
      expect(result.stdout.toString()).toContain('Delimiter: "\\t"\nLine endings: LF\nCompression: zip\nFirst record columns: 2');
      expect(result.stdout.toString()).toContain('ZIP entry: "tables/peças.tsv"');
      const json = await runCli('probe', path, ...arguments_, '--json');
      expect(JSON.parse(json.stdout.toString())).toMatchObject({ zipEntry: 'tables/peças.tsv', delimiter: '\t', sampleBytes: 23 });
    }
  });

  test('probe distinguishes missing, incomplete, single-column, and ambiguous first records', async () => {
    const path = join(temporaryDirectory, 'unknown.data');
    for (
      const [input, ending, width, reason,] of [
        ['', 'none', '0', 'Empty payload'],
        ['"unfinished,record\n', 'none', 'unknown', 'No complete non-empty record in the payload'],
        ['"one,field"', 'none', '1', 'No supported separator found in sampled records'],
        ['a,b;c\n1,2;3', 'LF', 'unknown', 'Ambiguous between "," and ";"'],
        ['one\ntwo,three', 'LF', '1', 'Separator counts vary across sampled records'],
        [`${'a'.repeat(65536)},b\n`, 'unknown', 'unknown', 'No complete non-empty record in the 64 KiB sample'],
      ] as const
    ) {
      await Bun.write(path, input);
      const result = await runCli('probe', path);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain(
        `Delimiter: undetermined\nLine endings: ${ending}\nCompression: none\nFirst record columns: ${width}`,
      );
      expect(result.stdout.toString()).toContain(reason);
      const json = await runCli('probe', path, '--json');
      expect(JSON.parse(json.stdout.toString())).toMatchObject({
        delimiter: null,
        delimiterSource: null,
        delimiterReason: reason,
        firstRecordColumns: width === 'unknown' ? null : Number(width),
        sampleBytes: Math.min(input.length, 65536),
        sampleReachedEof: input.length <= 65536,
      });
      if (input.length > 65536) {
        expect(result.stdout.toString()).toStartWith('File size: 64 KiB\n');
      }
    }
  });

  test('weak delimiter evidence in email lists requires an explicit delimiter', async () => {
    const path = join(temporaryDirectory, 'emails.csv');
    await Bun.write(path, 'ada@example.org\ngrace@example.org\n');
    const report = await runCli('probe', path, '--json');
    expect(report.exitCode).toBe(0);
    expect(JSON.parse(report.stdout.toString())).toMatchObject({
      delimiter: null,
      delimiterReason: 'Could not confirm "@" from one separator per record without stronger quoting evidence',
      firstRecordColumns: null,
    });
    expectCommandError(await runCli('lines', path, '--json'), 'could not confirm "@"; specify delimiter explicitly');
    const rows = await runCli('lines', path, '--json', '--delimiter', ',');
    expect(rows.exitCode).toBe(0);
    expect(rows.stdout.toString()).toBe('["ada@example.org"]\n["grace@example.org"]\n');
  });

  test('probe applies each override independently and labels explicit choices', async () => {
    const path = join(temporaryDirectory, 'bomless.data');
    const data = Buffer.from('"a|b"|c\r\n1|2\r\n', 'utf16le');
    await Bun.write(path, data);
    expectCommandError(await runCli('probe', path, '--json'), 'NUL');
    const encoded = await runCli('probe', path, '--encoding', 'utf-16le', '--delimiter', 'auto', '--json');
    expect(JSON.parse(encoded.stdout.toString())).toMatchObject({
      encoding: 'utf-16le',
      encodingSource: 'explicit',
      delimiter: '|',
      delimiterSource: 'inferred',
      sampleBytes: data.length,
      firstRecordColumns: 2,
      lineEnding: 'CRLF',
    });
    await Bun.write(path, 'a,b;c;d\n1,2;3;4');
    const delimited = await runCli('probe', path, '--delimiter', ',', '--encoding', 'auto', '--json');
    expect(JSON.parse(delimited.stdout.toString())).toMatchObject({
      encoding: 'utf8',
      encodingSource: 'inferred',
      delimiter: ',',
      delimiterSource: 'explicit',
      delimiterReason: null,
      firstRecordColumns: 2,
    });
    const both = await runCli('probe', path, '--encoding', 'cp1252', '--delimiter', ';');
    expect(both.stdout.toString()).toContain('Encoding: windows-1252 (explicit)\nDelimiter: ";" (explicit)');
    expect(both.stdout.toString()).toContain('First record columns: 3');
    expectUsageError(await runCli('probe', path, '--delimiter', ';;'), 'invalid value', 'probe');
    expectUsageError(await runCli('probe', path, '--encoding', 'invalid'), 'invalid value', 'probe');
  });

  test('probe distinguishes an exact 64 KiB payload from a truncated sample', async () => {
    const path = join(temporaryDirectory, 'boundary.csv.gz');
    for (const suffix of ['', '\n']) {
      const text = `${'x'.repeat(65534)},y${suffix}`;
      await Bun.write(path, Bun.gzipSync(Buffer.from(text)));
      const result = await runCli('probe', path, '--json');
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        sampleBytes: 65536,
        sampleReachedEof: suffix === '',
        firstRecordColumns: suffix === '' ? 2 : null,
        sampledRecords: suffix === '' ? 1 : null,
      });
    }
  });

  test('probe can override the compression of mislabeled files and select ZIP entries', async () => {
    const path = join(temporaryDirectory, 'mislabeled.zst');
    await Bun.write(path, Bun.gzipSync('id,name\n1,Ada\n'));
    expectCommandError(await runCli('probe', path), 'compression auto-detection mismatch');
    const gzip = await runCli('probe', path, '--compression', 'gzip');
    expect(gzip.exitCode).toBe(0);
    expect(gzip.stdout.toString()).toContain('Compression: gzip (explicit)');
    await Bun.write(path, 'id,name\n1,Ada\n');
    const plain = await runCli('probe', path, '--compression', 'none', '--json');
    expect(plain.exitCode).toBe(0);
    expect(JSON.parse(plain.stdout.toString())).toMatchObject({ compression: 'none', compressionSource: 'explicit', sampledRecords: 2 });

    for (const entry of [[], ['--zip-entry', 'nested/input.csv']]) {
      const zip = await runCli('probe', zipPath, '--compression', 'zip', '--json', ...entry);
      expect(zip.exitCode).toBe(0);
      expect(JSON.parse(zip.stdout.toString())).toMatchObject({
        compression: 'zip',
        compressionSource: 'explicit',
        zipEntry: 'nested/input.csv',
      });
    }
    expectCommandError(await runCli('probe', zipPath, '--compression', 'none', '--zip-entry', '*'), '--zip-entry requires a ZIP archive');
    expectUsageError(await runCli('probe', path, '--compression', 'invalid'), 'invalid value', 'probe');
  });

  test('probe can enlarge a sample of plain, gzip, or ZIP input and validates the sample size', async () => {
    const payload = Buffer.from(`${'a'.repeat(70_000)},b\n1,2\n`);
    const inputs = [
      ['wide.csv', payload],
      ['wide.csv.gz', Bun.gzipSync(payload)],
      ['wide.zip', createZip([{ data: payload, method: 8, name: 'wide.csv' }])],
    ] as const;
    for (const [name, contents,] of inputs) {
      const path = join(temporaryDirectory, name);
      await Bun.write(path, contents);
      const small = await runCli('probe', path);
      expect(small.stdout.toString()).toContain('Sample: 64 KiB of decompressed data (partial)');
      expect(small.stdout.toString()).toContain('First record columns: unknown');
      const large = await runCli('probe', path, '--sample-size', '1MiB', '--json');
      expect(large.exitCode).toBe(0);
      expect(JSON.parse(large.stdout.toString())).toMatchObject({
        sampleBytes: payload.length,
        sampleReachedEof: true,
        firstRecordColumns: 2,
        sampledRecords: 2,
      });
      const tiny = await runCli('probe', path, '--sample-size', '1', '--json');
      expect(tiny.exitCode).toBe(0);
      expect(JSON.parse(tiny.stdout.toString())).toMatchObject({ sampleBytes: 1, sampleReachedEof: false, sampledRecords: 0 });
    }
    const path = join(temporaryDirectory, 'wide.csv');
    expectUsageError(
      await runCli('probe', path, '--sample-size', '0'),
      'invalid value \'0\' for \'--sample-size\': expected at least 1 byte',
      'probe',
    );
    expectUsageError(
      await runCli('probe', path, '--sample-size', '2MiB'),
      'invalid value \'2MiB\' for \'--sample-size\': expected at most 1 MiB',
      'probe',
    );
  });

  test('probe explains ASCII encoding, byte-order marks, extension hints, ties, and explicit choices', async () => {
    const tsv = join(temporaryDirectory, 'explain.tsv');
    const ambiguous = join(temporaryDirectory, 'explain.txt');
    const input = 'a\tb,c\n1\t2,3\n';
    await Bun.write(tsv, input);
    await Bun.write(ambiguous, `\uFEFF${input}`);
    const explained = await runCli('probe', tsv);
    expect(explained.exitCode).toBe(0);
    expect(explained.stdout.toString()).toContain('Encoding detail: ASCII-only sample fits UTF-8, Latin-1, and Windows-1252');
    expect(explained.stdout.toString()).toContain('Delimiter detail: The .tsv filename hint resolved a tie');
    const tied = await runCli('probe', ambiguous, '--json');
    expect(tied.exitCode).toBe(0);
    expect(JSON.parse(tied.stdout.toString())).toMatchObject({
      explanation: { encoding: 'Identified by a byte-order mark (BOM)', delimiter: 'Ambiguous between "," and "\\t"' },
      sampledRecords: null,
      minRecordColumns: null,
      maxRecordColumns: null,
    });
    const explicit = await runCli('probe', tsv, '--encoding', 'utf8', '--delimiter', ',', '--explain', '--json');
    expect(JSON.parse(explicit.stdout.toString())).toMatchObject({
      explanation: { encoding: 'Set by --encoding', delimiter: 'Set by --delimiter' },
    });

    const compact = await runCli('probe', tsv, '--no-explain');
    expect(compact.exitCode).toBe(0);
    expect(compact.stdout.toString()).not.toContain(' detail:');
    const compactJson = await runCli('probe', ambiguous, '--no-explain', '--json');
    expect(compactJson.exitCode).toBe(0);
    const report = JSON.parse(compactJson.stdout.toString());
    expect(report).not.toHaveProperty('explanation');
    expect(report).toHaveProperty('delimiterReason', 'Ambiguous between "," and "\\t"');
  });

  test('probe profiles complete logical records, including width changes beyond the inference rows', async () => {
    const path = join(temporaryDirectory, 'ragged.csv');
    await Bun.write(path, 'id,name\r\n1,"x\nx"\r\n\r\n3,a,b');
    const complete = await runCli('probe', path, '--delimiter', ',', '--json');
    expect(JSON.parse(complete.stdout.toString())).toMatchObject({
      sampledRecords: 4,
      minRecordColumns: 1,
      maxRecordColumns: 3,
      firstRecordColumns: 2,
    });
    const partial = await runCli('probe', path, '--delimiter', ',', '--sample-size', '22', '--json');
    expect(JSON.parse(partial.stdout.toString())).toMatchObject({
      sampleReachedEof: false,
      sampledRecords: 3,
      minRecordColumns: 1,
      maxRecordColumns: 2,
    });
    await Bun.write(path, `${'a,b\n'.repeat(128)}c\n`);
    const inferred = await runCli('probe', path);
    expect(inferred.exitCode).toBe(0);
    expect(inferred.stdout.toString()).toContain('Sampled records: 129\nSampled columns: 1–2');
  });

  test('probe accepts one file path and provides command help', async () => {
    expectUsageError(await runCli('probe'), 'the following required arguments were not provided: <path>', 'probe');
    expectUsageError(await runCli('probe', 'one', 'two'), 'unexpected argument \'two\'', 'probe');
    expectUsageError(await runCli('probe', 'one', '--strict'), 'unexpected argument \'--strict\'', 'probe');
    const help = await runCli('probe', '--help');
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain('Usage: csv probe [options] <path>');
    expectCommandError(await runCli('probe', join(temporaryDirectory, 'missing')), 'missing');
  });

  test('detects the encoding and delimiter with a strict line limit', async () => {
    const result = await runCli('lines', windows1252Path, '--strict', '--skip-rows', '1', '--limit', '1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1,€\n');
  });

  test('supports compression options', async () => {
    const result = await runCli(
      'count',
      gzipPath,
      '--chunk-size',
      '2',
      '--compression',
      'auto',
      '--delimiter',
      ';',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('3\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('defaults to auto compression for compressed and plain paths, with an explicit raw mode', async () => {
    const gzip = await runCli('lines', gzipPath, '--limit', '1');
    expect(gzip.exitCode).toBe(0);
    expect(gzip.stdout.toString()).toBe('id,name\n');
    const plain = await runCli('count', equalsPath, '--compression', 'auto');
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout.toString()).toBe('3\n');
    const unknown = join(temporaryDirectory, 'records');
    await Bun.write(unknown, 'x,y\n1,2\n');
    expectCommandError(await runCli('count', unknown), 'no supported signature');
    expect((await runCli('count', unknown, '--compression', 'none')).stdout.toString()).toBe('2\n');
  });

  test('auto replays a split signature and decompresses non-seekable input', () => {
    const result = runCliFromPipe(Bun.gzipSync(Buffer.from('id;name\n1;Ada\n')), 'lines');
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n1,Ada\n');
  });

  test('count and lines read plain and compressed input from -', () => {
    const plain = Buffer.from('id,name\n1,Ada\n');
    for (const input of [plain, Bun.gzipSync(plain)]) {
      const count = runCliFromPipe(input, 'count', '-');
      expect(count.exitCode).toBe(0);
      expect(count.stdout.toString()).toBe('2\n');
      expect(count.stderr.toString()).toBe('');
      const lines = runCliFromPipe(input, 'lines', '-', '--json');
      expect(lines.exitCode).toBe(0);
      expect(lines.stdout.toString()).toBe('["id","name"]\n["1","Ada"]\n');
      expect(lines.stderr.toString()).toBe('');
    }
  });

  test('supports ZIP entry and safety options', async () => {
    const result = await runCli(
      'count',
      zipPath,
      '--compression',
      'zip',
      '--zip-entry',
      'nested/input.csv',
      '--max-compression-ratio',
      '100',
      '--max-decompressed-bytes',
      '1024',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('3\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('count and lines automatically select ZIP data while ignoring OS metadata', async () => {
    const path = join(temporaryDirectory, 'auto-select.zip');
    await Bun.write(
      path,
      createZip([
        { data: Buffer.from('metadata'), method: 0, name: '__MACOSX/._input.csv' },
        { data: Buffer.from('id;name\n1;Ada\n2;Bob\n'), method: 8, name: 'input.csv' },
        { data: Buffer.from('metadata'), method: 0, name: '.DS_Store' },
      ]),
    );
    const count = await runCli('count', path);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('3\n');
    expect(count.stderr.toString()).toBe('');
    const lines = await runCli('lines', path, '--compression', 'auto', '--limit', '2');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.toString()).toBe('id,name\n1,Ada\n');
    expect(lines.stderr.toString()).toBe('');
    const explicit = await runCli('count', path, '--compression', 'zip');
    expect(explicit.exitCode).toBe(0);
    expect(explicit.stdout.toString()).toBe('3\n');
  });

  test('count and lines suggest probe when automatic ZIP selection fails', async () => {
    const path = join(temporaryDirectory, 'multiple-members.zip');
    const data = Buffer.from('id,name\n1,Ada\n');
    await Bun.write(path, createZip([{ name: 'a.csv', data, method: 0 }, { name: 'b.csv', data, method: 0 }]));
    for (const command of ['count', 'lines']) {
      const unspecified = await runCli(command, path);
      expectCommandError(unspecified, 'requires exactly one file');
      expect(unspecified.stderr.toString()).toContain('Run \'csv probe <path>\' to list ZIP entries');
    }
    const selected = await runCli('count', path, '--compression', 'auto', '--zip-entry', 'a.csv');
    expect(selected.exitCode).toBe(0);
    expect(selected.stdout.toString()).toBe('2\n');
  });

  test('limited ZIP lines can stop before a corrupt final chunk', async () => {
    const path = join(temporaryDirectory, 'late-crc.zip');
    const prefix = '1,a\n'.repeat(16_500);
    const data = Buffer.from(`${prefix}4,early\n${prefix}2,match\n${'3,z\n'.repeat(4096)}`);
    const crc32 = (Bun.hash.crc32(data) ^ 1) >>> 0;
    await Bun.write(path, createZip([{ data, method: 8, name: 'rows.csv', crc32 }]));
    const result = await runCli('lines', path, '--chunk-size', '1024', '--where-eq', '0=2', '--limit', '1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2,match\n');
    const prefetched = await runCli('lines', path, '--chunk-size', '65536', '--where-eq', '0=4', '--limit', '1');
    expect(prefetched.exitCode).toBe(0);
    expect(prefetched.stdout.toString()).toBe('4,early\n');
    expectCommandError(await runCli('lines', path, '--chunk-size', '65536', '--where-eq', '0=2'), 'CRC32');
  });

  test('rejects auto-detected ZIP input from a pipe', () => {
    const result = runCliFromPipe(createZip([{ data: Buffer.from('a,b\n1,2\n'), method: 0, name: 'input.csv' }]), 'count');
    expectCommandError(result, 'ZIP input requires a regular file');
  });

  test('forwards the ZIP decompressed byte limit', async () => {
    const result = await runCli(
      'count',
      zipPath,
      '--compression',
      'zip',
      '--zip-entry',
      'nested/input.csv',
      '--max-decompressed-bytes',
      '1',
    );

    expectCommandError(result, 'maximum decompressed byte count');
  });

  test('forwards the ZIP compression ratio limit', async () => {
    const result = await runCli(
      'count',
      highRatioZipPath,
      '--compression',
      'zip',
      '--zip-entry',
      'input.csv',
      '--max-compression-ratio',
      '1',
    );

    expectCommandError(result, 'maximum compression ratio');
  });

  test('applies decimal and binary size limits to the actual decompressed ZIP bytes', async () => {
    const args = [
      'count',
      highRatioZipPath,
      '--compression',
      'zip',
      '--zip-entry',
      'input.csv',
      '--max-compression-ratio',
      '1000',
      '--max-decompressed-bytes',
    ];
    expectCommandError(await runCli(...args, '16KB'), 'maximum decompressed byte count');
    const exact = await runCli(...args, '16KiB');
    expect(exact.exitCode).toBe(0);
    expect(exact.stdout.toString()).toBe('4096\n');
    expectUsageError(
      await runCli(...args, '0B'),
      'invalid value \'0B\' for \'--max-decompressed-bytes\': expected at least 1 byte',
    );
    expect((await runCli(...args, '9007199254740991')).exitCode).toBe(0);
    expectUsageError(await runCli(...args, '9007199254740992'), 'invalid value \'9007199254740992\' for \'--max-decompressed-bytes\'');
  });

  test('supports latin1 encoding', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('native/latin1-names.csv'),
      '--delimiter',
      ';',
      '--encoding',
      'latin1',
      '--where',
      JSON.stringify({ column: 1, equals: 'João' }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('decodes a Bun encoding for lines output', async () => {
    const result = await runCli(
      'lines',
      windows1252Path,
      '--delimiter',
      ';',
      '--encoding',
      'windows-1252',
      '--chunk-size',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n1,€\n2,“quoted”\n');
    expect(result.stderr.toString()).toBe('');
  });

  test.each([
    ['cp1252', '€'],
    ['  CP1252  ', '€'],
    ['csisolatin1', '€'],
    ['iso88591', '\u0080'],
    ['ISO-8859-1', '\u0080'],
  ])('decodes byte 0x80 with encoding label "%s"', async (label, character) => {
    const result = await runCli('lines', windows1252Path, '--encoding', label);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(`1,${character}\n`);
  });

  test('filters strict input and reports the record that exceeds the size limit', async () => {
    const path = csvFixturePath('api/comma-name.csv');
    for (const flags of [['--where-eq', '1=Ada'], ['--where', '{"column":1,"equals":"Ada"}']]) {
      expect((await runCli('count', path, '--strict', ...flags)).stdout.toString().trim()).toBe('1');
    }
    expect((await runCli('lines', path, '--max-record-bytes', '4')).stderr.toString()).toContain('maxRecordBytes exceeded at record 1');
  });

  test('supports strict validation and a fixed column count', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('api/strict-schema-valid.csv'),
      '--delimiter',
      ';',
      '--strict',
      '--fixed-columns',
      '3',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2\n');
    expect(result.stderr.toString()).toBe('');
  });

  test.each(
    [
      ['count', '2\n'],
      ['lines', 'id,name,total\n7,Ada,12\n'],
    ] as const,
  )('enforces a fixed column count without strict mode for %s', async (command, stdout) => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const result = await runCli(command, path, '--delimiter', ',', '--fixed-columns', '3');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(stdout);
    expect(result.stderr.toString()).toBe('');

    const mismatch = await runCli(command, path, '--delimiter', ',', '--fixed-columns', '2');
    expectCommandError(mismatch, 'fixed row column count mismatch');
  });

  test('supports strict schema count options', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('api/strict-schema-valid.csv'),
      '--delimiter',
      ';',
      '--strict',
      '--chunk-size',
      '1',
      '--expected-header',
      'id',
      '--expected-header',
      'name',
      '--expected-header',
      'uf',
      '--require-header',
      '--min-data-rows',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('reports an expected header mismatch', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('api/strict-schema-valid.csv'),
      '--delimiter',
      ';',
      '--strict',
      '--expected-header',
      'wrong',
      '--expected-header',
      'name',
      '--expected-header',
      'uf',
    );

    expectCommandError(result, 'strict CSV schema error: header mismatch at column 0');
  });

  test('retains an explicitly empty expected header', async () => {
    const path = join(temporaryDirectory, 'empty-header.csv');
    await Bun.write(path, ',name\n1,Ada\n');
    const headers = ['--expected-header=', '--expected-header', 'name'];
    const result = await runCli('count', path, '--strict', ...headers);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2\n');
    expectCommandError(await runCli('count', path, '--strict', '--expected-header', 'name'), 'header');
  });

  test('reports a missing required header', async () => {
    const result = await runCli('count', csvFixturePath('empty.csv'), '--strict', '--require-header', '--delimiter', ',');

    expectCommandError(result, 'strict CSV schema error: missing header row');
  });

  test('reports an insufficient data row count', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('api/strict-schema-valid.csv'),
      '--delimiter',
      ';',
      '--strict',
      '--min-data-rows',
      '2',
    );

    expectCommandError(result, 'strict CSV schema error: expected at least 2 data row(s), got 1');
  });

  test('accepts --columns for count', async () => {
    const result = await runCli('count', csvFixturePath('rfc4180/simple-lf.csv'), '--columns', '0');

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('2\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('reports strict syntax errors', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('rfc4180-invalid/unescaped-quote-in-unquoted-field.csv'),
      '--strict',
    );

    expectCommandError(result, 'strict CSV quote syntax error: unescaped quote in unquoted field');
  });

  test('reports fixed column count mismatches', async () => {
    const result = await runCli(
      'count',
      csvFixturePath('native/fixed-column-mismatch.csv'),
      '--strict',
      '--fixed-columns',
      '3',
    );

    expectCommandError(result, 'fixed row column count mismatch');
  });

  const filterCases = [
    {
      expected: '2\n',
      filter: { column: 2, equals: 'SP' },
      name: 'equals',
    },
    {
      expected: '3\n',
      filter: { column: 2, in: ['SP', 'RJ'] },
      name: 'in',
    },
    {
      expected: '2\n',
      filter: { column: 2, notEquals: 'SP' },
      name: 'notEquals',
    },
    {
      expected: '1\n',
      filter: { column: 2, notIn: ['SP', 'RJ'] },
      name: 'notIn',
    },
    {
      expected: '1\n',
      filter: { column: 1, startsWith: 'B' },
      name: 'startsWith',
    },
    {
      expected: '2\n',
      filter: { column: 2, regex: { flags: 'i', source: '^sp$' } },
      name: 'regex',
    },
    {
      expected: '1\n',
      filter: {
        all: [
          { column: 2, in: ['SP', 'RJ'] },
          { column: 1, startsWith: 'B' },
          { column: 0, equals: '3' },
        ],
      },
      name: 'AND',
    },
    {
      expected: '3\n',
      filter: {
        any: [
          { column: 2, equals: 'SP' },
          { column: 1, equals: 'Joao' },
        ],
      },
      name: 'OR',
    },
    {
      expected: '2\n',
      filter: { not: { column: 2, equals: 'SP' } },
      name: 'NOT',
    },
    {
      expected: '2\n',
      filter: {
        all: [
          {
            any: [
              { column: 2, equals: 'SP' },
              { column: 2, equals: 'RJ' },
            ],
          },
          { not: { column: 1, startsWith: 'B' } },
        ],
      },
      name: 'nested Boolean',
    },
  ] as const;

  for (const { expected, filter, name } of filterCases) {
    test(`supports a ${name} JSON filter`, async () => {
      const result = await runCli(
        'count',
        csvFixturePath('api/unquoted-people-sp-filter.csv'),
        '--delimiter',
        ';',
        '--where',
        JSON.stringify(filter),
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(expected);
      expect(result.stderr.toString()).toBe('');
    });
  }

  const friendlyFilterCases: readonly {
    arguments: readonly string[];
    expected: string;
    name: string;
  }[] = [
    {
      arguments: ['--where-eq', '2=SP'],
      expected: '2\n',
      name: 'equality',
    },
    {
      arguments: ['--where-in', '2=SP', '--where-in', '2=RJ'],
      expected: '3\n',
      name: 'grouped IN',
    },
    {
      arguments: ['--where-neq', '2=SP'],
      expected: '2\n',
      name: 'inequality',
    },
    {
      arguments: ['--where-noin', '2=SP', '--where-noin', '2=RJ'],
      expected: '1\n',
      name: 'grouped NOT IN',
    },
    {
      arguments: ['--where-prefix', '1=B'],
      expected: '1\n',
      name: 'prefix',
    },
    {
      arguments: ['--where-regex', '2=/^sp$/i'],
      expected: '2\n',
      name: 'regex',
    },
    {
      arguments: [
        '--where-in',
        '2=SP',
        '--where-in',
        '2=RJ',
        '--where-prefix',
        '1=B',
        '--where-eq',
        '0=3',
      ],
      expected: '1\n',
      name: 'implicit AND',
    },
    {
      arguments: ['--where', '{"column":2,"in":["SP","RJ"]}', '--where-prefix', '1=B'],
      expected: '1\n',
      name: 'JSON and friendly AND',
    },
  ];

  for (const filterCase of friendlyFilterCases) {
    test(`supports ${filterCase.name} filter flags`, async () => {
      const result = await runCli(
        'count',
        csvFixturePath('api/unquoted-people-sp-filter.csv'),
        '--delimiter',
        ';',
        ...filterCase.arguments,
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(filterCase.expected);
      expect(result.stderr.toString()).toBe('');
    });
  }

  test('allows equals signs in friendly filter values', async () => {
    const result = await runCli('count', equalsPath, '--where-eq', '1=a=b');

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('matches an empty friendly filter value', async () => {
    const result = await runCli('count', quotedPath, '--delimiter', ';', '--where-eq', '2=');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1\n');
  });

  test('streams normalized CSV records', async () => {
    const result = await runCli('lines', csvFixturePath('rfc4180/simple-lf.csv'));

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name,total\n7,Ada,12\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('round-trips quoted empty records and a leading U+FEFF field in CSV output', async () => {
    const input = join(temporaryDirectory, 'round-trip-input.csv');
    const output = join(temporaryDirectory, 'round-trip-output.csv');
    const options = ['--delimiter', ',', '--skip-empty-lines'];
    const cases = [
      ['\n""\nhello\n', '""\nhello\n', '[""]\n["hello"]\n'],
      ['"\uFEFFlabel",value\n', '"\uFEFFlabel",value\n', '["\uFEFFlabel","value"]\n'],
    ] as const;
    for (const [source, expectedCsv, expectedJson,] of cases) {
      await Bun.write(input, source);
      const normalized = await runCli('lines', input, ...options);
      expect(normalized.exitCode).toBe(0);
      expect(normalized.stdout.toString()).toBe(expectedCsv);
      await Bun.write(output, normalized.stdout);
      const roundTrip = await runCli('lines', output, ...options, '--json');
      expect(roundTrip.exitCode).toBe(0);
      expect(roundTrip.stdout.toString()).toBe(expectedJson);
    }
  });

  test('streams records as NDJSON string arrays', async () => {
    const result = await runCli('lines', csvFixturePath('rfc4180/simple-lf.csv'), '--json');

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('["id","name","total"]\n["7","Ada","12"]\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('escapes quoted multiline fields in JSON output', async () => {
    const result = await runCli(
      'lines',
      quotedPath,
      '--delimiter',
      ';',
      '--json',
      '--limit',
      '3',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      '["id","text","note"]\n["1","a,b","say \\"hi\\""]\n["2","multi\\nline",""]\n',
    );
    expect(result.stderr.toString()).toBe('');
  });

  test('applies filters and projections before JSON output', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('api/unquoted-people-sp-filter.csv'),
      '--delimiter',
      ';',
      '--columns',
      '0,1',
      '--where-eq',
      '2=SP',
      '--json',
      '--limit',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('["1","Ana"]\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('applies repeated shorthand transforms to physical columns after filtering', async () => {
    const path = join(temporaryDirectory, 'transform-shorthand.csv');
    await Bun.write(path, 'city;state;name\n São Paulo ; sP ; Ádá \n Rio ;SP; Bia \n');

    const result = await runCli(
      'lines',
      path,
      '--skip-rows',
      '1',
      '--columns',
      '2,0,1',
      '--where-eq',
      '1= sP ',
      '--transform',
      '0,2=trim,unaccent,upper',
      '--transform',
      '1=trim,lower',
      '--json',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('["ADA","SAO PAULO","sp"]\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('combines shorthand and JSON transforms with strict headers and CSV output', async () => {
    const path = join(temporaryDirectory, 'transform-json.csv');
    await Bun.write(path, 'city;amount;code;state;date\n São Paulo ;12.50;ab-12 cd-34; sp ;20261117\n Rio ;8.5;other;XX;29/02/2023\n');
    const chains = [
      { columns: [1], steps: [{ op: 'replace', search: '.', replacement: ',' }] },
      { columns: [2], steps: [{ op: 'replace', search: { source: '([A-Z]+)-(\\d+)', flags: 'gi' }, replacement: '$2/$1' }] },
      { columns: [3], steps: [{ op: 'trim' }, { op: 'upper' }, { op: 'map', values: { SP: 'São Paulo' }, defaultValue: '' }] },
      { columns: [4], steps: [{ op: 'date', format: 'DD/MM/YYYY', defaultValue: 'Unknown' }] },
    ];

    const result = await runCli(
      'lines',
      path,
      '--strict',
      '--expected-header',
      'city',
      '--expected-header',
      'amount',
      '--expected-header',
      'code',
      '--expected-header',
      'state',
      '--expected-header',
      'date',
      '--skip-rows',
      '1',
      '--transform',
      '0=trim,unaccent,upper',
      '--transform-json',
      JSON.stringify(chains),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('SAO PAULO,"12,50",12/ab 34/cd,São Paulo,17/11/2026\nRIO,"8,5",other,,Unknown\n');
    expect(result.stderr.toString()).toBe('');
  });

  test.each(
    [
      [['--transform', '0trim'], 'invalid value'],
      [['--transform', '0,=trim'], '--transform[0] must start with comma-separated decimal column indexes'],
      [['--transform', '0=trim,replace'], '--transform[0] expected trim, upper, lower, or unaccent'],
      [['--transform', '2025=trim'], 'transform column out of range'],
      [['--transform', '0,0=trim'], 'transform column repeated: 0'],
      [['--transform-json', '['], 'invalid value'],
      [['--transform-json', '{}'], '--transform-json must be a JSON array of chains'],
      [['--transform-json', '[null]'], '--transform-json[0] must be an object with columns and steps'],
      [['--transform-json', '[{"columns":0,"steps":[{"op":"trim"}]}]'], '--transform-json[0].columns must be a non-empty array'],
      [['--transform-json', '[{"columns":[],"steps":[{"op":"trim"}]}]'], '--transform-json[0].columns must be a non-empty array'],
      [['--transform-json', '[{"columns":["0"],"steps":[{"op":"trim"}]}]'], '--transform-json[0].columns[0] must be a number'],
      [['--transform-json', '[{"columns":[0],"steps":[]}]'], '--transform-json[0].steps must be a non-empty array'],
      [['--transform-json', '[{"columns":[0],"steps":["trim"]}]'], '--transform-json[0].steps[0] must be an object with an op property'],
      [
        ['--transform-json', '[{"columns":[0],"steps":[{"op":"trim","value":0}]}]'],
        '--transform-json[0].steps[0] contains unknown property: value',
      ],
      [
        ['--transform-json', '[{"columns":[0],"steps":[{"op":"map","values":[]}]}]'],
        '--transform-json[0].steps[0].values must be an object of strings',
      ],
      [
        ['--transform-json', '[{"columns":[0],"steps":[{"op":"map","values":{"SP":1}}]}]'],
        '--transform-json[0].steps[0].values["SP"] must be a string',
      ],
      [
        ['--transform-json', '[{"columns":[0],"steps":[{"op":"date","format":"MM/DD/YYYY"}]}]'],
        '--transform-json[0].steps[0].format must be YYYY-MM-DD, DD-MM-YYYY, or DD/MM/YYYY',
      ],
      [
        ['--transform-json', '[{"columns":[0],"steps":[{"op":"capitalize"}]}]'],
        '--transform-json[0].steps[0].op is an unknown transform',
      ],
      [
        ['--columns', '0', '--transform-json', '[{"columns":[1],"steps":[{"op":"replace","search":{"source":"(?=a)"},"replacement":""}]}]'],
        '--transform-json[0].steps[0].search:',
      ],
      [
        ['--transform', '1=trim', '--transform-json', '[{"columns":[1],"steps":[{"op":"upper"}]}]'],
        'transform column repeated: 1',
      ],
    ] as const,
  )('rejects invalid transform arguments %j before opening the CSV', async (args, message) => {
    const result = await runCli('lines', join(temporaryDirectory, 'missing.csv'), ...args);
    expectUsageError(result, message, 'lines');
  });

  test.each(['count', 'probe'])('rejects transform options in %s', async (command) => {
    for (const [option, value,] of [['--transform', '0=trim'], ['--transform-json', '[]']] as const) {
      const result = await runCli(command, join(temporaryDirectory, 'missing.csv'), option, value);
      expectUsageError(result, `unexpected argument '${option}'`, command);
    }
  });

  test('quotes fields for the output delimiter', async () => {
    const result = await runCli(
      'lines',
      quotedPath,
      '--delimiter',
      ';',
      '--output-delimiter',
      ',',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      'id,text,note\n1,"a,b","say ""hi"""\n2,"multi\nline",\n3,plain,done\n',
    );
    expect(result.stderr.toString()).toBe('');
  });

  test('uses the selected output delimiter', async () => {
    const result = await runCli(
      'lines',
      quotedPath,
      '--delimiter',
      ';',
      '--output-delimiter',
      '|',
      '--limit',
      '2',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id|text|note\n1|a,b|"say ""hi"""\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('streams rows matching repeated --where-in values in the requested column order', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('api/unquoted-people-sp-filter.csv'),
      '--delimiter',
      ';',
      '--columns',
      '1,0',
      '--where-in',
      '2=SP',
      '--where-in',
      '2=RJ',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('Ana,1\nJoao,2\nBia,3\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('supports compressed lines input', async () => {
    const result = await runCli(
      'lines',
      gzipPath,
      '--compression',
      'auto',
      '--delimiter',
      ';',
      '--limit',
      '2',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n1,Ada\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('empty files count as zero and emit no bytes', async () => {
    const path = csvFixturePath('empty.csv');
    const count = await runCli('count', path);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('0\n');
    const result = await runCli('lines', path);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
  });

  test('count reads a single-column projection produced by lines', async () => {
    const path = join(temporaryDirectory, 'projected.csv');
    const projected = await runCli('lines', equalsPath, '--columns', '0');
    expect(projected.exitCode).toBe(0);
    await Bun.write(path, projected.stdout);
    const count = await runCli('count', path);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('3\n');
  });

  test('stops after the requested 1-indexed output record', async () => {
    const result = await runCli('lines', csvFixturePath('rfc4180/simple-lf.csv'), '--limit', '1');

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name,total\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('applies the line limit after filtering', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('api/unquoted-people-sp-filter.csv'),
      '--delimiter',
      ';',
      '--where-eq',
      '2=SP',
      '--limit',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('1,Ana,SP\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('count and lines skip input records before filtering', async () => {
    const path = csvFixturePath('api/unquoted-people-sp-filter.csv');
    const selection = ['--skip-rows', '1', '--where-eq', '2=SP', '--chunk-size', '8'];
    const count = await runCli('count', path, ...selection);
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('2\n');
    const lines = await runCli('lines', path, ...selection, '--limit', '1', '--columns', '1', '--json');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.toString()).toBe('["Ana"]\n');
  });

  test('count stops strict validation after the requested number of matches', async () => {
    const path = join(temporaryDirectory, 'count-limit.csv');
    await Bun.write(path, 'status,name\nkeep,skip\ndrop,one\nkeep,Ada\ndrop,two\nkeep,Grace\nbad,"unfinished\n');
    const args = ['count', path, '--strict', '--encoding', 'utf8', '--delimiter', ',', '--skip-rows', '2', '--where-eq', '0=keep'];
    for (const chunkSize of ['8', '1024']) {
      const result = await runCli(...args, '--limit', '2', '--min-data-rows', '5', '--chunk-size', chunkSize);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe('2\n');
      expect(result.stderr.toString()).toBe('');
    }
    expectCommandError(await runCli(...args, '--limit', '3'), 'unterminated quoted field');
  });

  test('skips a multiline record as one record across chunks', async () => {
    const lines = await runCli('lines', quotedPath, '--skip-rows', '3', '--chunk-size', '1');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.toString()).toBe('3,plain,done\n');
    const count = await runCli('count', quotedPath, '--skip-rows', '99');
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('0\n');
  });

  test('accepts zero for skip and limit', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const count = await runCli('count', path, '--skip-rows', '0');
    expect(count.exitCode).toBe(0);
    expect(count.stdout.toString()).toBe('2\n');
    const limitedCount = await runCli('count', path, '--limit', '0');
    expect(limitedCount.exitCode).toBe(0);
    expect(limitedCount.stdout.toString()).toBe('0\n');
    const lines = await runCli('lines', path, '--skip-rows', '1', '--limit', '0');
    expect(lines.exitCode).toBe(0);
    expect(lines.stdout.length).toBe(0);
  });

  test('validates filter options even when the line limit is zero', async () => {
    const result = await runCli('lines', 'input.csv', '--limit', '0', '--where', '{"column":1}');
    expectUsageError(result, '--where must contain equals, in, notEquals, notIn, startsWith, or regex', 'lines');
  });

  test('counts a quoted multiline record as one output record', async () => {
    const result = await runCli(
      'lines',
      quotedPath,
      '--delimiter',
      ';',
      '--limit',
      '3',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,text,note\n1,"a,b","say ""hi"""\n2,"multi\nline",\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('does not validate input after the requested line', async () => {
    const result = await runCli(
      'lines',
      strictPrefixPath,
      '--strict',
      '--limit',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n');
    expect(result.stderr.toString()).toBe('');
  });

  test('keeps records streamed before a later input error', async () => {
    const result = await runCli(
      'lines',
      strictPrefixPath,
      '--strict',
      '--chunk-size',
      '8',
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe('id,name\n');
    expect(result.stderr.toString()).toContain('strict CSV quote syntax error');
  });

  test('applies a strict line limit to compressed input', async () => {
    const result = await runCli(
      'lines',
      gzipPath,
      '--strict',
      '--limit',
      '1',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n');
  });

  test('exits successfully when the output pipe closes', () => {
    const result = Bun.spawnSync({
      cmd: [
        'bash',
        '-o',
        'pipefail',
        '-c',
        '"$1" "$2" lines "$3" | head -n 1 >/dev/null',
        'csv-lines-epipe',
        process.execPath,
        cliPath,
        join(temporaryDirectory, 'large.csv'),
      ],
      stderr: 'pipe',
      stdout: 'pipe',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
  });

  test('streams output larger than its write buffer', async () => {
    const result = await runCli('lines', join(temporaryDirectory, 'large.csv'));
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toStartWith('id,value\n0,value-0\n');
    expect(stdout).toEndWith('9999,value-9999\n');
    expect(stdout.split('\n')).toHaveLength(10_002);
    expect(result.stderr.toString()).toBe('');
  });

  test('lists subcommands with --help or no arguments', async () => {
    const result = await runCli('--help');

    expect(result.exitCode).toBe(0);
    for (const name of ['count', 'lines', 'probe', 'completion']) {
      expect(result.stdout.toString()).toContain(`\n  ${name} `);
    }
    expect(result.stdout.toString()).toContain('bunx @konstit/csv <command> <path>');
    expect(result.stderr.toString()).toBe('');
    expect(await runCli()).toEqual(result);
  });

  test.each([
    { term: 'xterm-256color', noColor: undefined, styled: true },
    { term: 'xterm-256color', noColor: '1', styled: false },
    { term: 'dumb', noColor: undefined, styled: false },
  ])('terminal help styling with TERM=$term and NO_COLOR=$noColor', async ({ term, noColor, styled }) => {
    const env = { ...process.env, TERM: term, NO_COLOR: noColor };
    const closed = Promise.withResolvers<void>();
    const chunks: Uint8Array[] = [];
    await using child = Bun.spawn([process.execPath, cliPath, 'count', '--help'], {
      env,
      terminal: {
        name: term,
        data: (_, data) => chunks.push(data),
        exit: () => closed.resolve(),
      },
    });
    const [exitCode,] = await Promise.all([child.exited, closed.promise]);
    const help = Buffer.concat(chunks).toString();
    const plain = Bun.stripANSI(help);
    expect(exitCode).toBe(0);
    expect(plain).toContain('Usage: csv count');
    expect(help !== plain).toBe(styled);
  });

  test('shows every count option in count help', async () => {
    const result = await runCli('count', '--help');
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain('Usage: csv count [options] <path>');
    expect(stdout).toContain('cat data.csv | csv count -');
    expect(stdout).toContain('shift_jis: aliases: sjis');
    expect(stdout).toContain('windows-1252: aliases: cp1252');
    expect(stdout).toContain('deflate-raw');
    expect(stdout).toContain('256KiB');
    for (
      const option of [
        '--delimiter',
        '--encoding',
        '--chunk-size',
        '--skip-rows',
        '--compression',
        '--zip-entry',
        '--max-compression-ratio',
        '--max-decompressed-bytes',
        '--strict',
        '--fixed-columns',
        '--columns',
        '--expected-header',
        '--require-header',
        '--min-data-rows',
        '--where',
        '--where-eq',
        '--where-in',
        '--where-neq',
        '--where-noin',
        '--where-prefix',
        '--where-regex',
      ]
    ) {
      expect(stdout).toContain(option);
    }
    expect(stdout).toContain('--where-eq 2=SP');
    expect(stdout).toContain('--where-regex \'1=/^ana/i\'');
    expect(stdout).toContain('Friendly filter clauses use AND.');
    expect(stdout).toContain('Advanced JSON can nest all, any, and not.');
    expect(stdout).toContain('Strict mode validates consumed records, including those rejected by filters.');
    expect(stdout).toContain('--max-record-bytes');
    expect(stdout).not.toContain('--worker-count');
    expect(result.stderr.toString()).toBe('');
  });

  test('help displays immediately and the help subcommand selects the same command', async () => {
    for (const name of ['count', 'lines', 'probe', 'completion']) {
      const expected = await runCli('help', name);
      expect(expected.exitCode).toBe(0);
      expect(expected.stdout.toString()).toContain(`Usage: csv ${name}`);
      const result = await runCli(name, '--help', '--bogus');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toEqual(expected.stdout);
      expect(result.stderr.length).toBe(0);
      expectUsageError(await runCli(name, '--bogus', '--help'), 'unexpected argument \'--bogus\'', name);
    }
  });

  test('generates completion scripts with csv commands, options and enum values', async () => {
    for (
      const [shell, header,] of [
        ['bash', '# bash completion for csv'],
        ['zsh', '#compdef csv'],
        ['fish', '# fish completion for csv'],
        ['powershell', '# PowerShell completion for csv'],
      ] as const
    ) {
      const result = await runCli('completion', shell);
      expect(result.exitCode).toBe(0);
      expect(result.stderr.length).toBe(0);
      const script = result.stdout.toString();
      expect(script).toStartWith(header);
      for (const candidate of ['probe', '--chunk-size', '--skip-rows', '--encoding', 'shift_jis', 'deflate-raw']) {
        expect(script).toContain(candidate);
      }
    }
    const invalid = await runCli('completion', 'unknown');
    expectUsageError(invalid, 'invalid value \'unknown\'', 'completion');
    expect(invalid.stderr.toString()).toContain('expected one of: bash, zsh, fish, powershell');
  });

  test('shows every lines option in lines help', async () => {
    const result = await runCli('lines', '--help');
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    for (
      const option of Object.keys(countOptionNames).concat('--json', '--output-delimiter', '--transform <', '--transform-json <')
    ) {
      expect(stdout).toContain(option);
    }
    expect(stdout).toContain('Emit at most N matching records');
    expect(stdout).toContain('cat data.csv | csv lines - --json');
    expect(stdout).toContain('Filters use original input column indexes.');
    expect(stdout).toContain('Strict validation includes skipped records');
    expect(stdout).not.toContain('--worker-count');
    expect(result.stderr.toString()).toBe('');
  });

  test('reports invalid lines usage without a stack trace', async () => {
    const result = await runCli('lines');
    expectUsageError(result, 'the following required arguments were not provided: <path>', 'lines');
  });

  for (
    const [value, message,] of [
      ['-1', 'expected an integer from 0 to 9007199254740991'],
      ['1.5', 'expected an integer'],
      ['9007199254740992', 'integer is outside the safe range'],
    ] as const
  ) {
    test.each([['count', '--limit'], ['lines', '--skip-rows'], ['lines', '--limit']])(`%s rejects %s ${value}`, async (command, option) => {
      const result = await runCli(command, csvFixturePath('rfc4180/simple-lf.csv'), `${option}=${value}`);
      expectUsageError(result, `invalid value '${value}' for '${option}': ${message}`, command);
    });
  }

  test('rejects an automatic output delimiter', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('rfc4180/simple-lf.csv'),
      '--output-delimiter',
      'auto',
    );

    expectUsageError(result, 'invalid value \'auto\' for \'--output-delimiter\': expected value matching', 'lines');
  });

  test('rejects a JSON output delimiter', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('rfc4180/simple-lf.csv'),
      '--json',
      '--output-delimiter',
      ';',
    );

    expectUsageError(result, 'arguments \'--json\' and \'--output-delimiter\' cannot be used together', 'lines');
  });

  test('checks minimum data rows within the consumed prefix', async () => {
    const path = csvFixturePath('rfc4180/simple-lf.csv');
    const args = ['--strict', '--min-data-rows', '1', '--limit', '1'];
    const short = await runCli('lines', path, ...args);
    expect(short.exitCode).toBe(1);
    expect(short.stderr.toString()).toContain('expected at least 1 data row(s), got 0');
    const result = await runCli('lines', path, ...args, '--skip-rows', '1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('7,Ada,12\n');
  });

  test('strict parsing stops inside a chunk at the requested record', async () => {
    const result = await runCli(
      'lines',
      strictPrefixPath,
      '--strict',
      '--limit',
      '1',
      '--chunk-size',
      '1024',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('id,name\n');
  });

  test('strict validation checks the original header when skipping rows', async () => {
    const result = await runCli(
      'lines',
      csvFixturePath('rfc4180/simple-lf.csv'),
      '--strict',
      '--limit',
      '1',
      '--skip-rows',
      '1',
      '--expected-header',
      'wrong',
    );

    expectCommandError(result, 'strict CSV schema error: expected 1 header field(s), got 3');
  });

  test('reports invalid usage without a stack trace', async () => {
    const result = await runCli('count');
    expectUsageError(result, 'the following required arguments were not provided: <path>');
  });

  const invalidOptionCases: readonly {
    arguments: readonly string[];
    message: string;
    name: string;
  }[] = [
    {
      arguments: ['--delimiter', '||'],
      message: 'invalid value \'||\' for \'--delimiter\': expected value matching',
      name: 'a multi-character delimiter',
    },
    {
      arguments: ['--delimiter', '"'],
      message: `invalid value '"' for '--delimiter': expected value matching`,
      name: 'a structural quote delimiter',
    },
    {
      arguments: ['--encoding', 'utf16'],
      message: 'invalid value \'utf16\' for \'--encoding\': unsupported encoding: utf16',
      name: 'an unsupported encoding',
    },
    {
      arguments: ['--chunk-size', '0'],
      message: 'invalid value \'0\' for \'--chunk-size\': expected at least 1 byte',
      name: 'a zero chunk size',
    },
    {
      arguments: ['--chunk-size', '67108865'],
      message: 'invalid value \'67108865\' for \'--chunk-size\': expected at most 64 MiB',
      name: 'an excessive chunk size',
    },
    {
      arguments: ['--fixed-columns', '0'],
      message: 'invalid value \'0\' for \'--fixed-columns\': expected an integer from 1 to 4294967295',
      name: 'a zero fixed column count',
    },
    {
      arguments: ['--selected-columns', '0'],
      message: 'unexpected argument \'--selected-columns\'',
      name: 'the removed column selection alias',
    },
    {
      arguments: ['--worker-count', '2'],
      message: 'unexpected argument \'--worker-count\'',
      name: 'the removed worker count option',
    },
    {
      arguments: ['--compression', 'unknown'],
      message:
        'invalid value \'unknown\' for \'--compression\': expected one of: auto, none, gzip, deflate, deflate-raw, brotli, zstd, zip',
      name: 'an unsupported compression format',
    },
    {
      arguments: ['--compression', 'zip', '--zip-entry', 'data.csv', '--max-compression-ratio', '1.5'],
      message: 'invalid value \'1.5\' for \'--max-compression-ratio\': expected an integer',
      name: 'a fractional ZIP compression ratio',
    },
    {
      arguments: ['--where', '{'],
      message: 'invalid value \'{\' for \'--where\': expected valid JSON',
      name: 'invalid filter JSON',
    },
    {
      arguments: ['--where', '[]'],
      message: '--where must be a JSON object',
      name: 'a non-object filter',
    },
    {
      arguments: ['--where', '{"all":[]}'],
      message: '--where.all must be a non-empty array',
      name: 'an empty AND filter',
    },
    {
      arguments: ['--where', '{"any":[]}'],
      message: '--where.any must be a non-empty array',
      name: 'an empty OR filter',
    },
    {
      arguments: ['--where', '{"not":[]}'],
      message: '--where.not must be a JSON object',
      name: 'an invalid NOT filter',
    },
    {
      arguments: ['--where', JSON.stringify(nestedNotFilter(129))],
      message: '--where nesting exceeds 128',
      name: 'excessive filter nesting',
    },
    {
      arguments: ['--where', '{"column":2,"in":[]}'],
      message: '--where.in must be a non-empty string array',
      name: 'an empty in filter',
    },
    {
      arguments: ['--where', '{"column":2,"notIn":[]}'],
      message: '--where.notIn must be a non-empty string array',
      name: 'an empty notIn filter',
    },
    {
      arguments: ['--where', '{"column":2,"equals":"SP","extra":true}'],
      message: '--where contains unknown property: extra',
      name: 'an unknown filter property',
    },
    {
      arguments: ['--where', '{"column":2,"equals":1}'],
      message: '--where.equals must be a string',
      name: 'a non-string filter value',
    },
    {
      arguments: ['--where', '{"equals":"SP"}'],
      message: '--where.column must be a number',
      name: 'a missing filter column',
    },
    {
      arguments: ['--where', '{"column":2025,"equals":"SP"}'],
      message: 'filter column out of range: 2025',
      name: 'an excessive filter column',
    },
    {
      arguments: ['--where', '{"column":2,"regex":{"flags":"i"}}'],
      message: '--where.regex.source must be a string',
      name: 'a regex without a source',
    },
    {
      arguments: ['--where', '{"column":2,"regex":{"source":"["}}'],
      message: 'Invalid regular expression',
      name: 'invalid JavaScript regex syntax',
    },
    {
      arguments: ['--where', '{"column":2,"regex":{"source":"SP","flags":"g"}}'],
      message: 'unsupported regular expression flags: g',
      name: 'unsupported regex flags',
    },
    {
      arguments: ['--where', '{"column":2,"regex":{"source":"(?=SP)"}}'],
      message: 'invalid regular expression: invalid perl operator',
      name: 'an RE2-incompatible regex',
    },
    {
      arguments: [
        '--where',
        JSON.stringify({
          all: Array.from({ length: 33 }, () => ({ column: 2, regex: { source: 'SP' } })),
        }),
      ],
      message: 'regex filter count out of range: 33',
      name: 'too many regex filters',
    },
    {
      arguments: [
        '--where',
        JSON.stringify({
          all: Array.from({ length: 2025 }, () => ({ column: 2, equals: 'SP' })),
        }),
      ],
      message: 'filter count out of range: 2025',
      name: 'too many filters',
    },
    {
      arguments: ['--columns', '2025'],
      message: 'invalid value \'2025\' for \'--columns\': selected column out of range: 2025',
      name: 'an excessive selected column',
    },
    {
      arguments: ['--where-eq', '2'],
      message: 'invalid value \'2\' for \'--where-eq\': expected KEY=VALUE with a non-empty key',
      name: 'an equality flag without a value separator',
    },
    {
      arguments: ['--where-eq', 'state=SP'],
      message: '--where-eq column must be an integer',
      name: 'a non-numeric friendly filter column',
    },
    {
      arguments: ['--where-prefix', '2025=A'],
      message: 'filter column out of range: 2025',
      name: 'an excessive friendly filter column',
    },
    {
      arguments: ['--where-regex', '1=^A'],
      message: '--where-regex must use <column>=/<pattern>/<flags>',
      name: 'a regex flag without literal syntax',
    },
    {
      arguments: ['--where-regex', '1=/[/'],
      message: 'Invalid regular expression',
      name: 'invalid friendly JavaScript regex syntax',
    },
    {
      arguments: ['--where-regex', '1=/(?=A)/'],
      message: 'invalid regular expression: invalid perl operator',
      name: 'a friendly RE2-incompatible regex',
    },
  ];

  for (const invalidCase of invalidOptionCases) {
    test(`rejects ${invalidCase.name}`, async () => {
      const result = await runCli(
        'count',
        csvFixturePath('api/unquoted-people-sp-filter.csv'),
        ...invalidCase.arguments,
      );

      expectUsageError(result, invalidCase.message);
    });
  }

  test.each(['count', 'lines'])('requires strict mode for header and data row checks in %s', async (command) => {
    const path = csvFixturePath('api/unquoted-people-sp-filter.csv');
    for (const args of [['--expected-header', 'id'], ['--require-header'], ['--min-data-rows', '1']]) {
      const result = await runCli(command, path, ...args);
      expectUsageError(result, 'argument group \'schema\' requires \'--strict\'', command);
    }
  });

  test('reports file errors without a stack trace', async () => {
    const missingPath = join(import.meta.dir, 'missing-cli-input.csv');
    const result = await runCli('count', missingPath);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('csv: ');
    expect(result.stderr.toString()).toContain('missing-cli-input.csv');
    expect(result.stderr.toString()).not.toContain('\n    at ');
  });
});

interface CliResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runCliFromPipe(stdin: Uint8Array, command: string, path = '/dev/stdin', ...options: string[]): CliResult {
  // Bun can back a byte-array stdin with a seekable file on Linux.
  return Bun.spawnSync({
    cmd: ['sh', '-c', 'cat | "$@"', 'csv-input-pipe', process.execPath, cliPath, command, path, '--chunk-size', '1', ...options],
    stdin,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
  });
}

async function runCli(...arguments_: string[]): Promise<CliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCommand(arguments_, {
    stdout: (chunk) => stdout.push(chunk),
    stderr: (chunk) => stderr.push(chunk),
  });
  return { exitCode, stdout: Buffer.from(stdout.join('')), stderr: Buffer.from(stderr.join('')) };
}

const countOptionNames = {
  '--chunk-size': true,
  '--columns': true,
  '--compression': true,
  '--delimiter': true,
  '--encoding': true,
  '--expected-header': true,
  '--fixed-columns': true,
  '--limit': true,
  '--max-compression-ratio': true,
  '--max-decompressed-bytes': true,
  '--min-data-rows': true,
  '--require-header': true,
  '--skip-rows': true,
  '--strict': true,
  '--where': true,
  '--where-eq': true,
  '--where-in': true,
  '--where-neq': true,
  '--where-noin': true,
  '--where-prefix': true,
  '--where-regex': true,
  '--zip-entry': true,
};

function nestedNotFilter(depth: number): unknown {
  let filter: unknown = { column: 0, equals: 'id' };
  for (let index = 0; index < depth; ++index) {
    filter = { not: filter };
  }
  return filter;
}

function expectUsageError(result: CliResult, message: string, command = 'count'): void {
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toBe('');
  expect(result.stderr.toString()).toContain(`csv: ${message}`);
  expect(result.stderr.toString()).toContain(`Run 'csv ${command} --help' for usage.`);
  expect(result.stderr.toString()).not.toContain('\n    at ');
}

function expectCommandError(result: CliResult, message: string, stdoutPrefix?: string): void {
  expect(result.exitCode).toBe(1);
  if (stdoutPrefix === undefined) {
    expect(result.stdout.toString()).toBe('');
  } else {
    expect(result.stdout.toString()).toStartWith(stdoutPrefix);
    expect(result.stderr.toString()).not.toContain(stdoutPrefix);
  }
  expect(result.stderr.toString()).toStartWith('csv: ');
  expect(result.stderr.toString()).toContain(message);
  expect(result.stderr.toString()).not.toContain('\n    at ');
}
