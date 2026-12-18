import test from 'node:test';
import assert from 'node:assert/strict';
import { makeUploader } from './upload';
import type { BackendClient } from '../../backend/client';
import type { FileRef } from '../../backend/protocol.gen';

/** A stand-in for the backend: staging waits for `finishStaging`, `media.upload` as told. */
const fakeBackend = (upload: () => Promise<unknown>) => {
  const discarded: string[] = [];
  const requests: string[] = [];
  let finishStaging: (() => void) | undefined;
  const backend = {
    stage: () =>
      new Promise<FileRef>((resolve) => {
        finishStaging = () => resolve({ id: 'native-1' });
      }),
    discard: (file: FileRef) => {
      discarded.push(file.id);
    },
    request: (name: string) => {
      requests.push(name);
      return name === 'media.upload' ? upload() : Promise.resolve({});
    },
    onEvent: () => () => undefined,
  } as unknown as BackendClient;
  return { backend, discarded, requests, finishStaging: () => finishStaging?.() };
};

const tick = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

test('uploads', async (t) => {
  const saved = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  t.after(() => {
    (globalThis as { window?: unknown }).window = saved;
  });

  await t.test('a file canceled while it is staged is dropped, never uploaded', async () => {
    const fake = fakeBackend(() => Promise.resolve({ url: 'mxc://example.org/a' }));
    const task = makeUploader(fake.backend, '@a:example.org')(new Blob(['abc']));
    task.cancel();
    await assert.rejects(task.promise, { name: 'AbortError' });
    fake.finishStaging();
    await tick();
    assert.deepEqual(fake.discarded, ['native-1']);
    assert.ok(!fake.requests.includes('media.upload'));
  });

  await t.test('a file whose upload fails is dropped', async () => {
    const fake = fakeBackend(() => Promise.reject(new Error('refused')));
    const task = makeUploader(fake.backend, '@a:example.org')(new Blob(['abc']));
    fake.finishStaging();
    await assert.rejects(task.promise, /refused/);
    assert.deepEqual(fake.discarded, ['native-1']);
  });

  await t.test(
    'an uploaded file is named to be dropped too, which the backend ignores',
    async () => {
      const fake = fakeBackend(() => Promise.resolve({ url: 'mxc://example.org/a' }));
      const task = makeUploader(fake.backend, '@a:example.org')(new Blob(['abc']));
      fake.finishStaging();
      assert.equal(await task.promise, 'mxc://example.org/a');
      assert.deepEqual(fake.discarded, ['native-1']);
    }
  );
});
