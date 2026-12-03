import assert from 'node:assert/strict';
import test from 'node:test';
import { readInTurn } from './readInTurn';

test('shared files are read one at a time, in order, without the ones that fail', async () => {
  let reading = 0;
  let most = 0;
  const started: string[] = [];
  const failed: string[] = [];
  const read = async (name: string) => {
    started.push(name);
    reading += 1;
    most = Math.max(most, reading);
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    reading -= 1;
    if (name === 'b') throw new Error('unreadable');
    return name.toUpperCase();
  };
  const files = await readInTurn(['a', 'b', 'c'], read, (name) => failed.push(name));
  assert.deepEqual(files, ['A', 'C']);
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.deepEqual(failed, ['b']);
  assert.equal(most, 1);
});
