import test from 'node:test';
import assert from 'node:assert/strict';
import { TypingClock, typingNotifier } from './typingNotice';

// The backend sends a start only when its last one is more than this old.
const SDK_RESENDS_AFTER_MS = 3000;
// Each start keeps the user shown as typing this long.
const NOTICE_LASTS_MS = 4000;

/** A clock whose timers run only when the test moves it on. */
const fakeClock = () => {
  let time = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: TypingClock = {
    setTimeout: (run, ms) => {
      next += 1;
      timers.set(next, { at: time + ms, run });
      return next;
    },
    clearTimeout: (timer) => {
      timers.delete(timer as number);
    },
  };
  return {
    clock,
    now: () => time,
    pending: () => timers.size,
    advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].run();
      }
      time = end;
    },
  };
};

[50, 200, 499, 850, 1700, 3000].forEach((keystrokeMs) => {
  test(`typing for twelve seconds, a key every ${keystrokeMs} ms, is shown the whole time`, () => {
    const fake = fakeClock();
    const sent: { at: number; typing: boolean }[] = [];
    const notice = typingNotifier((typing) => sent.push({ at: fake.now(), typing }), fake.clock);
    let lastKey = 0;
    while (fake.now() < 12_000) {
      lastKey = fake.now();
      notice(true);
      fake.advance(keystrokeMs);
    }
    assert.ok(
      sent.every((entry) => entry.typing),
      `stopped while typing: ${JSON.stringify(sent)}`
    );
    assert.equal(sent[0]?.at, 0);
    sent.slice(1).forEach((entry, index) => {
      const gap = entry.at - sent[index].at;
      // Every renewal gets past the SDK, and arrives before the last one runs out.
      assert.ok(gap > SDK_RESENDS_AFTER_MS, `the SDK would drop the renewal at ${entry.at}`);
      assert.ok(gap < NOTICE_LASTS_MS, `not shown from ${sent[index].at + NOTICE_LASTS_MS}`);
    });
    // Shown at least until the last key, also when it came long after the
    // last renewal.
    fake.advance(10_000);
    assert.ok(sent[sent.length - 1].at + NOTICE_LASTS_MS > lastKey);
  });
});

test('after a pause, renewing stops and the next key starts a new notice at once', () => {
  const fake = fakeClock();
  const sent: { at: number; typing: boolean }[] = [];
  const notice = typingNotifier((typing) => sent.push({ at: fake.now(), typing }), fake.clock);
  notice(true);
  // One renewal for the key at 1000, none after it: the backend ends the
  // notice 5 seconds after the last one.
  fake.advance(1000);
  notice(true);
  fake.advance(9000);
  assert.deepEqual(sent, [
    { at: 0, typing: true },
    { at: 3500, typing: true },
  ]);
  assert.equal(fake.pending(), 0);
  notice(true);
  assert.deepEqual(sent[sent.length - 1], { at: 10_000, typing: true });
});

test('a stop is sent once, only for a notice this page started, and ends the renewals', () => {
  const fake = fakeClock();
  const sent: boolean[] = [];
  const notice = typingNotifier((typing) => sent.push(typing), fake.clock);
  notice(false);
  assert.deepEqual(sent, []);
  notice(true);
  fake.advance(100);
  notice(true);
  notice(false);
  notice(false);
  assert.deepEqual(sent, [true, false]);
  assert.equal(fake.pending(), 0);
  fake.advance(10_000);
  assert.deepEqual(sent, [true, false]);
  // Typing again right after a stop is announced at once.
  notice(true);
  assert.deepEqual(sent, [true, false, true]);
});

test('leaving the room stops the renewals without a stop', () => {
  const fake = fakeClock();
  const sent: boolean[] = [];
  const notice = typingNotifier((typing) => sent.push(typing), fake.clock);
  notice(true);
  fake.advance(1000);
  notice(true);
  notice.dispose();
  fake.advance(10_000);
  assert.deepEqual(sent, [true]);
});
