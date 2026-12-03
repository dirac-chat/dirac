import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { followHold, followSendsInHand, isInstallingUpdate } from './updateHold';

/** The app's side of the hold, driven by the test. */
const app = () => {
  const answers: boolean[] = [];
  let onHold: ((holding: boolean) => void) | undefined;
  return {
    answers,
    say: (holding: boolean) => onHold?.(holding),
    events: (limitMs?: number) => ({
      listen: (handler: (holding: boolean) => void) => {
        onHold = handler;
        return () => {
          onHold = undefined;
        };
      },
      answer: (inHand: boolean) => answers.push(inHand),
      limitMs,
    }),
  };
};

const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
});

test('the answer to a hold says whether a message is in hand at that instant', () => {
  const shell = app();
  let inHand = false;
  stops.push(followSendsInHand(() => inHand));
  const seen: boolean[] = [];
  stops.push(followHold(shell.events(), (now) => seen.push(now)));

  inHand = true;
  shell.say(true);
  assert.equal(isInstallingUpdate(), true);
  assert.deepEqual(shell.answers, [true]);

  shell.say(false);
  assert.equal(isInstallingUpdate(), false, 'the app let submissions go again');
  inHand = false;
  shell.say(true);
  assert.deepEqual(shell.answers, [true, false]);
  assert.deepEqual(seen, [false, true, false, true]);
});

test('a check that throws counts as a message in hand', () => {
  const shell = app();
  stops.push(
    followSendsInHand(() => {
      throw new Error('broken');
    })
  );
  stops.push(followHold(shell.events(), () => undefined));
  shell.say(true);
  assert.deepEqual(shell.answers, [true]);
});

test('a missed end of the hold ends it after the limit', async () => {
  const shell = app();
  const seen: boolean[] = [];
  stops.push(followHold(shell.events(30), (now) => seen.push(now)));
  shell.say(true);
  assert.equal(isInstallingUpdate(), true);
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });
  assert.equal(isInstallingUpdate(), false, 'the composer takes messages again');
  assert.deepEqual(seen, [false, true, false]);
});

test('a hold the page missed the end of ends when its follower is set up again', () => {
  const shell = app();
  const stop = followHold(shell.events(), () => undefined);
  shell.say(true);
  assert.equal(isInstallingUpdate(), true);

  // The follower is set up again without being taken down first, as when
  // its owner remounts.
  const seen: boolean[] = [];
  stops.push(followHold(app().events(), (now) => seen.push(now)));
  assert.equal(isInstallingUpdate(), false);
  assert.deepEqual(seen, [false]);
  stop();

  // Taking a follower down ends the hold too.
  const again = app();
  const stopAgain = followHold(again.events(), () => undefined);
  again.say(true);
  stopAgain();
  assert.equal(isInstallingUpdate(), false);
});
