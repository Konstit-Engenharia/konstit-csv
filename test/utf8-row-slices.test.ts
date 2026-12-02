import {
  expect,
  spyOn,
  test,
} from 'bun:test';
import { csv } from '../src/index.ts';
import { native } from '../src/native.ts';

const options = { encoding: 'utf8', delimiter: ';' } as const;

const bytes = Buffer.concat([
  Buffer.from(`id;value;note\n1;"😀가é";""\n2;"a""b";"${'𝄞'.repeat(315)}"\n3;value;`),
  Buffer.from([0xe2, 0x82, 0xff]),
  Buffer.from('\n4;last\n5;終端;"a\r\nb"'),
]);

async function* chunks(): AsyncGenerator<Uint8Array> {
  yield bytes.subarray(0, bytes.length - 12);
  yield bytes.subarray(bytes.length - 12);
}

test('slices UTF-8 arrays without changing window decoding or projected fields', async () => {
  for (const columns of [undefined, [2, 0, 1] as const]) {
    const unbounded = await Array.fromAsync(csv.rows(chunks(), { ...options, columns }));
    const bounded = await Array.fromAsync(csv.rows(chunks(), { ...options, columns, maxBatchRows: 2 }));
    expect(bounded.every((batch) => batch.length === 1 || batch.length === 2)).toBe(true);
    expect(bounded.flat()).toEqual(unbounded.flat());
  }
});

test('slices UTF-8 mapped rows while preserving headers, row limits, and missing fields', async () => {
  const mapped = { ...options, headers: true, mapped: true, columns: ['note', 'id'], limit: 4 } as const;
  const unbounded = await Array.fromAsync(csv.rows(chunks(), mapped));
  const bounded = await Array.fromAsync(csv.rows(chunks(), { ...mapped, maxBatchRows: 1 }));
  expect(bounded.map((batch) => batch.length)).toEqual([1, 1, 1, 1]);
  expect(bounded.flat()).toEqual(unbounded.flat());
});

test('slices ASCII fields and maps ragged rows without shifting the next record', async () => {
  async function* input(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('first;alpha;extra\nsecond\nthird;gamma\n');
  }

  const capped = { ...options, maxBatchRows: 1 };
  expect(await Array.fromAsync(csv.rows(input(), capped))).toEqual([
    [['first', 'alpha', 'extra']],
    [['second']],
    [['third', 'gamma']],
  ]);
  expect(await Array.fromAsync(csv.rows(input(), { ...capped, headers: ['id', 'value'], mapped: true }))).toEqual([
    [{ id: 'first', value: 'alpha' }],
    [{ id: 'second', value: '' }],
    [{ id: 'third', value: 'gamma' }],
  ]);
});

test('closes a borrowed native batch on early iterator return and retains yielded strings', async () => {
  using destroy = spyOn(native.symbols, 'csv_batch_destroy');
  const iterator = csv.rows(chunks(), { ...options, maxBatchRows: 1 });
  const first = await iterator.next();
  expect(first.value).toEqual([['id', 'value', 'note']]);
  const before = destroy.mock.calls.length;
  await iterator.return();
  expect(destroy.mock.calls.length).toBe(before + 1);
  expect(first.value).toEqual([['id', 'value', 'note']]);
});

test('closes the native batch before handing off its last UTF-8 slice', async () => {
  async function* input(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('first;α\nsecond;β\n');
  }

  using destroy = spyOn(native.symbols, 'csv_batch_destroy');
  const settings = { ...options, maxBatchRows: 1 };
  async function check<T>(iterator: AsyncGenerator<T[], void>, first: T, last: T): Promise<void> {
    try {
      const head = await iterator.next();
      expect(head.value).toEqual([first]);
      const before = destroy.mock.calls.length;
      expect((await iterator.next()).value).toEqual([last]);
      expect(destroy.mock.calls.length).toBe(before + 1);
      expect(head.value).toEqual([first]);
    } finally {
      await iterator.return();
    }
  }

  await check(csv.rows(input(), settings), ['first', 'α'], ['second', 'β']);
  await check(
    csv.rows(input(), { ...settings, headers: ['id', 'value'], mapped: true }),
    { id: 'first', value: 'α' },
    { id: 'second', value: 'β' },
  );
});
