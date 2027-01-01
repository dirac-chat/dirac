import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

type Told = {
  timeStamp: number;
  key?: string;
  repeat?: boolean;
  detail?: number;
  clientX?: number;
  clientY?: number;
};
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
  const { isSecondPress, madeAt, pressRefused, typedSince } = await import('./presses');
  const down = (timeStamp: number, clientX: number, clientY: number) =>
    listeners.get('pointerdown')?.({ timeStamp, clientX, clientY });
  const key = (timeStamp: number, name: string, repeat = false) =>
    listeners.get('keydown')?.({ timeStamp, key: name, repeat });
  const click = (timeStamp: number, detail = 1) => listeners.get('click')?.({ timeStamp, detail });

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

  await t.test('is none of who presses on and on what has not taken one yet', () => {
    // What is pressed counts presses from `from` on, and tells which count.
    const counted = (
      presses: number[],
      from: number,
      press: (at: number) => void,
      byKey = false
    ): number[] =>
      presses.filter((at) => {
        press(at);
        click(at + 10, byKey ? 0 : 1);
        if (at + 10 >= from && !isSecondPress(at + 10, byKey, undefined, from)) return true;
        pressRefused(at + 10, byKey);
        return false;
      });
    const finger = (at: number) => down(at, 40, 40);
    now = 200_000;
    const quick = (start: number) => [0, 200, 400, 600, 800, 1000].map((ms) => start + ms);
    assert.deepEqual(counted(quick(150_050), 150_250, finger), [150_850], 'one of them');
    // A double click for what stood there before is over by then.
    assert.deepEqual(counted([151_950, 152_300], 152_000, finger), []);
    // One that was for something else, and did it, is followed by nothing.
    finger(153_000);
    click(153_010);
    assert.deepEqual(counted(quick(153_200), 153_100, finger), []);
    // A button that takes none yet is not told of a click.
    finger(155_000);
    finger(155_300);
    assert.deepEqual(counted([155_600], 155_050, finger), [155_600]);
    const enter = (at: number) => key(at, 'Enter');
    assert.deepEqual(counted(quick(157_050), 157_250, enter, true), [157_850], 'by key, too');
    const holds = (at: number) => key(at, 'Enter', at > 159_050);
    assert.deepEqual(counted(quick(159_050), 159_250, holds, true), [], 'not by one held down');
    enter(161_000);
    assert.deepEqual(counted(quick(161_200), 161_100, enter, true), [], 'nor one that wrote');
  });

  await t.test('is one also where a busy page tells of both presses first', () => {
    now = 200_000;
    down(170_000, 40, 40);
    down(170_200, 40, 40);
    const counts = [170_010, 170_210].map((at) => {
      click(at);
      const counted = !isSecondPress(at, false, undefined, 160_000);
      if (!counted) pressRefused(at, false);
      return counted;
    });
    assert.deepEqual(counts, [true, false]);
    down(170_400, 40, 40);
    click(170_410);
    assert.equal(isSecondPress(170_410, false, undefined, 160_000), true, 'nor does a third');
  });

  await t.test('is no click that nothing was pressed for', () => {
    down(209_000, 10, 10);
    down(209_100, 10, 10);
    now = 220_000;
    assert.equal(isSecondPress(218_000, false), false);
  });

  await t.test('counts from now where an engine counts from elsewhere', () => {
    assert.equal(madeAt({ timeStamp: 219_000 }), 219_000);
    assert.equal(madeAt({ timeStamp: 1_900_000_000_000 }), now);
    assert.equal(madeAt({ timeStamp: 0 }), now);
  });
});
