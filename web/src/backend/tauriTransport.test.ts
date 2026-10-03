import test from 'node:test';
import assert from 'node:assert/strict';
import { RAW_PARTS, stageInParts } from './tauriTransport';
import type { FileRef } from './protocol.gen';

type Call = { cmd: string; data: Uint8Array; headers: Record<string, string> };

const parts = (size: number) => ({ ...RAW_PARTS, size });

/** A stand-in for the plugin's `stage` command that records each call. */
const recorder = () => {
  const calls: Call[] = [];
  const call = (async (cmd: string, args?: unknown, options?: { headers?: unknown }) => {
    const headers = (options?.headers ?? {}) as Record<string, string>;
    calls.push({ cmd, data: args as Uint8Array, headers });
    return { id: headers['Dirac-Stage-Id'] ?? 'native-7' } satisfies FileRef;
  }) as unknown as Parameters<typeof stageInParts>[0];
  return { calls, call };
};

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

test('a large file goes over in parts, each naming the file', async () => {
  const { calls, call } = recorder();
  const content = bytes(25);
  const ref = await stageInParts(call, new Blob([content]), parts(10));
  assert.deepEqual(ref, { id: 'native-7' });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.cmd === 'plugin:dirac-host-tauri|stage'));
  assert.deepEqual(
    calls.map((c) => c.data.length),
    [10, 10, 5]
  );
  assert.deepEqual(
    calls.map((c) => [c.headers['Dirac-Stage-Id'], c.headers['Dirac-Stage-More']]),
    [
      [undefined, '1'],
      ['native-7', '1'],
      ['native-7', undefined],
    ]
  );
  const joined = new Uint8Array(calls.flatMap((c) => Array.from(c.data)));
  assert.deepEqual(joined, content);
});

test('a small file goes in one call, and an empty one too', async () => {
  const small = recorder();
  await stageInParts(small.call, new Blob([bytes(10)]), parts(10));
  assert.equal(small.calls.length, 1);
  assert.deepEqual(small.calls[0].headers, {});

  const empty = recorder();
  await stageInParts(empty.call, new Blob([]), parts(10));
  assert.equal(empty.calls.length, 1);
  assert.equal(empty.calls[0].data.length, 0);
  assert.deepEqual(empty.calls[0].headers, {});
});

test('a failed part fails the hand-over', async () => {
  let made = 0;
  const call = (async () => {
    made += 1;
    if (made === 2) throw new Error('the backend went away');
    return { id: 'native-1' };
  }) as unknown as Parameters<typeof stageInParts>[0];
  await assert.rejects(stageInParts(call, new Blob([bytes(30)]), parts(10)), /went away/);
  assert.equal(made, 2);
});

test('parts can travel as base64 where calls are JSON', async () => {
  const sent: unknown[] = [];
  const call = (async (_cmd: string, args?: unknown) => {
    sent.push(args);
    return { id: 'native-3' };
  }) as unknown as Parameters<typeof stageInParts>[0];
  const encoding = {
    size: 4,
    encode: async (part: Blob) => ({
      base64: Buffer.from(await part.arrayBuffer()).toString('base64'),
    }),
  };
  await stageInParts(call, new Blob(['abcdefghij']), encoding);
  assert.deepEqual(sent, [{ base64: 'YWJjZA==' }, { base64: 'ZWZnaA==' }, { base64: 'aWo=' }]);
});
