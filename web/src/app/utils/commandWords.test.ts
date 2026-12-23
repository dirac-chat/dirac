import assert from 'node:assert/strict';
import test from 'node:test';
import { forWords } from './commandWords';

const run = async (typed: string) => {
  const done: string[][] = [];
  const failure = await forWords(
    typed,
    'a number',
    (word) => /^\d+$/.test(word),
    async (words) => done.push(words)
  ).then(
    () => undefined,
    (error: Error) => error.message
  );
  return [done, failure];
};

test('what a command takes is done, and the rest is named', async () => {
  assert.deepEqual(await run('1  2 '), [[['1', '2']], undefined]);
  assert.deepEqual(await run('1 two 3 four'), [[['1', '3']], 'not a number: two, four']);
  assert.deepEqual(await run('two'), [[], 'not a number: two']);
  assert.deepEqual(await run('  '), [[], 'it needs a number']);
});
