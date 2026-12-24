import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

type Told = { timeStamp: number; key?: string; clientX?: number; clientY?: number };
const listeners = new Map<string, (event: Told) => void>();
Object.assign(globalThis, {
  document: {
    addEventListener: (type: string, listener: (event: Told) => void) =>
      listeners.set(type, listener),
  },
});

// Imported once the page is there.
test('the second press of a double click', async (t) => {
  let now = 100_000;
  mock.method(performance, 'now', () => now);
  const { isSecondPress, madeAt, typedSince } = await import('./presses');
  const down = (timeStamp: number, clientX: number, clientY: number) =>
    listeners.get('pointerdown')?.({ timeStamp, clientX, clientY });
  const key = (timeStamp: number, name: string) =>
    listeners.get('keydown')?.({ timeStamp, key: name });

  await t.test('is one in the same place soon after', () => {
    down(1000 + 90_000, 200, 300);
    assert.equal(isSecondPress(91_050, false), false);
    down(91_200, 206, 296);
    assert.equal(isSecondPress(91_250, false), true);
    down(91_900, 206, 296);
    assert.equal(isSecondPress(91_950, false), false, 'later it is meant');
    down(92_000, 206, 340);
    assert.equal(isSecondPress(92_050, false), false, 'the next row is, too');
  });

  await t.test('is told by when it was made, not by when it is heard of', () => {
    now = 110_000;
    down(105_000, 10, 10);
    down(105_180, 10, 10);
    assert.equal(isSecondPress(105_200, false), true);
    down(107_000, 10, 10);
    assert.equal(isSecondPress(107_050, false), false);
  });

  await t.test('is the same key pressed again, or held down', () => {
    key(108_000, 'Enter');
    key(108_150, 'Enter');
    assert.equal(isSecondPress(108_160, true), true);
    key(108_300, 'a');
    key(108_400, 'Enter');
    assert.equal(isSecondPress(108_410, true), false, 'something was typed between');
    down(108_500, 0, 0);
    assert.equal(isSecondPress(108_510, false), false, 'a key is no press of the mouse');
  });

  await t.test('is told by the first press, where only that one is not meant', () => {
    // A key held down: its first press opened what the others would answer.
    [108_600, 108_700, 108_800, 108_900].forEach((at) => key(at, 'Enter'));
    assert.equal(isSecondPress(108_910, true, 108_650), true);
    // All of them were made in what came earlier.
    assert.equal(isSecondPress(108_910, true, 108_550), false);
  });

  await t.test('is known to follow what was typed', () => {
    key(108_920, 'Enter');
    key(108_930, 'y');
    key(108_940, 'Enter');
    assert.equal(typedSince(108_925), true);
    assert.equal(typedSince(108_935), false, 'typed before that');
    key(108_950, 'Enter');
    assert.equal(typedSince(108_925), false, 'only the same key');
    down(108_960, 5, 5);
    assert.equal(typedSince(108_925), false, 'no key');
  });

  await t.test('is no click of a pointer after two quick keys, nor the other way round', () => {
    key(108_970, 'Enter');
    key(108_980, 'Enter');
    assert.equal(isSecondPress(108_985, true), true);
    assert.equal(isSecondPress(108_985, false), false);
    down(108_990, 5, 5);
    down(108_995, 5, 5);
    assert.equal(isSecondPress(108_996, false), true);
    assert.equal(isSecondPress(108_996, true), false);
  });

  await t.test('is no click that nothing was pressed for', () => {
    down(109_000, 10, 10);
    down(109_100, 10, 10);
    now = 120_000;
    assert.equal(isSecondPress(118_000, false), false);
  });

  await t.test('counts from now where an engine counts from elsewhere', () => {
    assert.equal(madeAt({ timeStamp: 119_000 }), 119_000);
    assert.equal(madeAt({ timeStamp: 1_900_000_000_000 }), now);
    assert.equal(madeAt({ timeStamp: 0 }), now);
  });
});
