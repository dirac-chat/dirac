// How a room opens: at its newest message at every width and length, at the
// message of a link, or at its beginning, and what it shows until it is there.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { ADA, HARBOR, LAYOUTS, ME, restingRows, rows, TRAIL } from './support/timeline.mjs';

const WIDTHS = [320, 390, 640, 768, 1024, 1440, 1920];
const START = Date.UTC(2026, 0, 5, 8);

/** A room's messages, half of them the user's own, `apart` minutes between two. */
const messages = (count, apart) =>
  Array.from({ length: count }, (_, index) => ({
    id: `$entry-${index + 1}`,
    sender: index % 2 ? ME : ADA,
    text: `Entry ${index + 1}`,
    ts: START + index * apart * 60_000,
  }));

/** Goes to a place in the app as a link does. */
const goTo = (view, place) =>
  view.page.evaluate((hash) => {
    window.location.hash = hash;
  }, place);

/** Notes, frame by frame, where a message stands from when it is first seen. */
const watch = (view, id) =>
  view.page.evaluate((wanted) => {
    const places = [];
    window.stoodAt = places;
    const look = () => {
      const frame = document.querySelector('[data-testid="timeline"]')?.getBoundingClientRect();
      const row = document.querySelector(`[data-message-id="${CSS.escape(wanted)}"]`);
      // Not while the room before still covers it.
      const place = row?.getBoundingClientRect();
      const over = place && document.elementFromPoint(place.left + 100, place.bottom - 5);
      const top = over && row.contains(over) ? Math.round(place.top - frame.top) : null;
      if (top !== null && places.at(-1) !== top) places.push(top);
    };
    // Right before each frame is drawn, after whatever else is told of sizes.
    const probe = document.createElement('div');
    document.body.append(probe);
    let observer;
    const next = () => {
      observer?.disconnect();
      observer = new ResizeObserver(look);
      observer.observe(probe);
      requestAnimationFrame(next);
    };
    next();
  }, id);

const placesSeen = (view) => view.page.evaluate(() => window.stoodAt);

await mainViewSuite((check) => {
  [3, 80, 5000].forEach((count) => {
    check(`a room of ${count} messages opens at its newest at every width`, {}, async (view) => {
      await view.world('history', HARBOR, messages(count, 10));
      for (const width of WIDTHS) {
        await view.page.setViewportSize({ width, height: 800 });
        await goTo(view, `/home/${HARBOR}`);
        const newest = view.message(`Entry ${count}`);
        await view.sees(newest, `at ${width}`);
        const shown = await restingRows(view);
        assert.equal(shown.at(-1).id, `$entry-${count}`);
        const { height, over } = await view.timeline.evaluate((timeline) => ({
          height: timeline.clientHeight,
          over: timeline.scrollWidth - timeline.clientWidth,
        }));
        assert.ok(height - shown.at(-1).bottom < 40, `at the end at ${width}`);
        assert.equal(over, 0, `nothing beside the view at ${width}`);
        assert.equal(await view.button('Jump to Latest').count(), 0);
        await goTo(view, '/home/');
        await newest.waitFor({ state: 'detached' });
      }
    });
  });

  LAYOUTS.forEach(([on, screen]) => {
    check(`a room stands still from its first picture on${on}`, { screen }, async (view) => {
      await watch(view, '$note-260');
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      await restingRows(view);
      assert.equal((await placesSeen(view)).length, 1);

      await watch(view, '$note-60');
      await goTo(view, `/home/${TRAIL}/$note-60`);
      await view.sees(view.message('Trail note 60'));
      const shown = await restingRows(view);
      const places = await placesSeen(view);
      assert.equal(places.length, 1, `around the message of a link: ${places}`);
      // With messages before and after it.
      const at = shown.findIndex(({ id }) => id === '$note-60');
      assert.ok(at > 1 && at < shown.length - 2, `${at} of ${shown.length}`);
    });
  });

  LAYOUTS.forEach(([on, screen]) => {
    check(`a room with a link stands still once it is seen${on}`, { screen }, async (view) => {
      const page = { 'og:title': 'The pier', 'og:description': 'Tides and planks. '.repeat(8) };
      await view.world('preview', 'https://site.example/pier', page);
      await view.world(
        'push',
        TRAIL,
        { id: '$link', sender: ADA, text: 'https://site.example/pier' },
        { id: '$after', sender: ADA, text: 'Read this' }
      );
      await view.openRoom('Harbor Plans');
      await view.sees(view.message('See you at the pier'));
      await restingRows(view);
      await watch(view, '$note-260');
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Read this'));
      await view.sees(view.message('The pier'));
      await restingRows(view);
      const places = await placesSeen(view);
      assert.equal(places.length, 1, `${places}`);
    });
  });

  check('a link whose page is slow does not keep its room back', {}, async (view) => {
    await view.world('preview', 'https://site.example/slow');
    await view.world('push', TRAIL, {
      id: '$link',
      sender: ADA,
      text: 'https://site.example/slow',
    });
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await view.page.evaluate(() => {
      window.stoodAt = [];
      const from = performance.now();
      const look = () => {
        const row = document.querySelector('[data-message-id="$note-260"]');
        const { left, top } = row?.getBoundingClientRect() ?? {};
        const over = row && document.elementFromPoint(left + 100, top + 20);
        if (over && row.contains(over)) window.stoodAt.push(performance.now() - from);
        else requestAnimationFrame(look);
      };
      look();
      document.querySelector('a[href*="trail"]').click();
    });
    await eventually(() => view.page.evaluate(() => window.stoodAt.length), 1);
    const [after] = await placesSeen(view);
    assert.ok(after < 1000, `seen after ${after} ms`);
  });

  check('a link to a message that is not there leads to the newest', {}, async (view) => {
    await goTo(view, `/home/${TRAIL}/$nowhere`);
    await view.page.getByText('The message could not be found.').first().waitFor();
    await view.sees(view.message('Trail note 260'));
  });

  check('a room without a message shows its beginning', {}, async (view) => {
    await view.world('history', HARBOR, []);
    await view.openRoom('Harbor Plans');
    await view.sees(view.timeline.getByText('Created by @Ada Quill'));
    const name = view.message('Harbor Plans');
    await view.sees(name);
    // The first message comes below it, and takes nothing away.
    await view.world('push', HARBOR, { id: '$first', sender: ADA, text: 'A first word' });
    await view.sees(view.message('A first word'));
    await view.sees(name);
  });

  check('a slow room shows that it is coming, not that it is empty', {}, async (view) => {
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.world('holdRoom', HARBOR);
    await view.openRoom('Harbor Plans');
    await view.message('Trail note 260').waitFor({ state: 'detached' });
    await view.page.waitForTimeout(500);
    assert.equal(await view.page.getByText('Created by').count(), 0);
    await view.world('releaseRoom', HARBOR);
    await view.sees(view.message('See you at the pier'));
  });

  check('what is shown stays while the connection comes and goes', {}, async (view) => {
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    const before = await restingRows(view);
    await view.timeline.evaluate((timeline) => {
      window.fewestRows = Infinity;
      new MutationObserver(() => {
        const now = timeline.querySelectorAll('[data-item-id]').length;
        window.fewestRows = Math.min(window.fewestRows, now);
      }).observe(timeline, { childList: true, subtree: true });
    });
    for (let time = 0; time < 3; time += 1) {
      await view.world('interrupt', TRAIL);
      await view.page.waitForTimeout(100);
      assert.deepEqual(await rows(view), before, 'interrupted');
      await view.world('resume', TRAIL);
      await view.page.waitForTimeout(100);
      assert.deepEqual(await rows(view), before, 'back');
    }
    const fewest = await view.page.evaluate(() => window.fewestRows);
    assert.ok(fewest >= before.length, `never fewer rows: ${fewest}`);
  });
});
