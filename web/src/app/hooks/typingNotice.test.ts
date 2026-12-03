import test from 'node:test';
import assert from 'node:assert/strict';
import { typingNotifier } from './typingNotice';

// The backend's typing notice lasts 4 seconds; see typingNotice.ts.
const NOTICE_LASTS_MS = 4000;

const fakeClock = () => {
  // Like Date.now(): far from zero.
  let time = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  return {
    now: () => time,
    later: (run: () => void, ms: number) => {
      timers.push({ at: time + ms, run });
    },
    advance(ms: number) {
      const until = time + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        time = due.at;
        timers = timers.filter((timer) => timer !== due);
        due.run();
      }
      time = until;
    },
  };
};

test('someone typing for twelve seconds is shown as typing the whole time', () => {
  const clock = fakeClock();
  const start = clock.now();
  const sent: { at: number; typing: boolean }[] = [];
  const notice = typingNotifier((typing) => sent.push({ at: clock.now() - start, typing }), clock);
  for (let at = 0; at < 12_000; at += 200) {
    notice(true);
    clock.advance(200);
  }
  assert.ok(
    sent.every((entry) => entry.typing),
    `stopped while typing: ${JSON.stringify(sent)}`
  );
  assert.equal(sent[0]?.at, 0);
  let shownUntil = 0;
  sent.forEach((entry) => {
    assert.ok(entry.at <= shownUntil, `not shown from ${shownUntil} to ${entry.at}`);
    shownUntil = entry.at + NOTICE_LASTS_MS;
  });
  assert.ok(shownUntil >= 12_000, `shown only until ${shownUntil}`);
});

test('a pause ends the notice, and a stop says so at once', () => {
  const clock = fakeClock();
  const sent: boolean[] = [];
  const notice = typingNotifier((typing) => sent.push(typing), clock);
  notice(true);
  clock.advance(6000);
  assert.deepEqual(sent, [true, false]);
  notice(true);
  clock.advance(1000);
  notice(false);
  assert.deepEqual(sent, [true, false, true, false]);
  clock.advance(6000);
  assert.deepEqual(sent, [true, false, true, false]);
});
