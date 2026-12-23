// What the suites of the timeline share: where its rows stand to the pixel,
// which of them are the same elements as before, and a place to read at.

import assert from 'node:assert/strict';
import { eventually } from './mainView.mjs';

export const TRAIL = '!trail:example.org';
export const HARBOR = '!harbor:example.org';
export const ADA = '@ada:example.org';
export const BRAM = '@bram:example.org';
export const ME = '@robin:example.org';

/** On an iPhone or iPad the timeline is laid out from its bottom (`timelinePlace.ts`). */
export const IPAD = {
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
};
/** Both ways the timeline is laid out, but for WebKit on Linux, which loses its place in one. */
export const LAYOUTS = [
  ['', undefined],
  ...(process.env.MAIN_VIEW_TEST_BROWSER === 'webkit' ? [] : [[', on an iPad', IPAD]]),
];

/** The body of a text message. */
export const words = (body) => ({
  t: 'message',
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body },
});

/** Words that take many lines. */
export const long = (times) => 'many words in one message '.repeat(times).trim();

export const thumbsUp = {
  reactions: [{ key: '👍', senders: [{ userId: BRAM, ts: 1, pending: false }] }],
};

/** The rows the window shows, from top to bottom, with where each starts and ends in the timeline. */
export const rows = (view) =>
  view.timeline.evaluate((timeline) => {
    const frame = timeline.getBoundingClientRect();
    return Array.from(timeline.querySelectorAll('[data-item-id]'))
      .map((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return {
          id: row.dataset.messageId ?? row.dataset.itemId,
          top: Math.round(top - frame.top),
          bottom: Math.round(bottom - frame.top),
        };
      })
      .filter(({ top, bottom }) => bottom > 0 && top < frame.height);
  });

/** The rows once they have stopped moving. */
export const restingRows = async (view) => {
  let last = await rows(view);
  let still = 0;
  while (still < 4) {
    await view.page.waitForTimeout(40);
    const next = await rows(view);
    still = JSON.stringify(next) === JSON.stringify(last) ? still + 1 : 0;
    last = next;
  }
  return last;
};

/** How far each row of `before` that is still shown has moved, those that have not left out. */
export const moves = (before, after) => {
  const now = new Map(after.map(({ id, top }) => [id, top]));
  return Object.fromEntries(
    before.flatMap(({ id, top }) =>
      now.has(id) && Math.abs(now.get(id) - top) > 1 ? [[id, now.get(id) - top]] : []
    )
  );
};

/**
 * Opens the long room and scrolls up until its top cuts `cut` pixels off a
 * row, away from the newest messages and from the older ones still to load.
 * The rows in sight, the cut one first.
 */
export const readTrail = async (view, cut) => {
  await view.openRoom('Trail Notes');
  await view.sees(view.message('Trail note 260'));
  await view.wheel(-1200);
  let shown = await restingRows(view);
  await eventually(async () => {
    const off = shown[0].top + cut;
    if (Math.abs(off) <= 1) return true;
    await view.wheel(off);
    shown = await restingRows(view);
    return false;
  }, true);
  return shown;
};

/** Turns the wheel, a screen or two at a time, until a note of the long room is in sight. */
export const goToNote = (view, number) =>
  eventually(async () => {
    const shown = (await restingRows(view)).map(({ id }) => Number(id.slice(6)));
    if (shown.includes(number)) return true;
    const away = number - (shown.find((one) => !Number.isNaN(one)) ?? 260);
    await view.wheel(Math.sign(away) * Math.min(1500, Math.max(200, Math.abs(away) * 50)));
    return false;
  }, true);

/** Marks what is drawn now, for `drawnAnew`. */
export const markDrawn = (view, selector) =>
  view.timeline.evaluate((timeline, wanted) => {
    const nameOf = (element) => {
      const row = element.closest('[data-item-id]');
      return `${element.tagName} of ${row?.dataset.messageId ?? row?.dataset.itemId}`;
    };
    const before = new Set();
    timeline.querySelectorAll(wanted).forEach((element) => {
      element.drawnBefore = true;
      before.add(nameOf(element));
    });
    window.drawn = [];
    window.drawnObserver?.disconnect();
    // Told of every change: what goes and comes back within one frame counts too.
    window.drawnObserver = new MutationObserver(() => {
      timeline.querySelectorAll(wanted).forEach((element) => {
        const name = nameOf(element);
        if (!element.drawnBefore && before.has(name)) window.drawn.push(name);
      });
    });
    window.drawnObserver.observe(timeline, { childList: true, subtree: true });
  }, selector);

/** Of what `markDrawn` marked, what was made again since. */
export const drawnAnew = (view) => view.page.evaluate(() => Array.from(new Set(window.drawn)));

/** Makes sure that nothing in sight moved, but for the rows named. */
export const stayed = async (view, before, what, ...except) => {
  const moved = moves(before, await restingRows(view));
  except.forEach((id) => delete moved[id]);
  assert.deepEqual(moved, {}, what);
};
