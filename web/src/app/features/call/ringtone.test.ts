import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { ringToneSwitch, tonesWithin } from './ringtone';

test('turning sounds off stops a ring tone that plays, and on starts it again', () => {
  const heard: string[] = [];
  const tone = ringToneSwitch(() => {
    heard.push('start');
    return () => heard.push('stop');
  });
  tone.set(true);
  tone.set(true);
  assert.deepEqual(heard, ['start'], 'one tone at a time');
  tone.set(false);
  assert.deepEqual(heard, ['start', 'stop'], 'stopped at once');
  tone.set(false);
  tone.set(true);
  assert.deepEqual(heard, ['start', 'stop', 'start']);
  tone.set(false);
  assert.deepEqual(heard, ['start', 'stop', 'start', 'stop']);
});

test("a ring tone stops at the ring's end by its own timer, and never starts after it", () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  try {
    const heard: string[] = [];
    const tone = ringToneSwitch((until) => {
      heard.push(`start until ${until}`);
      return () => heard.push(`stop at ${Date.now()}`);
    }, 31_000);
    tone.set(true);
    mock.timers.tick(29_999);
    assert.deepEqual(heard, ['start until 31000']);
    mock.timers.tick(1);
    assert.deepEqual(heard, ['start until 31000', 'stop at 31000']);
    tone.set(true);
    assert.equal(heard.length, 2, 'not again once the ring is over');
  } finally {
    mock.timers.reset();
  }
});

test("no tone is scheduled to sound past the ring's end", () => {
  assert.equal(tonesWithin(10).length, 4);
  assert.deepEqual(
    tonesWithin(1.4).map(({ start }) => start),
    [0, 0.4, 1]
  );
  assert.deepEqual(tonesWithin(0.3), []);
  assert.deepEqual(tonesWithin(-1), []);
});
