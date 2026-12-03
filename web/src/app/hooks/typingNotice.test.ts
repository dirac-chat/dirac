import test from 'node:test';
import assert from 'node:assert/strict';
import { typingNotifier } from './typingNotice';

// The backend sends a start only when its last one is more than this old.
const SDK_RESENDS_AFTER_MS = 3000;
// Each start keeps the user shown as typing this long.
const NOTICE_LASTS_MS = 4000;

const fakeClock = () => {
  // Like Date.now(): far from zero.
  let time = 1_000_000;
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
};

[50, 200, 499].forEach((keystrokeMs) => {
  test(`typing for twelve seconds, a key every ${keystrokeMs} ms, is shown the whole time`, () => {
    const clock = fakeClock();
    const start = clock.now();
    const sent: { at: number; typing: boolean }[] = [];
    const notice = typingNotifier(
      (typing) => sent.push({ at: clock.now() - start, typing }),
      clock.now
    );
    while (clock.now() - start < 12_000) {
      notice(true);
      clock.advance(keystrokeMs);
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
    assert.ok(sent[sent.length - 1].at + NOTICE_LASTS_MS >= 12_000);
  });
});

test('a stop is sent once, and only for a notice this page started', () => {
  const clock = fakeClock();
  const sent: boolean[] = [];
  const notice = typingNotifier((typing) => sent.push(typing), clock.now);
  notice(false);
  assert.deepEqual(sent, []);
  notice(true);
  clock.advance(100);
  notice(false);
  notice(false);
  assert.deepEqual(sent, [true, false]);
  // Typing again right after a stop is announced at once.
  clock.advance(100);
  notice(true);
  assert.deepEqual(sent, [true, false, true]);
});

test('after a pause longer than the backend waits, the next key starts a new notice', () => {
  const clock = fakeClock();
  const sent: boolean[] = [];
  const notice = typingNotifier((typing) => sent.push(typing), clock.now);
  notice(true);
  // The backend ends the notice 5 seconds after it; the page sets no timer.
  clock.advance(6000);
  assert.deepEqual(sent, [true]);
  notice(true);
  assert.deepEqual(sent, [true, true]);
});
