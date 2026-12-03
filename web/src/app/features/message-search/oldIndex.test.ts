import test from 'node:test';
import assert from 'node:assert/strict';
import { keepRemoving, removeOldIndexFrom } from './oldIndex';

const settle = (ms = 0) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test('the old index held open by an older tab is removed once it lets go', async () => {
  let held = 2;
  let tries = 0;
  const root = async () => ({
    removeEntry: async () => {
      tries += 1;
      if (held > 0) {
        held -= 1;
        throw Object.assign(new Error('in use'), { name: 'NoModificationAllowedError' });
      }
    },
  });
  let done = 0;
  keepRemoving(
    () => removeOldIndexFrom(root),
    () => {
      done += 1;
    },
    1
  );
  await settle(50);
  assert.equal(tries, 3);
  assert.equal(done, 1);
});

test('nothing is recorded where there is no private file system', async () => {
  assert.equal(await removeOldIndexFrom(undefined), 'unsupported');
  let done = 0;
  keepRemoving(
    () => removeOldIndexFrom(undefined),
    () => {
      done += 1;
    },
    1
  );
  await settle(10);
  assert.equal(done, 0);
});

test('an index that was never there counts as removed', async () => {
  const root = async () => ({
    removeEntry: async () => {
      throw Object.assign(new Error('none'), { name: 'NotFoundError' });
    },
  });
  assert.equal(await removeOldIndexFrom(root), 'removed');
});
