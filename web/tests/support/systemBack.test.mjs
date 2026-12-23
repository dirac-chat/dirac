import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backOutcome, pressBack } from './systemBack.mjs';

const PKG = 'chat.dirac.dev';
const done = (trigger) =>
  `D CoreBackPreview: onBackNavigationDone backType=4, triggerBack=${trigger}`;
const STARTED = 'D CoreBackPreview: startBackNavigation currentTask=Task{1 A=1:chat.dirac.dev}';
const NEVER_STARTED = 'D ShellBackPreview: onGestureFinished called while no gesture is started';
const LEFT = 'I ActivityTaskManager: moveTaskToBack: Task{1 type=standard A=1:chat.dirac.dev}';

test("Android's log says what became of a Back", () => {
  assert.equal(backOutcome('', PKG), 'none');
  assert.equal(backOutcome(STARTED, PKG), 'none');
  assert.equal(backOutcome([STARTED, done(true)].join('\n'), PKG), 'passed');
  assert.equal(backOutcome([STARTED, done(true), LEFT].join('\n'), PKG), 'left');
  assert.equal(backOutcome([STARTED, done(true), LEFT].join('\n'), 'org.example'), 'passed');
  assert.equal(backOutcome([STARTED, done(false)].join('\n'), PKG), 'dropped');
  assert.equal(backOutcome(NEVER_STARTED, PKG), 'dropped');
});

/** A device whose presses end as `ends` says, one after another. */
const deviceWhere = (ends) => {
  const said = [];
  let presses = 0;
  let count = 0;
  return {
    said,
    presses: () => presses,
    back: () =>
      pressBack({
        press: async () => {
          if (ends[presses].asked) count += 1;
          presses += 1;
        },
        asked: async () => count,
        outcome: async () => ends[presses - 1].outcome,
        say: (line) => said.push(line),
        wait: 30,
        every: 1,
      }),
  };
};
const dropped = { outcome: 'dropped', asked: false };

test('a Back the app was asked about is made once', async () => {
  const phone = deviceWhere([{ outcome: 'passed', asked: true }]);
  await phone.back();
  assert.equal(phone.presses(), 1);
  assert.deepEqual(phone.said, []);
});

test('a Back that left the app is made once', async () => {
  const phone = deviceWhere([{ outcome: 'left', asked: false }]);
  await phone.back();
  assert.equal(phone.presses(), 1);
});

test('a gesture Android dropped is made again, and said', async () => {
  const phone = deviceWhere([dropped, { outcome: 'passed', asked: true }]);
  await phone.back();
  assert.equal(phone.presses(), 2);
  assert.equal(phone.said.length, 1);
});

test('gestures dropped every time fail', async () => {
  const phone = deviceWhere([dropped, dropped, dropped]);
  await assert.rejects(phone.back(), /Android dropped the Back gesture 3 times/);
  assert.equal(phone.presses(), 3);
});

test('a Back lost anywhere else fails and is never made again', async () => {
  const unasked = deviceWhere([{ outcome: 'passed', asked: false }]);
  await assert.rejects(unasked.back(), /its page was not asked/);
  assert.equal(unasked.presses(), 1);
  const nowhere = deviceWhere([{ outcome: 'none', asked: false }]);
  await assert.rejects(nowhere.back(), /neither the app nor Android's log/);
  assert.equal(nowhere.presses(), 1);
});
