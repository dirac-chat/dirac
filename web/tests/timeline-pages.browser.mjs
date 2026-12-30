// How many pages of older messages a room asks its homeserver for: as it
// opens, when a page brings nothing to show or nothing at all, and as the user
// scrolls up. In the whole app, on the mock backend.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite, NOW } from './support/mainView.mjs';

const TRAIL = '!trail:example.org';
const MINUTE = 60_000;
const IPAD = {
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
};
/** @type {[string, object | undefined][]} */
const SCREENS = [['', undefined]];
// WebKit for Linux loses the place in the layout an iPad has.
if (process.env.MAIN_VIEW_TEST_BROWSER !== 'webkit') SCREENS.push([', on an iPad', IPAD]);

/**
 * The world's long room with `count` events, the newest 60 loaded, or as many
 * as `loaded`. Those from the first to the last of `hidden` are none that it
 * shows.
 */
const history = (count, { loaded = 60, hidden: [from, to] = [0, 0] } = {}) => [
  'history',
  TRAIL,
  Array.from({ length: count }, (_, index) => ({
    id: `$note-${index + 1}`,
    sender: '@ada:example.org',
    ts: NOW - (count + 1 - index) * MINUTE,
    ...(index + 1 >= from && index + 1 <= to
      ? {
          body: { t: 'state', eventType: 'org.example.odd', stateKey: '', content: {} },
        }
      : { text: `Trail note ${index + 1}` }),
  })),
  loaded,
];

/** The same beside a search of the room, whose messages this device has an index of. */
const BESIDE_SEARCH = {
  at: `/home/${TRAIL}?search=1&mode=encrypted&term=note`,
  world: [
    ['change', TRAIL, { encrypted: true }],
    ['indexRooms', [TRAIL]],
    ['setFindings', []],
    history(1500),
  ],
};

/** Notes when each page is asked for, from now on. */
const watchPages = (view) =>
  view.page.evaluate(() => {
    /** @type {number[]} */
    const times = [];
    /** @type {any} */ (window).pagesAt = times;
    const look = () => {
      const { length } = window.world.asked('timeline.paginate');
      while (times.length < length) times.push(performance.now());
      requestAnimationFrame(look);
    };
    look();
  });
const pagesAt = (view) => view.page.evaluate(() => /** @type {any} */ (window).pagesAt);
const pages = async (view) => (await view.asked('timeline.paginate')).length;
/** How many were asked for once no more are for a while. */
const inTheEnd = async (view) => {
  let last = await pages(view);
  for (let still = 0; still < 8; still += 1) {
    await view.page.waitForTimeout(250);
    const now = await pages(view);
    if (now !== last) still = 0;
    last = now;
  }
  return last;
};
const opens = async (view, note) => {
  await view.link('Trail Notes').waitFor();
  await watchPages(view);
  await view.openRoom('Trail Notes');
  await view.sees(view.message(`Trail note ${note}`));
};

await mainViewSuite((check) => {
  SCREENS.forEach(([on, screen]) => {
    check(
      `a room that opens asks for one page${on}`,
      { screen, world: [history(600)] },
      async (view) => {
        await opens(view, 600);
        assert.equal(await inTheEnd(view), 1);
      }
    );

    [50, 300].forEach((late) =>
      check(
        `nor for a second one while the first is on its way from the backend, ${late} ms${on}`,
        { screen, world: [history(600), ['delayRows', TRAIL, late]] },
        async (view) => {
          await opens(view, 600);
          assert.equal(await inTheEnd(view), 1);
        }
      )
    );

    check(
      `pages with nothing to show lead on at once${on}`,
      // Four pages of them stand between the newest messages and the others.
      {
        screen,
        world: [history(600, { loaded: 10, hidden: [271, 590] })],
      },
      async (view) => {
        await opens(view, 600);
        await view.message('Trail note 270').waitFor({ state: 'attached' });
        await inTheEnd(view);
        const times = await pagesAt(view);
        assert.ok(times.length >= 5 && times.length <= 6, `${times.length} pages`);
        assert.ok(times[4] - times[0] < 900, `${times.map((at) => Math.round(at - times[0]))} ms`);
      }
    );

    check(
      `pages that bring nothing lead on, after the first without much waiting${on}`,
      { screen, world: [history(330, { loaded: 10 }), ['delayRows', TRAIL, null]] },
      async (view) => {
        await opens(view, 330);
        // The fourth one reaches the start.
        await eventually(async () => (await pagesAt(view)).length, 4);
        const times = await pagesAt(view);
        assert.ok(
          times[3] - times[0] < 2_200,
          `${times.map((at) => Math.round(at - times[0]))} ms`
        );
        assert.equal(await inTheEnd(view), 4);
      }
    );
  });

  [0, 200].forEach((late) =>
    check(
      `a long room beside a search asks for one page, its messages ${late} ms after the answer`,
      {
        ...BESIDE_SEARCH,
        world: [...BESIDE_SEARCH.world, ...(late ? [['delayRows', TRAIL, late]] : [])],
      },
      async (view) => {
        await view.message('Trail note 1500').waitFor();
        await view
          .button('Keep off')
          .click({ timeout: 1500 })
          .catch(() => undefined);
        assert.equal(await inTheEnd(view), 1);
      }
    )
  );

  [0, 200].forEach((late) =>
    check(
      `a thread is searched only up to the page with the message, which comes ${late} ms after the answer`,
      {
        at: `/home/${TRAIL}/$note-301?thread=$note-1`,
        world: [
          [
            'history',
            TRAIL,
            Array.from({ length: 1000 }, (_, index) => ({
              id: `$note-${index + 1}`,
              sender: '@ada:example.org',
              text: `Trail note ${index + 1}`,
              ts: NOW - (1001 - index) * MINUTE,
              ...(index > 0 && { threadRoot: '$note-1' }),
            })),
          ],
          ['loadThreadsBy', 100],
          ...(late ? [['delayRows', TRAIL, late]] : []),
        ],
      },
      async (view) => {
        const began = Date.now();
        await view.sees(view.message('Trail note 301'));
        const took = Date.now() - began;
        const asked = await inTheEnd(view);
        console.log(`thread, ${late} ms late: found after ${took} ms, ${asked} pages`);
        // The sixth page has it, and two more go above it for who scrolls on.
        assert.ok(asked <= 9, `${asked} pages`);
      }
    )
  );

  [0, 200].forEach((late) =>
    check(
      `around a linked message each side asks for as much, its messages ${late} ms after the answer`,
      {
        at: `/home/${TRAIL}/$note-750`,
        world: [history(1500), ...(late ? [['delayRows', TRAIL, late]] : [])],
      },
      async (view) => {
        await view.sees(view.message('Trail note 750'));
        await inTheEnd(view);
        const asked = await view.asked('timeline.paginate');
        const sides = ['back', 'forward'].map(
          (side) => asked.filter(({ dir, focus }) => dir === side && focus.t === 'event').length
        );
        console.log(`linked, ${late} ms late: ${sides} pages`);
        assert.ok(Math.max(...sides) <= 3, `${sides} pages`);
        // On to the newer ones, a little at a time.
        for (let turn = 0; turn < 10; turn += 1) {
          await view.wheel(300);
          await view.page.waitForTimeout(50);
        }
        await inTheEnd(view);
        const newer = (await view.asked('timeline.paginate')).filter(
          ({ dir }) => dir === 'forward'
        );
        console.log(`linked, ${late} ms late, scrolled on: ${newer.length} newer pages`);
        assert.ok(newer.length <= 3, `${newer.length} newer pages`);
      }
    )
  );

  check(
    'who scrolls up gets one page ahead of messages that are late, and no third',
    { world: [history(1500)] },
    async (view) => {
      await opens(view, 1500);
      await inTheEnd(view);
      const before = (await pagesAt(view)).length;
      await view.world('delayRows', TRAIL, 200);
      const began = Date.now();
      while (Date.now() - began < 4_000) {
        await view.wheel(-1_500);
        await view.page.waitForTimeout(16);
      }
      // The messages of a page are not here before 200 ms have passed.
      const times = (await pagesAt(view)).slice(before);
      const most = Math.max(
        ...times.map((from) => times.filter((at) => at >= from && at < from + 180).length)
      );
      assert.ok(times.length > 4, `${times.length} pages`);
      assert.ok(most <= 2, `${most} pages before the messages of the first`);
    }
  );

  check(
    'a page that brings nothing holds up nobody who scrolls',
    { world: [history(600)] },
    async (view) => {
      await opens(view, 600);
      await inTheEnd(view);
      await view.world('delayRows', TRAIL, null);
      const before = await pages(view);
      await eventually(async () => {
        await view.wheel(-20_000);
        return (await pagesAt(view)).length > before + 1;
      }, true);
      const times = (await pagesAt(view)).slice(before);
      assert.ok(times[1] - times[0] < 600, `${Math.round(times[1] - times[0])} ms`);
    }
  );
});
