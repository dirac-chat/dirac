import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'jotai';
import type { UploadTask } from '../utils/upload';
import {
  UploadStatus,
  createUploadAtom,
  createUploadAtomFamily,
  createUploadFamilyObserverAtom,
} from './upload';

const file = () => new File(['12345'], 'a.txt', { type: 'text/plain' });
const task = { cancel: () => undefined } as unknown as UploadTask;

test('an upload goes from waiting to done, and says how far it is on the way', () => {
  const store = createStore();
  const given = file();
  const upload = createUploadAtom(given);
  assert.deepEqual(store.get(upload), { file: given, status: UploadStatus.Idle });
  // Before it runs there is nothing to say of its progress.
  store.set(upload, { progress: { loaded: 2, total: 5 } });
  assert.equal(store.get(upload).status, UploadStatus.Idle);

  store.set(upload, { task });
  assert.deepEqual(store.get(upload), {
    file: given,
    status: UploadStatus.Loading,
    task,
    progress: { loaded: 0, total: 5 },
  });
  store.set(upload, { progress: { loaded: 2, total: 5 } });
  assert.deepEqual(store.get(upload), {
    file: given,
    status: UploadStatus.Loading,
    task,
    progress: { loaded: 2, total: 5 },
  });
  store.set(upload, { mxc: 'mxc://example.org/a' });
  assert.deepEqual(store.get(upload), {
    file: given,
    status: UploadStatus.Success,
    mxc: 'mxc://example.org/a',
  });
});

test('an upload that failed can start over', () => {
  const store = createStore();
  const given = file();
  const upload = createUploadAtom(given);
  const error = new Error('Gone');
  store.set(upload, { task });
  store.set(upload, { error });
  assert.deepEqual(store.get(upload), { file: given, status: UploadStatus.Error, error });
  store.set(upload, { reset: true });
  assert.deepEqual(store.get(upload), { file: given, status: UploadStatus.Idle });
});

test('each file has one upload, whatever its name, until it is forgotten', () => {
  const store = createStore();
  const family = createUploadAtomFamily();
  const [one, same] = [file(), file()];
  assert.equal(family(one), family(one));
  assert.notEqual(family(one), family(same));
  store.set(family(one), { mxc: 'mxc://example.org/a' });
  assert.equal(store.get(family(same)).status, UploadStatus.Idle);
  family.remove(one);
  assert.equal(store.get(family(one)).status, UploadStatus.Idle);
});

test('a list of files is watched as one', () => {
  const store = createStore();
  const family = createUploadAtomFamily();
  const files = [file(), file()];
  const all = createUploadFamilyObserverAtom(family, files);
  let changes = 0;
  store.sub(all, () => {
    changes += 1;
  });
  store.set(family(files[1]), { mxc: 'mxc://example.org/b' });
  assert.deepEqual(
    store.get(all).map(({ status }) => status),
    [UploadStatus.Idle, UploadStatus.Success]
  );
  assert.equal(changes, 1);
});
