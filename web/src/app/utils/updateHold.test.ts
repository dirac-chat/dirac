import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  followHold,
  followSendsInHand,
  isInstallingUpdate,
  noteSendsInHand,
  someSendsInHand,
} from './updateHold';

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

test('the page lets its writes settle before it answers, with what was in hand at the hold', async () => {
  const shell = app();
  let inHand = false;
  stops.push(followSendsInHand(() => inHand));
  const order: string[] = [];
  let settled: () => void = () => undefined;
  stops.push(
    followHold(
      {
        ...shell.events(),
        answer: (now) => order.push(`answer ${now}`),
        settle: () =>
          new Promise<void>((resolve) => {
            settled = () => {
              order.push('settled');
              resolve();
            };
          }),
      },
      () => undefined
    )
  );
  shell.say(true);
  inHand = true;
  assert.deepEqual(order, [], 'answered before the writes settled');
  settled();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(order, ['settled', 'answer false']);
});

test('a hold said again keeps submissions stopped past the limit', async () => {
  const shell = app();
  stops.push(followHold(shell.events(40), () => undefined));
  shell.say(true);
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
    shell.say(true);
  }
  assert.equal(isInstallingUpdate(), true, 'the renewed hold ran out');
});

test('an account that is done says nothing about another', () => {
  noteSendsInHand('@kit:example.org', true);
  noteSendsInHand('@ada:example.org', true);
  noteSendsInHand('@ada:example.org', false);
  assert.equal(someSendsInHand(), true);
  noteSendsInHand('@kit:example.org', false);
  assert.equal(someSendsInHand(), false);
});
