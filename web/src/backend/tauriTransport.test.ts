import test from 'node:test';
import assert from 'node:assert/strict';
import { RAW_PARTS, discardStaged, stageFile, stageInParts } from './tauriTransport';
import { HostFile } from './hostFile';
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

test('the first of several parts says the size of the whole file', async () => {
  const { calls, call } = recorder();
  await stageInParts(call, new Blob([bytes(25)]), parts(10));
  assert.deepEqual(
    calls.map((c) => c.headers['Dirac-Stage-Size']),
    ['25', undefined, undefined]
  );
});

test('a failed part fails the hand-over, and drops the file begun', async () => {
  let made = 0;
  const call = (async () => {
    made += 1;
    if (made === 2) throw new Error('the backend went away');
    return { id: 'native-1' };
  }) as unknown as Parameters<typeof stageInParts>[0];
  const discarded: string[] = [];
  await assert.rejects(
    stageInParts(call, new Blob([bytes(30)]), parts(10), (id) => discarded.push(id)),
    /went away/
  );
  assert.equal(made, 2);
  assert.deepEqual(discarded, ['native-1']);

  // A first part that fails begins nothing to drop.
  const refused = (async () => {
    throw new Error('refused');
  }) as unknown as Parameters<typeof stageInParts>[0];
  await assert.rejects(
    stageInParts(refused, new Blob([bytes(30)]), parts(10), (id) => discarded.push(id)),
    /refused/
  );
  assert.deepEqual(discarded, ['native-1']);
});

test('a file the page gives up on is dropped by its ID, and a failure to drop it goes unheard', async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  const call = (async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    throw new Error('the window is gone');
  }) as unknown as Parameters<typeof discardStaged>[0];
  discardStaged(call, 'native-9');
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(calls, [{ cmd: 'plugin:dirac-host-tauri|discard', args: { id: 'native-9' } }]);
});

test('a file staged in parts by stageFile is dropped when a part fails', async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  let parts2 = 0;
  const call = (async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === 'plugin:dirac-host-tauri|stage') {
      parts2 += 1;
      if (parts2 === 3) throw new Error('lost');
      return { id: 'native-5' } satisfies FileRef;
    }
    return undefined;
  }) as unknown as Parameters<typeof stageFile>[0];
  await assert.rejects(stageFile(call, new Blob([bytes(30)]), parts(10)), /lost/);
  assert.deepEqual(calls[calls.length - 1], {
    cmd: 'plugin:dirac-host-tauri|discard',
    args: { id: 'native-5' },
  });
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

test('a shared file goes by the ID of its copy, once, and never as the empty bytes the page has', async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  let copies = 1;
  const call = (async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === 'plugin:dirac-host-tauri|stage_share') {
      if (copies === 0) throw new Error('the shared file 4f0c-shared is gone');
      copies -= 1;
      return { id: 'native-3' } satisfies FileRef;
    }
    return { id: 'native-4' } satisfies FileRef;
  }) as unknown as Parameters<typeof stageFile>[0];

  const shared = new HostFile(
    '4f0c-shared',
    'http://dirac-media.localhost/share/4f0c-shared',
    'holiday.mp4',
    'video/mp4',
    400 * 1024 * 1024
  );
  assert.deepEqual(await stageFile(call, shared, parts(10)), { id: 'native-3' });
  assert.deepEqual(calls, [
    { cmd: 'plugin:dirac-host-tauri|stage_share', args: { share: '4f0c-shared' } },
  ]);
  // The copy went with the first hand-over, and the page has none of its
  // bytes: handing it over again fails, and says which file it was.
  calls.length = 0;
  await assert.rejects(
    stageFile(call, shared, parts(10)),
    /holiday\.mp4 is no longer on the device/
  );
  assert.deepEqual(
    calls.map((c) => c.cmd),
    ['plugin:dirac-host-tauri|stage_share']
  );

  // Any other file goes by its bytes.
  calls.length = 0;
  await stageFile(call, new Blob([bytes(10)]), parts(10));
  assert.deepEqual(
    calls.map((c) => c.cmd),
    ['plugin:dirac-host-tauri|stage']
  );
});
