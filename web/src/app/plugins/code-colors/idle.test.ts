import assert from 'node:assert/strict';
import test from 'node:test';
import { whenIdle } from './idle';

const wait = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test('work runs until nothing is left of it, in turn with other work', async () => {
  const ran: string[] = [];
  const pieces = (name: string, count: number) => {
    let left = count;
    whenIdle(() => {
      ran.push(name);
      left -= 1;
      return left > 0;
    });
  };
  pieces('a', 3);
  pieces('b', 2);
  await wait(200);
  assert.deepEqual(ran, ['a', 'b', 'a', 'b', 'a']);
});

test('work that is stopped does not go on, also when it is stopped while it runs', async () => {
  let runs = 0;
  let others = 0;
  const stop = whenIdle(() => {
    runs += 1;
    stop();
    return true;
  });
  whenIdle(() => {
    others += 1;
    return others < 3;
  });
  await wait(200);
  assert.equal(runs, 1);
  assert.equal(others, 3);
});
