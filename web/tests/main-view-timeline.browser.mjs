// The timeline of the whole app, on the mock backend: what a room shows when
// it is opened, how it follows new messages, pages through its history, marks
// what is unread and jumps to a message.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const GARDEN = '!garden:example.org';
const TRAIL = '!trail:example.org';
const ADA = '@ada:example.org';
// On an iPhone or iPad the timeline is laid out from its bottom
// (`timelinePlace.ts`). Its flicks are only in the app (`ios-scroll.app.mjs`);
// all else has to be the same here too.
const IPAD = {
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
};
const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15';
const IPAD_WITH_TRACKPAD = { userAgent: MAC_SAFARI };
/** Before a room is opened: WebKit on a Mac is also known by its system. */
const onMac = (view) =>
  view.page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' });
  });
// Not in WebKit for Linux, which itself loses the place in such a layout as
// rows are added above, and is never given it.
/** @type {[string, object | undefined][]} */
const SCREENS = [['', undefined]];
/** @type {[string, object | undefined][]} */
const TRACKPADS = [['', undefined]];
if (process.env.MAIN_VIEW_TEST_BROWSER !== 'webkit' || process.platform !== 'linux') {
  SCREENS.push([', on an iPad', IPAD]);
  TRACKPADS.push([', on an iPad with a trackpad', IPAD_WITH_TRACKPAD]);
}
/** Goes further down, also at the moment the live timeline takes over, when no view is there to point at. */
const scrollDown = (view) =>
  view.page.evaluate(() => document.querySelector('[data-testid="timeline"]')?.scrollBy(0, 600));

/**
 * Turns the wheel again and again until `read` gives what is expected. A
 * machine under load takes seconds for a turn: many of them have longer.
 */
const turnUntil = (read, /** @type {unknown} */ expected = true) =>
  eventually(read, expected, 'after turns of the wheel', 60_000);

/** Turns the wheel towards a note of the long room until it is in sight. */
const goToNote = (view, number) =>
  turnUntil(async () => {
    const shown = (await view.settled('Trail note')).map(({ text }) => Number(text.slice(11)));
    if (shown.includes(number)) return true;
    const away = number - shown[0];
    await view.wheel(Math.sign(away) * Math.min(3_000, Math.max(200, Math.abs(away) * 50)));
    return false;
  });
/**
 * Scrolls up past the notes the long room has at first, until what stands for
 * the older ones reaches into the view: they join only then.
 */
const goToOlder = (view) =>
  turnUntil(async () => {
    await view.wheel(-600);
    if ((await view.message('Trail note 201').count()) === 0) return false;
    return view.olderPlace.evaluate((older) => {
      const { top } = older.closest('[data-testid="timeline"]').getBoundingClientRect();
      return older.getBoundingClientRect().bottom > top + 20;
    });
  });
/** Notes every place the words of a message are seen at, from its first frame on. */
const watchPlaces = (view, eventId) =>
  view.page.evaluate((id) => {
    /** @type {number[]} */
    const places = [];
    /** @type {any} */ (window).places = places;
    const look = () => {
      const row = document.querySelector(`[data-testid="timeline"] [data-message-id="${id}"]`);
      const walker = row && document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      while (walker?.nextNode()) {
        if (/ note \d+$/.test(walker.currentNode.nodeValue)) {
          const words = document.createRange();
          words.selectNode(walker.currentNode);
          const box = words.getBoundingClientRect();
          const frame = row.closest('[data-testid="timeline"]').getBoundingClientRect();
          const off = Math.round((box.top + box.bottom) / 2 - (frame.top + frame.bottom) / 2);
          if (places.at(-1) !== off) places.push(off);
        }
      }
      requestAnimationFrame(look);
    };
    look();
  }, eventId);
const stoodInTheMiddle = async (view) => {
  const places = await view.page.evaluate(() => /** @type {any} */ (window).places);
  assert.equal(places.length, 1, `it stood ${places} px from the middle`);
  // They have the sender's name above them.
  assert.ok(Math.abs(places[0]) <= 20, `${places[0]} px from the middle`);
};
const live = (roomId) => ({ roomId, focus: { t: 'live' }, showHidden: false });

await mainViewSuite((check) => {
  check('a room shows its messages under their days, and is read', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'), 'the newest message');
    assert.equal(await view.title.innerText(), 'Harbor Plans');
    const lines = await view.lines();
    const from = lines.indexOf('Ada Quill');
    assert.deepEqual(lines.slice(from), [
      'Ada Quill',
      '11 May 2031 10:00 AM',
      'The dock survey is back',
      'Yesterday',
      'Bram Tenfold',
      'Yesterday 09:00 AM',
      'Two berths need planks',
      'The third one is fine',
      'Robin Vale',
      'Yesterday 01:00 PM',
      'I can order the planks',
      'Today',
      'Cleo Marsh',
      '09:00 AM',
      'Robin Vale',
      'I can order the planks',
      'That would help a lot',
      'Ada Quill',
      '10:00 AM',
      'High tide is at noon',
      '👍',
      '2',
      'Robin Vale',
      '11:00 AM',
      'See you at the pier',
    ]);
    // What the start of the room says about it.
    assert.deepEqual(
      ['Harbor Plans', 'Repairs before the summer season', 'Created by @Ada Quill'].filter(
        (line) => !lines.includes(line)
      ),
      []
    );
    await eventually(async () => (await view.asked('timeline.markRead')).length, 1);
    const [{ seenAgo, ...read }] = await view.asked('timeline.markRead');
    assert.deepEqual(read, { ...live(HARBOR), private: false, upTo: '$pier' });
    assert.ok(seenAgo >= 0);
    assert.equal(await page.getByText('New Messages', { exact: true }).count(), 0);
  });

  check('new messages are followed at the bottom and wait when it is left', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.world('push', TRAIL, { id: '$fresh', sender: '@ada:example.org', text: 'Fresh' });
    await view.sees(view.message('Fresh'), 'a message that arrives');

    await view.wheel(-900);
    await view.seesNot(view.message('Fresh'));
    const latest = view.button('Jump to Latest');
    await latest.waitFor();
    const before = await view.settled('Trail note');
    await view.world('push', TRAIL, { id: '$later', sender: '@bram:example.org', text: 'Later' });
    await view.message('Later').waitFor({ state: 'attached' });
    assert.deepEqual(await view.settled('Trail note'), before, 'what is read does not move');
    assert.equal(await view.inSight(view.message('Later')), false);
    // The message below is not read by being there.
    await page.waitForTimeout(1000);
    const reads = await view.asked('timeline.markRead');
    assert.ok(!reads.some(({ upTo }) => upTo === '$later'));

    await latest.click();
    await view.sees(view.message('Later'));
    await latest.waitFor({ state: 'detached' });
    await eventually(async () => (await view.asked('timeline.markRead')).at(-1)?.upTo, '$later');
  });

  check('unread messages come under a line that stays until Escape', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Garden Club 2 unread messages');
    await view.sees(view.message('Rain is due tonight'));
    const shown = ['The seeds arrived', 'New Messages', 'Beans go in first', 'Rain is due tonight'];
    assert.deepEqual(await view.order(...shown), shown);
    await eventually(async () => (await view.asked('timeline.markRead')).at(-1)?.upTo, '$rain');
    await page.waitForTimeout(200);
    assert.deepEqual(await view.order(...shown), shown, 'reading leaves the line');

    await page.keyboard.press('Escape');
    await page.getByText('New Messages', { exact: true }).waitFor({ state: 'detached' });
    await view.askedFor('room.markRead', {
      roomId: GARDEN,
      private: false,
      mainOnly: false,
      keepMarkedUnread: false,
    });
  });

  /** Trail Notes with this many unread messages, 60 of them loaded at first. */
  const unreadTrail = async (view, messages) => {
    await view.world('unread', TRAIL, { messages });
    await view.world('change', TRAIL, {}, { fullyReadEventId: `$note-${260 - messages}` });
  };

  check('a room with a screen of unread messages opens at its line', {}, async (view) => {
    await unreadTrail(view, 30);
    await view.openRoom('Trail Notes 30 unread messages');
    await view.sees(view.message('New Messages'));
    await view.sees(view.message('Trail note 231'), 'the first unread message');
    await view.button('Jump to Latest').waitFor();
    await view.page.waitForTimeout(1200);
    assert.deepEqual(await view.asked('timeline.markRead'), [], 'not read before its end is seen');
    await view.link('Trail Notes 30 unread messages').waitFor();

    await view.button('Jump to Latest').click();
    await view.sees(view.message('Trail note 260'));
    await view.link('Trail Notes').waitFor();
    assert.equal((await view.asked('timeline.markRead')).at(-1).upTo, '$note-260');
  });

  check('unread messages from far back are offered, not read unseen', {}, async (view) => {
    await unreadTrail(view, 110);
    await view.inUse(false);
    await view.openRoom('Trail Notes 110 unread messages');
    await view.sees(view.message('Trail note 260'));
    await view.button('Mark as Read').waitFor();
    assert.deepEqual(await view.asked('timeline.markRead'), [], 'not read in a window not in use');
    await view.button('Jump to Unread').click();
    await view.sees(view.message('Trail note 151'), 'the first unread message');
    assert.deepEqual(await view.order('Trail note 150', 'New Messages', 'Trail note 151'), [
      'Trail note 150',
      'New Messages',
      'Trail note 151',
    ]);
    await view.button('Jump to Unread').waitFor({ state: 'detached' });
    await view.link('Trail Notes 110 unread messages').waitFor();
  });

  check('a room is marked as read from where it stands', {}, async (view) => {
    await unreadTrail(view, 110);
    await view.inUse(false);
    await view.openRoom('Trail Notes 110 unread messages');
    await view.world('refuse', 'timeline.markRead');
    await view.button('Mark as Read').click();
    await view.askedFor('timeline.markRead', { ...live(TRAIL), private: false });
    // Refused: the room stays unread, says so and can be asked again.
    await view.page
      .getByText(/Could not mark/)
      .first()
      .waitFor();
    await view.link('Trail Notes 110 unread messages').waitFor();
    await view.world('allow', 'timeline.markRead');
    await view.button('Mark as Read').click();
    await view.link('Trail Notes').waitFor();
    await view.button('Jump to Unread').waitFor({ state: 'detached' });
  });

  SCREENS.forEach(([on, screen]) => {
    check(
      `older messages load as the timeline is scrolled up, in place${on}`,
      { screen },
      async (view) => {
        await view.world('hold', 'timeline.paginate');
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        await goToOlder(view);
        assert.deepEqual(await view.asked('timeline.paginate'), [
          { ...live(TRAIL), dir: 'back', count: 80 },
        ]);
        const before = await view.settled('Trail note');
        await view.world('release', 'timeline.paginate');
        await view.message('Trail note 200').waitFor({ state: 'attached' });
        const after = await view.settled('Trail note');
        before.forEach((line) => {
          assert.ok(
            after.some(({ text, top }) => text === line.text && Math.abs(top - line.top) <= 1),
            `${line.text} stays where it was`
          );
        });
        // Up to the first message, above which the room says what it is.
        await turnUntil(async () => {
          await view.wheel(-20_000);
          return view.inSight(view.message('Trail note 1'));
        });
        assert.ok((await view.lines()).includes('Created by @Ada Quill'));
      }
    );

    check(
      `the view stays when the start is known before the older messages are here${on}`,
      { screen },
      async (view) => {
        await view.world('hold', 'timeline.paginate');
        await view.world('delayRows', TRAIL, 300);
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        await goToOlder(view);
        const before = await view.settled('Trail note');
        await view.world('release', 'timeline.paginate');
        // The answer to the third says that there are no more.
        await eventually(async () => (await view.asked('timeline.paginate')).length, 3);
        await view.message('Trail note 200').waitFor({ state: 'attached' });
        const after = await view.settled('Trail note');
        before.forEach((line) => {
          assert.ok(
            after.some(({ text, top }) => text === line.text && Math.abs(top - line.top) <= 1),
            `${line.text} stays where it was`
          );
        });
      }
    );

    check(`what stands for older messages goes if none come${on}`, { screen }, async (view) => {
      const older = view.timeline.locator('[data-older-placeholders]');
      await view.world('delayRows', TRAIL, null);
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      // What Playwright turns as the room takes in its rows is lost in Firefox.
      await turnUntil(async () => {
        await view.wheel(-20_000);
        return (await older.count()) === 0 || view.inSight(older);
      });
      await older.waitFor({ state: 'detached' });
      assert.equal((await view.asked('timeline.paginate')).length, 3, 'nothing is asked again');
    });

    check(
      `around a linked message the end is not passed before its messages are here${on}`,
      { screen },
      async (view) => {
        await view.link('Trail Notes').waitFor();
        await view.world('hold', 'timeline.paginate');
        await view.page.evaluate((room) => {
          window.location.hash = `/home/${room}/$note-200`;
        }, TRAIL);
        await view.sees(view.message('Trail note 200'), 'the linked message');
        // The last one that came with it. The next page is the last.
        await turnUntil(async () => {
          await view.wheel(3_000);
          return view.inSight(view.message('Trail note 212'));
        });
        const before = await view.settled('Trail note');
        await view.world('delayRows', TRAIL, 300);
        await view.world('release', 'timeline.paginate');
        await view.message('Trail note 213').waitFor({ state: 'attached' });
        const after = await view.settled('Trail note');
        assert.ok(
          after.some(({ text }) => text === before.at(-1).text),
          `${before.at(-1).text} is still in view: ${after[0].text} to ${after.at(-1).text}`
        );
        assert.ok(decodeURIComponent(view.page.url()).includes('$note-200'), 'the address stays');
      }
    );

    check(
      `a link to an old message opens around it, and leads on to the newest${on}`,
      { at: `/home/${TRAIL}/$note-40`, screen },
      async (view) => {
        await view.sees(view.message('Trail note 40'), 'the linked message');
        const { page } = view;
        assert.equal(await view.message('Trail note 260').count(), 0);
        await goToNote(view, 70);
        const pages = (await view.asked('timeline.paginate')).filter(
          ({ focus }) => focus.t !== 'live'
        );
        assert.ok(pages.some(({ dir }) => dir === 'forward'));
        assert.ok(
          pages.every(({ roomId, focus }) => roomId === TRAIL && focus.eventId === '$note-40')
        );
        await view.button('Jump to Latest').click();
        await view.sees(view.message('Trail note 260'));
        assert.ok(!decodeURIComponent(page.url()).includes('$note-40'), 'the address follows');
      }
    );

    // This device may have the message alone, or with few of those around it:
    // it shows at once, and the homeserver's answer brings the others later.
    // Also near the room's start, where there are not enough above it.
    for (const { has, known, number } of [
      { has: 'alone', known: 0, number: 100 },
      { has: 'with its neighbors', known: 2, number: 100 },
      { has: 'alone, near the start of the room', known: 0, number: 2 },
    ])
      check(
        `a linked message that is here ${has} shows in the middle, and stays there${on}`,
        { screen },
        async (view) => {
          await view.row('Trail Notes').waitFor();
          await view.world('hold', 'timeline.paginate');
          await view.world('knowsAround', known);
          await watchPlaces(view, `$note-${number}`);
          await view.page.evaluate((hash) => {
            window.location.hash = hash;
          }, `/home/${TRAIL}/$note-${number}`);
          await view.sees(view.message(`Trail note ${number}`), 'the linked message');
          await view.settled('Trail note');
          await view.world('bringAround', TRAIL);
          await view.message(`Trail note ${number + 12}`).waitFor({ state: 'attached' });
          await view.settled('Trail note');
          await view.world('release', 'timeline.paginate');
          await view.settled('Trail note');
          await view.page.waitForTimeout(1_200);
          await stoodInTheMiddle(view);
          // The room kept for them is gone with the next turn of the wheel.
          await goToNote(view, number + 6);
          const blank = await view.timeline.evaluate((scroll) =>
            [...scroll.querySelectorAll('[data-room-above], [data-room-below]')].reduce(
              (sum, element) => sum + element.getBoundingClientRect().height,
              0
            )
          );
          assert.equal(blank, 0);
        }
      );

    // The live timeline takes over from the one around the message there. It has
    // the newest message alone at first.
    const late = (count) =>
      Array.from({ length: count }, (_, index) => ({
        id: `$late-${index + 1}`,
        sender: '@ada:example.org',
        text: `Late note ${index + 1}`,
      }));
    const openLinked = async (view, notes, number) => {
      await view.row('Trail Notes').waitFor();
      await view.world('history', TRAIL, notes, 1);
      await view.world('hold', 'timeline.paginate');
      await view.world('knowsAround', 0);
      await watchPlaces(view, `$late-${number}`);
      await view.page.evaluate((hash) => {
        window.location.hash = hash;
      }, `/home/${TRAIL}/$late-${number}`);
      await view.sees(view.message(`Late note ${number}`), 'the linked message');
      await view.world('bringAround', TRAIL);
      await view.world('release', 'timeline.paginate');
    };
    const openNearNewest = async (view, notes, number) => {
      await openLinked(view, notes, number);
      await view.sees(view.message(`Late note ${notes.length}`), 'the newest message');
    };
    /** The live timeline is not kept any more once nothing has used it for 3 s. */
    const openAwayFromNewest = async (view) => {
      await openLinked(view, late(60), 40);
      await view.sees(view.message('Late note 45'), 'a message below the linked one');
      await view.page.waitForTimeout(3_500);
    };
    const isLive = (view) => view.timeline.evaluate((el) => el.hasAttribute('data-timeline-live'));
    const fresh = { id: '$fresh', sender: '@bram:example.org', text: 'Fresh' };

    const isRead = (view, eventId) =>
      eventually(
        async () => (await view.asked('timeline.markRead')).some(({ upTo }) => upTo === eventId),
        true,
        `${eventId} is read`
      );
    for (const { where, count, number } of [
      { where: 'near the newest', count: 60, number: 57 },
      { where: 'in a room of five messages', count: 5, number: 3 },
    ])
      check(
        `a linked message ${where} stays where it is as the live timeline takes over${on}`,
        { screen },
        async (view) => {
          await openNearNewest(view, late(count), number);
          await eventually(() => isLive(view), true, 'the live timeline takes over');
          await isRead(view, `$late-${count}`);
          await view.world('push', TRAIL, fresh);
          await view.sees(view.message('Fresh'), 'a message that arrives');
          await isRead(view, '$fresh');
          await view.world('remove', TRAIL, '$fresh');
          await view.message('Fresh').waitFor({ state: 'detached' });
          await view.page.waitForTimeout(1_000);
          await stoodInTheMiddle(view);
          // The user's own way to the end, which is followed again.
          await view.button('Jump to Latest').click();
          await view.button('Jump to Latest').waitFor({ state: 'detached' });
          await view.world(
            'push',
            TRAIL,
            ...late(30).map((note) => ({ ...note, id: `${note.id}b` }))
          );
          await view.sees(view.message('Late note 30').last(), 'the newest message');
        }
      );

    check(
      `the message being read stays as the window changes its size${on}`,
      { screen },
      async (view) => {
        // Every third one is long: in a narrower window it takes more lines.
        await view.world(
          'history',
          TRAIL,
          Array.from({ length: 260 }, (_, index) => ({
            id: `$note-${index + 1}`,
            sender: ADA,
            text: `Trail note ${index + 1}${index % 3 ? '' : ' and some more words'.repeat(14)}`,
          })),
          200
        );
        await view.openRoom('Trail Notes');
        await view.message('Trail note 260').waitFor();
        /** Where each row stands, from the one that reaches into the top of the view on. */
        const places = () =>
          view.timeline.evaluate((timeline) => {
            const { top, bottom } = timeline.getBoundingClientRect();
            return Array.from(timeline.querySelectorAll('[data-item-id]'))
              .map((row) => ({
                id: row.getAttribute('data-item-id'),
                box: row.getBoundingClientRect(),
              }))
              .filter(({ box }) => box.bottom > top && box.top < bottom)
              .map(({ id, box }) => ({ id, top: Math.round(box.top - top) }));
          });
        const atRest = async () => {
          let last = await places();
          for (let still = 0; still < 5; ) {
            // Drawn anew: without it WebKit in a test can leave the page waiting for its next frame.
            await view.page.evaluate(
              () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
            );
            const next = await places();
            still = JSON.stringify(next) === JSON.stringify(last) ? still + 1 : 0;
            last = next;
          }
          return last;
        };
        for (const turns of [3, 10]) {
          for (let turn = 0; turn < turns; turn += 1) {
            await view.wheel(-500);
            await view.page.waitForTimeout(60);
          }
          for (const [what, width, height] of [
            ['lower', 1280, 480],
            ['higher', 1280, 800],
            ['narrower', 900, 800],
            ['wider', 1280, 800],
            ['turned', 800, 1180],
            ['turned back', 1280, 800],
          ]) {
            const before = await atRest();
            await view.page.setViewportSize({ width, height });
            await view.page.waitForTimeout(100);
            const after = await atRest();
            // The one cut off at the top is held. It can go out of view on the way, as it takes
            // fewer lines for a moment: the next is then, nearer by those lines at most.
            const nearby = [1, 110];
            const stays = before
              .slice(0, 2)
              .some(({ id, top }, index) =>
                after.some((row) => row.id === id && Math.abs(row.top - top) <= nearby[index])
              );
            const seen = [before, after].map((rows) => JSON.stringify(rows.slice(0, 3)));
            assert.ok(stays, `${what}: ${seen.join(' became ')}`);
          }
        }
      }
    );

    if (on.includes('iPad'))
      check(
        `a view that comes to rest as its height changes keeps its place${on}`,
        { screen },
        async (view) => {
          await view.openRoom('Trail Notes');
          await view.sees(view.message('Trail note 260'));
          await view.wheel(-1500);
          await view.settled('Trail note');
          const { then, now } = await view.timeline.evaluate(async (timeline) => {
            const frame = () =>
              new Promise((done) => {
                requestAnimationFrame(done);
              });
            const first = (id) => {
              const { top } = timeline.getBoundingClientRect();
              const row = Array.from(timeline.querySelectorAll('[data-item-id]')).find((one) =>
                id
                  ? one.getAttribute('data-item-id') === id
                  : one.getBoundingClientRect().bottom > top + 1
              );
              return {
                id: row?.getAttribute('data-item-id') ?? undefined,
                top: Math.round((row?.getBoundingClientRect().top ?? NaN) - top),
              };
            };
            const own = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
            if (!(timeline instanceof HTMLElement) || !own?.get || !own.set)
              throw new Error('no timeline');
            const height = timeline.clientHeight;
            // It gets lower while it is still in motion.
            const lower = new Promise((done) => {
              timeline.addEventListener(
                'scroll',
                () => {
                  timeline.style.maxHeight = `${height - 200}px`;
                  done(undefined);
                },
                { once: true }
              );
            });
            timeline.scrollTop -= 200;
            await lower;
            const rests = new Promise((done) => {
              Object.defineProperty(timeline, 'scrollTop', {
                configurable: true,
                get: () => own.get?.call(timeline),
                // The app sets the position as the view comes to rest. Before the browser tells
                // of that, the view gets higher.
                set: (to) => {
                  own.set?.call(timeline, to);
                  Reflect.deleteProperty(timeline, 'scrollTop');
                  const { port1, port2 } = new MessageChannel();
                  port1.onmessage = () => {
                    const place = first();
                    timeline.style.maxHeight = '';
                    done(place);
                  };
                  port2.postMessage(0);
                },
              });
            });
            const place = await Promise.race([
              rests,
              new Promise((_, fail) => {
                setTimeout(() => fail(new Error('it was not moved at rest')), 5_000);
              }),
            ]);
            for (let n = 0; n < 30; n += 1) await frame();
            return { then: place, now: first(place.id) };
          });
          assert.ok(
            Math.abs(now.top - then.top) <= 1,
            `${then.id}: from ${then.top} to ${now.top}`
          );
        }
      );

    for (const { where, held } of [
      { where: 'beside a linked message', held: true },
      { where: 'where the user has scrolled to', held: false },
    ])
      for (const { as, shorter, within = false, drawn = false, grows = true } of [
        { as: 'as it grows', shorter: 0 },
        { as: 'as it grows and a keyboard opens', shorter: 200 },
        // In a frame the browser tells of a scroll first, then of new sizes: of one the page
        // makes in between it tells only in the next.
        { as: 'as it grows within a frame', shorter: 0, within: true },
        { as: 'as it grows within a frame and a keyboard opens', shorter: 200, within: true },
        {
          as: 'as it grows within a frame the app draws in',
          shorter: 0,
          within: true,
          drawn: true,
        },
        // No size changes: only what the app draws can put the view back.
        {
          as: 'as the app draws in that frame',
          shorter: 0,
          within: true,
          drawn: true,
          grows: false,
        },
      ])
        check(
          `a row the page scrolls into view ${where} stays in view, ${as}${on}`,
          { at: `/home/${TRAIL}/$note-130`, screen },
          async (view) => {
            await view.sees(view.message('Trail note 130'), 'the linked message');
            await view.settled('Trail note');
            if (!held) {
              await view.wheel(-430);
              // Long enough that what comes next is not taken for the wheel's.
              await view.page.waitForTimeout(1_000);
              await view.settled('Trail note');
            }
            // As an edit is opened: all of it in the same moment.
            const { text, soon } = await view.timeline.evaluate(
              async (timeline, { less, waits, draws, grow, room }) => {
                if (draws) await new Promise((done) => requestAnimationFrame(done));
                const frame = waits && new Promise((done) => requestAnimationFrame(done));
                // The app draws what it hears in the next frame, after what waits for that already.
                if (draws) {
                  const { world } = /** @type {any} */ (window);
                  const content = { msgtype: 'm.text', body: 'Said otherwise' };
                  const id = timeline
                    .querySelector('[data-message-id]')
                    ?.getAttribute('data-message-id');
                  world.patch(room, id, { body: { t: 'message', content } });
                }
                await frame;
                const soon = timeline.innerText.includes('Said otherwise');
                const { bottom } = timeline.getBoundingClientRect();
                const row = Array.from(timeline.querySelectorAll('[data-item-id]')).find(
                  (one) => one.getBoundingClientRect().bottom > bottom + 5
                );
                if (!(row instanceof HTMLElement) || !(timeline instanceof HTMLElement)) {
                  throw new Error('No row is cut off');
                }
                if (grow) row.style.paddingBottom = '90px';
                if (less) timeline.style.maxHeight = `${timeline.clientHeight - less}px`;
                row.scrollIntoView({ block: 'end' });
                return { text: row.innerText.match(/Trail note \d+/)?.[0], soon };
              },
              { less: shorter, waits: within, draws: drawn, grow: grows, room: TRAIL }
            );
            if (soon) console.log('The app drew before the page scrolled');
            await view.page.evaluate(
              () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
            );
            await view.settled('Trail note');
            await view.sees(view.message(text), 'the row scrolled into view');
            const box = await view.message(text).boundingBox();
            const frame = await view.timeline.boundingBox();
            const below = frame.y + frame.height - (box.y + box.height);
            assert.ok(below >= (grows ? 85 : -1), `${text} has the ${below} px below it in view`);
          }
        );

    check(
      `a view made shorter below a linked message follows the room${on}`,
      { screen },
      async (view) => {
        await openNearNewest(view, late(60), 57);
        await eventually(() => isLive(view), true, 'the live timeline takes over');
        const { width, height } = view.page.viewportSize();
        // As a phone's keyboard does while one writes an answer.
        await view.page.setViewportSize({ width, height: height - 320 });
        await view.sees(view.message('Late note 60'), 'the newest message');
        await view.world('push', TRAIL, ...late(4).map((note) => ({ ...note, id: `${note.id}b` })));
        await view.sees(view.message('Late note 4').last(), 'the messages that arrive');
        await view.button('Jump to Latest').waitFor({ state: 'detached' });
      }
    );

    check(
      `what is sent after scrolling down from a linked message is seen${on}`,
      { screen },
      async (view) => {
        await openAwayFromNewest(view);
        await eventually(async () => {
          await scrollDown(view);
          return isLive(view);
        }, true);
        await view.sees(view.message('Late note 60'), 'the newest message');
        const named = () => view.page.evaluate(() => decodeURIComponent(window.location.href));
        assert.match(await named(), /\$late-40/, 'the address keeps the linked message');
        await view.page.evaluate(() =>
          document.querySelector('[data-testid="timeline"]')?.scrollBy(0, -500)
        );
        await eventually(() => view.inSight(view.message('Late note 60')), false);
        await view.composer.click();
        await view.page.keyboard.type('Seen it');
        await view.page.keyboard.press('Enter');
        await view.sees(view.message('Seen it'), 'what was sent');
        await eventually(async () => /\$late-40/.test(await named()), false, 'the address let go');
      }
    );

    check(
      `messages that come as the view gets shorter below a linked one are followed${on}`,
      { screen },
      async (view) => {
        await openNearNewest(view, late(60), 57);
        await eventually(() => isLive(view), true, 'the live timeline takes over');
        const notes = late(4).map((note) => ({ ...note, id: `${note.id}b` }));
        // Both before the page is told that the view is shorter.
        await view.page.evaluate(
          ({ roomId, added }) => {
            const timeline = document.querySelector('[data-testid="timeline"]');
            if (timeline instanceof HTMLElement) timeline.style.maxHeight = '350px';
            /** @type {any} */ (window).world.push(roomId, ...added);
          },
          { roomId: TRAIL, added: notes }
        );
        await view.sees(view.message('Late note 4').last(), 'the messages that arrive');
        await view.button('Jump to Latest').waitFor({ state: 'detached' });
      }
    );

    check(
      `messages below a linked one that were not seen are not passed as the view gets shorter${on}`,
      { screen },
      async (view) => {
        await openNearNewest(view, late(60), 57);
        await eventually(() => isLive(view), true, 'the live timeline takes over');
        const notes = late(30).map((note) => ({ ...note, id: `${note.id}b` }));
        await view.world('push', TRAIL, ...notes);
        await view.message('Late note 30').last().waitFor({ state: 'attached' });
        await view.page.waitForTimeout(300);
        const { width, height } = view.page.viewportSize();
        await view.page.setViewportSize({ width, height: height - 320 });
        await view.page.waitForTimeout(500);
        await view.sees(view.message('Late note 60'), 'the message that was the newest');
        assert.equal(await view.inSight(view.message('Late note 30').last()), false);
        await view.button('Jump to Latest').waitFor();
      }
    );

    check(
      `messages stay in view until the live timeline that takes over has its own${on}`,
      { screen },
      async (view) => {
        await openAwayFromNewest(view);
        // As on a slow phone: the live timeline is open, and its messages come late.
        await view.world('holdTimelines', true);
        await view.page.evaluate(() => {
          const scope = /** @type {any} */ (window);
          scope.least = Infinity;
          const look = () => {
            const area = document.querySelector('[data-testid="timeline-handoff"]')?.parentElement;
            const view = area?.getBoundingClientRect();
            const walker = area && document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
            let shown = 0;
            while (view && walker?.nextNode()) {
              if (/^Late note \d+$/.test(walker.currentNode.nodeValue ?? '')) {
                const words = document.createRange();
                words.selectNode(walker.currentNode);
                const box = words.getBoundingClientRect();
                if (box.height && box.bottom > view.top && box.top < view.bottom) shown += 1;
              }
            }
            scope.least = Math.min(scope.least, shown);
            requestAnimationFrame(look);
          };
          look();
        });
        await eventually(async () => {
          await scrollDown(view);
          return isLive(view);
        }, true);
        await view.page.waitForTimeout(1_000);
        await view.world('releaseTimelines');
        await view.sees(view.message('Late note 60'), 'the newest message');
        await view.page
          .getByTestId('timeline-handoff')
          .locator(':scope > *')
          .waitFor({ state: 'detached' });
        assert.ok((await view.page.evaluate(() => /** @type {any} */ (window).least)) > 5);
      }
    );

    check(
      `a linked message stays though those after it come long after the answer${on}`,
      { screen },
      async (view) => {
        const { page } = view;
        await view.row('Trail Notes').waitFor();
        const notes = late(60);
        await view.world('history', TRAIL, notes.slice(0, -1), 1);
        // The room's list tells of it, whatever the timeline has.
        await view.world('push', TRAIL, notes[59]);
        await view.world('knowsAround', 0);
        await view.world('lateLoaded');
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, `/home/${TRAIL}/$late-1`);
        const linked = view.message('Late note 1');
        await view.sees(linked, 'the linked message');
        await page.waitForTimeout(2_500);
        assert.equal(await isLive(view), false, 'the newest messages are still to come');
        await view.sees(linked, 'before they come');
        const { y } = await linked.boundingBox();
        await view.world('bringLoaded', TRAIL);
        await view.sees(view.message('Late note 2'), 'those after it');
        await page.waitForTimeout(1_500);
        await view.sees(linked, 'after they came');
        assert.ok(Math.abs((await linked.boundingBox()).y - y) < 2, 'it stays where it is');
      }
    );

    check(`a timeline that crashes after it took over says so${on}`, { screen }, async (view) => {
      await openNearNewest(view, late(60), 57);
      await eventually(() => isLive(view), true, 'the live timeline takes over');
      await view.page.waitForTimeout(500);
      await view.world('patch', TRAIL, '$late-59', { body: null });
      const again = view.page.getByRole('button', { name: 'Try again' });
      await again.waitFor();
      await view.page.waitForTimeout(300);
      const copy = view.page.getByTestId('timeline-handoff').locator(':scope > *');
      assert.equal(await copy.count(), 0, 'nothing lies over it');
      await view.world('remove', TRAIL, '$late-59');
      await again.click();
      await view.sees(view.message('Late note 60'), 'the newest message');
    });

    /** The live timeline has taken over and waits for its messages, as one still scrolls down. */
    const openWaiting = async (view) => {
      await openAwayFromNewest(view);
      await view.world('holdTimelines', true);
      await view.page.evaluate(async () => {
        const timeline = () => document.querySelector('[data-testid="timeline"]');
        // With pauses in the end, as a wheel is turned notch by notch, and slips sideways.
        for (let after = 0; after < 8; ) {
          const turn = { deltaX: after % 2 ? -40 : 0, deltaY: after % 2 ? 0 : 200, bubbles: true };
          timeline()?.dispatchEvent(new WheelEvent('wheel', turn));
          timeline()?.scrollBy(0, 200);
          if (timeline()?.hasAttribute('data-timeline-live')) after += 1;
          const pause = after > 4 ? 300 : 40;
          await new Promise((resolve) => {
            setTimeout(resolve, pause);
          });
        }
      });
      await view.page.keyboard.press('PageDown');
      const copy = view.page.getByTestId('timeline-handoff').locator(':scope > *');
      assert.equal(await copy.count(), 1, 'scrolling on down takes nothing away');
      return copy;
    };
    for (const [act, does] of Object.entries({
      'a wheel turned up': (view) => view.wheel(-300),
      'a key that scrolls up': (view) => view.page.keyboard.press('PageUp'),
    }))
      check(
        `${act} ends the messages that stay for the live timeline${on}`,
        { screen },
        async (view) => {
          const copy = await openWaiting(view);
          await does(view);
          await copy.waitFor({ state: 'detached' });
          await view.world('releaseTimelines');
          await view.sees(view.message('Late note 60'), 'the newest message');
        }
      );

    for (const { press = 'a press', below, id, gets = false, twice = false } of [
      { below: 'the same message', id: '$late-55', gets: true },
      { below: 'another message', id: '$late-20' },
      { below: 'nothing' },
      ...(screen?.hasTouch
        ? []
        : [{ press: 'a double click', below: 'another message', id: '$late-20', twice: true }]),
    ])
      check(
        `${press} on a message that stays for the live timeline, with ${below} below it${on}`,
        { screen },
        async (view) => {
          const copy = await openWaiting(view);
          const box = await copy.getByText('Late note 55', { exact: true }).boundingBox();
          await view.page.evaluate((messageId) => {
            const scope = /** @type {any} */ (window);
            scope.pressed = [];
            const timeline = document.querySelector('[data-testid="timeline"]');
            const row = document.createElement('a');
            row.href = '#/pressed';
            row.style.cssText = 'position: absolute; inset: 0;';
            if (messageId) row.setAttribute('data-message-id', messageId);
            timeline?.append(row);
            ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick', 'contextmenu'].forEach(
              (type) =>
                row.addEventListener(type, (event) => {
                  // It is a link, and leads out of the check.
                  if (type === 'click') event.preventDefault();
                  scope.pressed.push(type);
                })
            );
          }, id);
          const at = [box.x + box.width / 2, box.y + box.height / 2];
          if (screen?.hasTouch) await view.page.touchscreen.tap(...at);
          else await view.page.mouse.click(...at, { clickCount: twice ? 2 : 1 });
          await copy.waitFor({ state: 'detached' });
          await view.page.waitForTimeout(100);
          if (twice) {
            const doubled = await view.page.evaluate(() => /** @type {any} */ (window).pressed);
            assert.equal(doubled.filter((type) => type === 'click').length, 1, 'the second press');
            assert.ok(!doubled.includes('dblclick'), 'which makes no double click');
            return;
          }
          const pressed = await view.page.evaluate(() => /** @type {any} */ (window).pressed);
          if (gets) assert.ok(pressed.includes('pointerdown'), `it gets the press: ${pressed}`);
          else assert.deepEqual(pressed, []);
          assert.ok(!view.page.url().includes('pressed'), 'and leads nowhere');
          // The next press is as any other.
          if (!gets) {
            if (screen?.hasTouch) await view.page.touchscreen.tap(...at);
            else await view.page.mouse.click(...at);
            const next = await view.page.evaluate(() => /** @type {any} */ (window).pressed);
            assert.ok(next.includes('click'), `the next press goes through: ${next}`);
          }
        }
      );

    check(
      `messages that stay for the live timeline go with their room${on}`,
      { screen },
      async (view) => {
        await openAwayFromNewest(view);
        await view.world('holdTimelines', true);
        await eventually(async () => {
          await scrollDown(view);
          return isLive(view);
        }, true);
        const copy = view.page.getByTestId('timeline-handoff').locator(':scope > *');
        await copy.waitFor({ state: 'attached' });
        await view.page.evaluate((hash) => {
          window.location.hash = hash;
        }, `/home/${HARBOR}/`);
        await eventually(() => view.title.innerText(), 'Harbor Plans');
        await copy.waitFor({ state: 'detached' });
        await view.world('releaseTimelines');
        await view.sees(view.message('See you at the pier'), 'the newest message there');
      }
    );

    check(
      `a linked reply of a thread stays as a message comes to the room${on}`,
      { screen },
      async (view) => {
        const notes = late(60).map((note) =>
          note.id === '$late-57' ? { ...note, threadRoot: '$late-10' } : note
        );
        await openNearNewest(view, notes, 57);
        await view.world('push', TRAIL, fresh);
        await view.page.waitForTimeout(1_500);
        await view.sees(view.message('Late note 57'), 'the linked reply');
        assert.equal(await isLive(view), false);
        await stoodInTheMiddle(view);
        await view.button('Jump to Latest').click();
        await view.sees(view.message('Fresh'), 'the message that came');
      }
    );

    // A click goes to what is under the pointer at that moment, which can be
    // between a change of the page and the frame that would put it right. The
    // answer that nothing is older is shown at once, the messages that came
    // with it in the next frame.
    check(
      `what joins above the message being read never moves it, not even before a frame${on}`,
      { screen },
      async (view) => {
        await view.row('Trail Notes').waitFor();
        await view.world('hold', 'timeline.paginate');
        await view.world('lateLoaded');
        await view.page.evaluate((hash) => {
          window.location.hash = hash;
        }, `/home/${TRAIL}/$note-40`);
        await view.sees(view.message('Trail note 40'), 'the linked message');
        await view.settled('Trail note');
        await view.timeline.evaluate((timeline) => {
          const row = timeline.querySelector('[data-message-id="$note-40"]');
          const top = () => Math.round(row.getBoundingClientRect().top);
          window.stood = [top()];
          new MutationObserver(() => {
            if (window.stood.at(-1) !== top()) window.stood.push(top());
          }).observe(timeline, { childList: true, subtree: true });
        });
        await view.world('release', 'timeline.paginate');
        const placeholders = view.timeline.locator('[data-older-placeholders]');
        await placeholders.waitFor({ state: 'detached' });
        await view.world('bringLoaded', TRAIL);
        await view.message('Trail note 60').waitFor({ state: 'attached' });
        await view.settled('Trail note');
        const stood = await view.page.evaluate(() => window.stood);
        assert.deepEqual(stood, [stood[0]], 'where the message stood after each change');
      }
    );

    check(
      `what is read stays in its place as messages come and go below${on}`,
      { screen },
      async (view) => {
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        // Not up to the older messages: as they join, the newest leave the page.
        await goToNote(view, 225);
        const before = await view.settled('Trail note');
        const late = (id) =>
          view.world('push', TRAIL, { id, sender: '@ada:example.org', text: `Late ${id}` });
        await late('$late-1');
        await late('$late-2');
        await view.message('Late $late-2').waitFor({ state: 'attached' });
        assert.deepEqual(await view.settled('Trail note'), before, 'nothing moved');
        // Far up, the newest rows leave the page; on the way down they are back.
        await goToNote(view, 60);
        assert.equal(await view.message('Late $late-2').count(), 0);
        await turnUntil(async () => {
          await view.wheel(3_000);
          return view.inSight(view.message('Late $late-2'));
        });
        await view.world('push', TRAIL, {
          id: '$last',
          sender: '@ada:example.org',
          text: 'The last',
        });
        await view.sees(view.message('The last'), 'at the newest message the view follows');
        // It can be in sight while the view still glides over the last pixels.
        await eventually(
          () =>
            view.timeline.evaluate((scroll) =>
              Math.round(
                scroll.firstElementChild.getBoundingClientRect().bottom -
                  scroll.getBoundingClientRect().bottom
              )
            ),
          0,
          'nothing is left below the newest message'
        );
      }
    );
  });

  // Firefox moves the view up a second time by what the rows got shorter, if
  // the wheel is turned meanwhile. Any browser is made to do so here.
  check(
    'the wheel turned down as the rows get shorter leaves the view at the newest message',
    {},
    async (view) => {
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      await view.settled('Trail note');
      const left = () =>
        view.timeline.evaluate((scroll) =>
          Math.round(
            scroll.firstElementChild.getBoundingClientRect().bottom -
              scroll.getBoundingClientRect().bottom
          )
        );
      /** Turns the wheel down, makes the rows shorter and moves the view up, by as much if not told. */
      const turnDown = async (shorter, up) => {
        const space = (px) =>
          view.timeline.evaluate(async (scroll, height) => {
            const row = scroll.querySelector('[data-message-id]');
            row.style.paddingTop = `${height}px`;
            await new Promise((done) => {
              requestAnimationFrame(() => requestAnimationFrame(done));
            });
          }, px);
        await space(shorter);
        await eventually(left, 0, 'at the newest message');
        await view.timeline.evaluate(
          async (scroll, { px }) => {
            // Told alone: what a real turn scrolls can come after the move.
            scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 300, bubbles: true }));
            const before = scroll.scrollHeight;
            scroll.querySelector('[data-message-id]').style.paddingTop = '';
            await new Promise((done) => {
              requestAnimationFrame(() => requestAnimationFrame(done));
            });
            const by = px ?? before - scroll.scrollHeight;
            scroll.scrollBy({ top: -by, behavior: 'instant' });
            // At once: what is drawn before the event puts the view back.
            scroll.dispatchEvent(new Event('scroll'));
          },
          { px: up }
        );
      };
      const down = async (by) => {
        await view.timeline.evaluate((scroll, px) => {
          scroll.scrollBy({ top: px, behavior: 'instant' });
          scroll.dispatchEvent(new Event('scroll'));
        }, by);
        await eventually(left, 0, 'down again');
      };
      await turnDown(38);
      await eventually(left, 0, 'back at the newest message');
      await view.world('push', TRAIL, {
        id: '$last',
        sender: '@ada:example.org',
        text: 'The last',
      });
      await view.sees(view.message('The last'), 'the view still follows');
      await eventually(left, 0, 'nothing is left below it');
      // Another move up is the user's, by a key or to what has the focus.
      await turnDown(38, 20);
      await view.settled('Trail note');
      assert.equal(await left(), 20, 'moved up by less than the rows got shorter');
      await down(20);
      await turnDown(38, 120);
      await view.settled('Trail note');
      assert.equal(await left(), 120, 'moved up by more than the rows got shorter');
      await down(120);
      await turnDown(0, 38);
      await view.settled('Trail note');
      assert.equal(await left(), 38, 'moved up without shorter rows');
    }
  );

  // A browser that scrolls smoothly goes to where the end was as the wheel was
  // turned. Any browser is made to do so here.
  check('a message that comes on the way down to the newest is followed', {}, async (view) => {
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.settled('Trail note');
    const left = () =>
      view.timeline.evaluate((scroll) =>
        Math.round(
          scroll.firstElementChild.getBoundingClientRect().bottom -
            scroll.getBoundingClientRect().bottom
        )
      );
    // Up a little, then to `short` px above the end as it is now, with a message on the way.
    const goDown = async (id, turned, short) => {
      await view.wheel(-160);
      await eventually(async () => (await left()) > 100, true);
      await view.settled('Trail note');
      await view.timeline.evaluate((scroll, wheel) => {
        scroll.setAttribute('data-former-end', String(scroll.scrollHeight - scroll.clientHeight));
        if (wheel) scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, bubbles: true }));
      }, turned);
      const text = `On the way ${id}`;
      await view.world('push', TRAIL, { id, sender: '@ada:example.org', text });
      await view.message(text).waitFor({ state: 'attached' });
      await view.timeline.evaluate((scroll, px) => {
        const end = Number(scroll.getAttribute('data-former-end'));
        scroll.scrollTo({ top: end - px, behavior: 'instant' });
      }, short);
    };
    await goDown('$one', true, 0);
    await eventually(left, 0, 'at the newest message');
    // Not at the end that was, or not by a wheel turned down: it stays there.
    await goDown('$two', true, 20);
    await view.page.waitForTimeout(300);
    assert.ok((await left()) > 20, `short of the end that was: ${await left()}`);
    await view.wheel(3_000);
    await eventually(left, 0);
    await view.page.waitForTimeout(1_000);
    await goDown('$three', false, 0);
    await view.page.waitForTimeout(300);
    assert.ok((await left()) > 5, `not by the wheel: ${await left()}`);
  });

  // Firefox begins to scroll before it tells the page of the wheel, and drops
  // that if the page sets the position meanwhile. Any browser is made to do so here.
  [true, false].forEach((told) =>
    check(
      `a wheel turned up as a message comes is not lost, ${told ? 'told' : 'not told'} of before`,
      {},
      async (view) => {
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        await view.settled('Trail note');
        const turn = () =>
          view.timeline.evaluate((scroll) =>
            scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
          );
        await view.timeline.evaluate((element) => {
          const scroll = element;
          const { scrollTo } = scroll;
          scroll.scrollTo = (...to) => {
            scroll.setAttribute('data-turn', 'lost');
            scrollTo.apply(scroll, to);
          };
          scroll.setAttribute('data-turn', 'begun');
        });
        if (told) await turn();
        const push = (id, text) =>
          view.world('push', TRAIL, { id, sender: '@ada:example.org', text });
        await push('$new', 'Just now');
        await view.message('Just now').waitFor({ state: 'attached' });
        assert.equal(await view.timeline.getAttribute('data-turn'), 'begun', 'the turn goes on');
        if (!told) await turn();
        await view.timeline.evaluate((scroll) =>
          scroll.scrollBy({ top: -300, behavior: 'instant' })
        );
        await view.button('Jump to Latest').waitFor();
        const before = await view.settled('Trail note');
        await push('$next', 'And now');
        await view.message('And now').waitFor({ state: 'attached' });
        assert.deepEqual(await view.settled('Trail note'), before, 'what is read does not move');
      }
    )
  );

  // WebKit on a Mac (the app there, and Safari) tells the page what it
  // scrolled before the page moved the view only after that, and corrects this
  // with the next scroll alone. Any browser is made to do so here.
  check(
    'older messages join in place where the position is told late',
    { screen: { userAgent: MAC_SAFARI } },
    async (view) => {
      await onMac(view);
      await view.page.evaluate(() => {
        const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
        const { scrollBy, scrollTo } = Element.prototype;
        const late = (element, move) => {
          const before = get.call(element);
          move();
          const root = document.documentElement;
          if (element.dataset.testid !== 'timeline') return;
          if (root.dataset.told !== 'soon' || get.call(element) - before < 1000) return;
          root.dataset.told = 'late';
          // Not before the page was told that its rows take more room.
          let frames = 4;
          const next = () => {
            frames -= 1;
            if (frames < 0) set.call(element, before - 40);
            else requestAnimationFrame(next);
          };
          next();
        };
        Object.defineProperty(Element.prototype, 'scrollTop', {
          configurable: true,
          get,
          set(top) {
            late(this, () => set.call(this, top));
          },
        });
        Element.prototype.scrollBy = function moved(...args) {
          late(this, () => scrollBy.apply(this, args));
        };
        Element.prototype.scrollTo = function moved(...args) {
          late(this, () => scrollTo.apply(this, args));
        };
      });
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      const first = async () => {
        const [note] = await view.settled('Trail note');
        return Number(note.text.replace('Trail note ', ''));
      };
      // Part of the way at once: turn by turn takes a slow machine too long.
      await goToNote(view, 195);
      let before = await first();
      // Not for the moves as the room opens.
      await view.page.evaluate(() => {
        document.documentElement.dataset.told = 'soon';
      });
      let after = before;
      await turnUntil(async () => {
        before = after;
        await view.wheel(-200);
        after = await first();
        return view.page.evaluate(() => document.documentElement.dataset.told);
      }, 'late');
      // What the browser says is put right once the view rests.
      await eventually(async () => before - (await first()) <= 12, true, `near note ${before}`);
      await view.wheel(200);
      const back = await first();
      assert.ok(Math.abs(back - before) <= 3, `from note ${before} to note ${back} and not back`);
    }
  );

  // Down again, messages leave above the view, which is moved up with them. A
  // quick turn of the wheel then brings it back near its old position.
  check(
    'a quick scroll down goes on as messages leave above',
    { screen: { userAgent: MAC_SAFARI } },
    async (view) => {
      await onMac(view);
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      await goToNote(view, 60);
      await view.page.evaluate(() => {
        const { scrollBy } = Element.prototype;
        Element.prototype.scrollBy = function moved(options) {
          scrollBy.call(this, options);
          const root = document.documentElement;
          if (root.dataset.turned || this.dataset.testid !== 'timeline' || options.top > -1000)
            return;
          root.dataset.turned = 'on';
          requestAnimationFrame(() => {
            const deltaY = Math.round(-options.top * 0.8);
            this.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
            scrollBy.call(this, { top: deltaY, behavior: 'instant' });
          });
        };
      });
      const first = async () => Number((await view.settled('Trail note'))[0].text.slice(11));
      let before = await first();
      let after = before;
      await turnUntil(async () => {
        before = after;
        await view.wheel(400);
        after = await first();
        return view.page.evaluate(() => document.documentElement.dataset.turned);
      }, 'on');
      await view.page.waitForTimeout(500);
      after = await first();
      assert.ok(after > before + 10, `from note ${before} on to note ${after}`);
    }
  );

  // A tablet writes an edit in the message box, an iPad with a trackpad in the
  // message itself: it calls itself a Mac then.
  TRACKPADS.forEach(([on, screen]) => {
    /** The user's own message, with thirty others below it. */
    const ownNote = async (view) => {
      if (screen) {
        await view.page.evaluate(() => {
          Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });
        });
      }
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      assert.equal(await view.timeline.locator('[data-space-below]').count(), screen ? 1 : 0);
      const own = { id: '$mine', sender: '@robin:example.org', text: 'My own note' };
      await view.world('push', TRAIL, own);
      for (let index = 1; index <= 30; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        await view.world('push', TRAIL, {
          id: `$later-${index}`,
          sender: '@ada:example.org',
          text: `Later note ${index}`,
        });
      }
      await view.sees(view.message('Later note 30'));
      return view.message('My own note');
    };

    check(
      `editing a message at the top of the view moves nothing${on}`,
      { screen },
      async (view) => {
        const mine = await ownNote(view);
        const fromTop = async () =>
          Math.round((await mine.boundingBox()).y - (await view.timeline.boundingBox()).y);
        await turnUntil(async () => {
          await view.wheel((await fromTop()) - 40);
          await view.settled('Later note');
          return Math.abs((await fromTop()) - 40) <= 1;
        });
        const before = await view.settled('Later note');
        await view.act('My own note', 'Edit Message');
        await view.button('Save').waitFor();
        await view.settled('Later note');
        await view.button('Cancel').click();
        await view.button('Save').waitFor({ state: 'detached' });
        assert.deepEqual(await view.settled('Later note'), before);
      }
    );
  });

  check('older messages that do not load can be asked for again', {}, async (view) => {
    // The homeserver says how long to wait: the app does not ask again by
    // itself, and what loads them is the press.
    await view.world('refuse', 'timeline.paginate', 'Not now', 'matrix', {
      errcode: 'M_LIMIT_EXCEEDED',
      status: 429,
      retryAfterMs: 600_000,
    });
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    const refused = view.page.getByText('Could not load older messages. Try again');
    await turnUntil(async () => {
      if (await view.inSight(refused)) return true;
      await view.wheel(-20_000);
      return false;
    });
    await view.message('Trail note 201').waitFor({ state: 'attached' });
    await view.world('allow', 'timeline.paginate');
    assert.equal((await view.asked('timeline.paginate')).length, 1, 'asked once until the press');
    await refused.click();
    await view.message('Trail note 200').waitFor({ state: 'attached' });
    await refused.waitFor({ state: 'detached' });
  });

  check('the message a reply quotes is a press away, loaded or not', {}, async (view) => {
    await view.world('push', TRAIL, {
      id: '$answer',
      sender: '@ada:example.org',
      text: 'As I said then',
      inReplyTo: {
        eventId: '$note-20',
        event: {
          t: 'ready',
          event: {
            eventId: '$note-20',
            sender: '@bram:example.org',
            senderProfile: { userId: '@bram:example.org', displayName: 'Bram Tenfold' },
            ts: 0,
            body: {
              t: 'message',
              eventType: 'm.room.message',
              content: { msgtype: 'm.text', body: 'Trail note 20' },
            },
            local: false,
            failed: false,
          },
        },
      },
    });
    await view.openRoom('Trail Notes');
    await view.sees(view.message('As I said then'));
    // This device has the message alone at first.
    await view.world('hold', 'timeline.paginate');
    await view.world('knowsAround', 0);
    await watchPlaces(view, '$note-20');
    await view.button('Bram Tenfold Trail note 20').click();
    await view.sees(view.message('Trail note 20'), 'a message that was not loaded');
    await view.world('bringAround', TRAIL);
    await view.message('Trail note 21').waitFor({ state: 'attached' });
    await view.world('release', 'timeline.paginate');
    await view.settled('Trail note');
    await stoodInTheMiddle(view);

    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await view.page.setViewportSize({ width: 1280, height: 320 });
    await view.seesNot(view.message('I can order the planks'));
    await view.button('Robin Vale I can order the planks').click();
    await eventually(async () => (await view.shown('I can order the planks')).length > 0, true);
  });

  check('missing messages are said to be missing, and load', {}, async (view) => {
    await view.world('hold', 'timeline.fillGap');
    await view.world('patch', HARBOR, '$tides', { gapBefore: true });
    await view.openRoom('Harbor Plans');
    await view.message('Loading missing messages…').waitFor();
    assert.deepEqual(
      await view.order(
        'That would help a lot',
        'Loading missing messages…',
        'High tide is at noon'
      ),
      ['That would help a lot', 'Loading missing messages…', 'High tide is at noon']
    );
    await view.world('refuse', 'timeline.fillGap');
    await view.world('release', 'timeline.fillGap');
    const failed = view.message('Could not load the missing messages. Try again');
    await failed.waitFor({ timeout: 15_000 });
    await view.sees(view.message('That would help a lot'));
    await view.world('allow', 'timeline.fillGap');
    await failed.click();
    await failed.waitFor({ state: 'detached' });
    const [first] = await view.asked('timeline.fillGap');
    assert.equal(first.eventId, '$tides');
    assert.equal(first.after, false);
    assert.equal(first.roomId, HARBOR);
  });

  const BRAM = '@bram:example.org';

  const event = (id, sender, body) => ({ id, sender, body });
  const HAPPENED = [
    event('$join', '@dov:example.org', {
      t: 'membership',
      userId: '@dov:example.org',
      change: 'joined',
      content: { membership: 'join', displayname: 'Dov Ashby' },
    }),
    event('$topic', ADA, {
      t: 'state',
      eventType: 'm.room.topic',
      stateKey: '',
      content: { topic: 'Planks first' },
      prevContent: { topic: 'Repairs before the summer season' },
    }),
    event('$name', ADA, {
      t: 'state',
      eventType: 'm.room.name',
      stateKey: '',
      content: { name: 'Harbor Works' },
    }),
    event('$secret', BRAM, { t: 'utd', cause: 'unknown' }),
    event('$gone', BRAM, { t: 'redacted' }),
    event('$odd', BRAM, { t: 'other', eventType: 'org.example.odd', content: {} }),
    event('$end', BRAM, {
      t: 'message',
      eventType: 'm.room.message',
      content: { msgtype: 'm.emote', body: 'waves' },
    }),
  ];
  const linesAfter = async (view, text) => {
    const lines = await view.lines();
    return lines.slice(lines.indexOf(text) + 1);
  };

  check('what else happens in a room has its own lines', {}, async (view) => {
    await view.world('push', HARBOR, ...HAPPENED);
    await view.openRoom('Harbor Plans');
    await view.sees(view.timeline.getByText('waves'));
    assert.deepEqual(await linesAfter(view, 'See you at the pier'), [
      'Dov Ashby joined the room',
      '03:00 PM',
      'Ada Quill changed the room topic',
      'Planks first',
      '03:00 PM',
      'Ada Quill set the room name',
      'Harbor Works',
      '03:00 PM',
      'Bram Tenfold',
      '03:00 PM',
      'This device doesn’t have the key to read this message yet.',
      'Bram Tenfold',
      '03:00 PM',
      'Bram Tenfold waves',
    ]);
    // The message arrives readable once its key does.
    await view.world('patch', HARBOR, '$secret', {
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: 'The gate code changed' },
      },
    });
    await view.sees(view.message('The gate code changed'));
  });

  check(
    'settings decide which lines show, and how times are written',
    { settings: { hideMembershipEvents: true, showHiddenEvents: true, hour24Clock: true } },
    async (view) => {
      await view.world('push', HARBOR, ...HAPPENED);
      await view.openRoom('Harbor Plans');
      await view.sees(view.timeline.getByText('waves'));
      const lines = await linesAfter(view, 'See you at the pier');
      assert.ok(!lines.includes('Dov Ashby joined the room'));
      assert.deepEqual(lines.slice(0, 3), [
        'Ada Quill changed the room topic',
        'Planks first',
        '15:00',
      ]);
      assert.ok(lines.includes('This message has been deleted'));
      assert.ok(lines.includes('org.example.odd'), 'an event the app has no words for');
      const said = (await view.timeline.innerText()).replace(/\s+/g, ' ');
      assert.ok(said.includes('Bram Tenfold sent an Org example odd event'), said);
      // The timeline that is asked for holds the hidden events too.
      await eventually(
        async () => (await view.asked('timeline.markRead')).at(-1)?.showHidden,
        true
      );
    }
  );

  check(
    'changed roles are called what the room calls them',
    { settings: { showHiddenEvents: true } },
    async (view) => {
      const TAGS = 'in.cinny.room.power_level_tags';
      const levels = { users: { [ADA]: 100 }, users_default: 0 };
      const roles = (id, users, before) =>
        event(id, ADA, {
          t: 'state',
          eventType: 'm.room.power_levels',
          stateKey: '',
          content: { ...levels, users: { ...levels.users, ...users } },
          prevContent: { ...levels, users: { ...levels.users, ...before } },
        });
      await view.world('setState', HARBOR, TAGS, '', { 50: { name: 'Harbor Mate' } });
      await view.world(
        'push',
        HARBOR,
        roles('$mate', { [BRAM]: 50 }, {}),
        roles('$muted', { [BRAM]: -1 }, { [BRAM]: 50 }),
        roles('$chief', { [BRAM]: 150 }, { [BRAM]: -1 })
      );
      await view.openRoom('Harbor Plans');
      const says = (mate) => [
        `Ada Quill promoted Bram Tenfold to ${mate}`,
        `Member → ${mate}`,
        'Ada Quill demoted Bram Tenfold to Muted',
        `${mate} → Muted`,
        'Ada Quill promoted Bram Tenfold to Manager',
        'Muted → Manager',
      ];
      const shown = async () =>
        (await linesAfter(view, 'See you at the pier')).filter(
          (line) => !/^\d+:\d+ [AP]M$/.test(line)
        );
      await eventually(shown, says('Harbor Mate'));
      // Renamed, the lines on screen follow.
      await view.world('setState', HARBOR, TAGS, '', { 50: { name: 'Pilot' } });
      await eventually(shown, says('Pilot'));
    }
  );

  check('the messages stay while the backend starts over', {}, async (view) => {
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    const before = await view.settled('');
    await view.world('interrupt', HARBOR);
    await view.page.waitForTimeout(400);
    assert.deepEqual(await view.settled(''), before);
    await view.world('resume', HARBOR);
    await view.world('push', HARBOR, { id: '$back', sender: ADA, text: 'Back again' });
    await view.sees(view.message('Back again'));
  });

  /** All words the timeline shows, and what stands in sight for messages still to come. */
  const standing = async (view) => ({
    words: await view.shown(''),
    toCome: await view.timeline.evaluate((timeline) => {
      const frame = timeline.getBoundingClientRect();
      return ['older', 'newer'].filter((side) => {
        const box = timeline
          .querySelector(`[data-${side}-placeholder${side === 'older' ? 's' : ''}]`)
          ?.getBoundingClientRect();
        return !!box && box.height > 0 && box.bottom > frame.top && box.top < frame.bottom;
      });
    }),
  });
  const TALL = { viewport: { width: 1280, height: 1400 } };
  const PLANKS = [
    'push',
    HARBOR,
    { id: '$oak', sender: ADA, text: 'Oak or pine?', threadRoot: '$order' },
  ];
  /** @type {[string, object, (view: any) => Promise<unknown>][]} */
  const OPENED = [
    [
      'a room shown from its start',
      { at: `/home/${HARBOR}`, screen: TALL },
      (view) => view.sees(view.timeline.getByText('Created by')),
    ],
    [
      'a long room scrolled up to its start',
      { at: `/home/${TRAIL}` },
      async (view) => {
        await view.sees(view.message('Trail note 260'));
        await eventually(async () => {
          await view.wheel(-20_000);
          return view.inSight(view.timeline.getByText('Created by'));
        }, true);
      },
    ],
    [
      'a room opened at its first unread message',
      { at: `/home/${GARDEN}`, screen: TALL },
      async (view) => {
        await view.sees(view.message('New Messages'));
        await view.sees(view.timeline.getByText('Created by'));
      },
    ],
    [
      'the messages around a linked one, from the start of the room',
      { at: `/home/${TRAIL}/$note-5` },
      async (view) => {
        await view.sees(view.message('Trail note 5'));
        await eventually(async () => {
          await view.wheel(-600);
          return view.inSight(view.message('Trail note 1'));
        }, true);
      },
    ],
    [
      'the messages around a linked one, to the last that is here',
      { at: `/home/${TRAIL}/$note-100`, world: [['hold', 'timeline.paginate']] },
      async (view) => {
        await view.sees(view.message('Trail note 100'));
        await eventually(async () => {
          await view.wheel(3_000);
          return (await standing(view)).toCome.includes('newer');
        }, true);
      },
    ],
    [
      'a thread shown from its first message',
      { at: `/home/${HARBOR}?thread=$order`, world: [PLANKS] },
      (view) => view.sees(view.message('Oak or pine?')),
    ],
    [
      'a room whose older messages did not load',
      { at: `/home/${TRAIL}`, refused: true },
      async (view) => {
        await view.sees(view.message('Trail note 260'));
        await eventually(async () => {
          await view.wheel(-20_000);
          return view.inSight(view.page.getByText('Could not load older messages. Try again'));
        }, true);
      },
    ],
  ];
  /** @type {[string, string][]} */
  const LOST = [
    ['interrupt', 'the backend starts over'],
    ['cutOff', 'the backend has ended it'],
  ];
  LOST.forEach(([lose, how]) =>
    OPENED.forEach(([what, options, open]) => {
      // Once it has ended, the newest messages take the place of those around a
      // linked one, and a notice moves those of a thread.
      if (lose === 'cutOff' && /^(the messages around|a thread)/.test(what)) return;
      check(`${what} stays as it is while ${how}`, options, async (view) => {
        const roomId = decodeURIComponent(options.at).match(/![^/?]+/)[0];
        await view.timeline.waitFor();
        if (options.refused)
          await view.world('refuse', 'timeline.paginate', 'Not now', 'matrix', {
            errcode: 'M_LIMIT_EXCEEDED',
            status: 429,
            retryAfterMs: 600_000,
          });
        await open(view);
        await view.settled('');
        await view.page.mouse.move(1, 1);
        await view.page.waitForTimeout(1_200);
        const before = await standing(view);
        await view.world(lose, roomId);
        await view.page.waitForTimeout(400);
        assert.deepEqual(await standing(view), before, 'while it is gone');
        await view.world('resume', roomId);
        await eventually(async () => (await view.world('followed', roomId)) > 0, true);
        await view.page.waitForTimeout(400);
        assert.deepEqual(await standing(view), before, 'once it is there again');
      });
    })
  );

  // All of it was there, and now it is asked for again.
  const started = (view) => view.timeline.getByText('Created by');
  /** @type {[string, string, string, (view: any) => any, ...unknown[][]][]} */
  const WHOLE = [
    ['a room', `/home/${TRAIL}`, 'Trail note 260', started],
    [
      'the messages around a linked one',
      `/home/${TRAIL}/$note-30`,
      'Trail note 30',
      (view) => view.message('Trail note 1'),
    ],
    [
      'a thread',
      `/home/${TRAIL}?thread=$note-200`,
      'Reply 60',
      (view) => view.message('Trail note 200'),
      ...Array.from({ length: 60 }, (_, index) => [
        'push',
        TRAIL,
        {
          id: `$reply-${index + 1}`,
          sender: ADA,
          text: `Reply ${index + 1}`,
          threadRoot: '$note-200',
        },
      ]),
    ],
  ];
  WHOLE.forEach(([what, where, shown, first, ...world]) =>
    check(
      `${what}: the start is there again once the backend has started anew`,
      { at: where, world: world.length > 0 ? [...world, ['loadThreadsBy', 20]] : [] },
      async (view) => {
        const toStart = () =>
          eventually(
            async () => {
              await view.wheel(-3_000);
              return view.inSight(first(view));
            },
            true,
            'its start'
          );
        await view.sees(view.message(shown));
        await toStart();
        // The answer that there is no more is taken in.
        await view.page.waitForTimeout(1_500);
        await view.world('startAnew', TRAIL, 20);
        await eventually(() => view.inSight(first(view)), false, 'the newest only');
        await toStart();
      }
    )
  );
});
