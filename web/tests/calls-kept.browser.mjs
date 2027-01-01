// A call does only what the person in it does. Through everything that is
// refreshed, opened, closed, resized or changed around it, it is the same call,
// with the microphone, the camera and the sound as they were set; none begins
// that nobody started, and one that ended stays ended. The whole app on the
// mock backend, with a stand-in for the screen of a call.
import assert from 'node:assert/strict';
import {
  ADA,
  BRAM,
  DECK,
  DOV,
  DOV_CHAT,
  GARDEN,
  HARBOR,
  callSuite,
  eventually,
} from './support/callView.mjs';
import { CALL_WINDOWS, END, MUTE, callCovers, onScreen, reached } from './support/callCovers.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const PIER = 'See you at the pier';
const RAIN = 'Rain is due tonight';
const inHarbor = { at: `/home/${HARBOR}/` };
const inDeck = { at: `/home/${DECK}/` };

/** What makes a call the one it is, and how it is set. */
const stateOf = async (call) => ({
  frame: await call.mark(),
  devices: await call.devices(),
  running: await call.calls('running'),
  starts: (await call.calls('starts')).length,
  memberships: await call.calls('memberships'),
});

/**
 * A call muted and with the camera on, so that each device has a setting of
 * its own to lose; and what checks after each step that nothing changed.
 */
const settled = async (view, call, start) => {
  await start();
  await view.button('Mute Microphone').first().click();
  await view.button('Turn On Camera').first().click();
  await call.devicesAre(false, true, true, 'muted, with the camera');
  const before = await stateOf(call);
  return async (what) => {
    await view.page.waitForTimeout(120);
    assert.deepEqual(await stateOf(call), before, what);
  };
};

await callSuite((check) => {
  check('what is told again changes nothing', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    await call.calls('lose');
    await same('while the rooms, the people and the account are asked for again');
    await call.sees(true);
    await call.calls('tellAgain');
    await same('once they are told again');
    await view.world('interrupt', HARBOR);
    await view.world('resume', HARBOR);
    await view.world('setMembers', HARBOR, [
      { userId: '@robin:example.org', displayName: 'Robin Vale', powerLevel: 50 },
      { userId: ADA, displayName: 'Ada Q.', powerLevel: 100 },
    ]);
    await same('with other people in the room');
    await view.world('change', HARBOR, { name: 'Pier Plans' });
    await view.sees(call.bar.getByRole('button', { name: 'Pier Plans' }), 'the new name');
    await view.world('push', GARDEN, { id: '$new', sender: BRAM, text: 'Hello' });
    await same('with news elsewhere');
    await call.sees(true);
  });

  check('people coming to the call and leaving it change nothing', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    await call.calls('inCall', HARBOR, [ADA, '@robin:example.org|MOCKDEVICE'], true);
    await same('someone came');
    await call.calls('inCall', HARBOR, ['@robin:example.org|MOCKDEVICE'], true);
    await same('and left');
    await call.calls('inCall', HARBOR, []);
    await same('even when the room no longer knows of the call');
    await call.calls('inCall', DECK, [DOV]);
    await call.calls('inCall', DECK, []);
    await same('a call elsewhere came and went');
  });

  check('a connection that goes and comes back changes nothing', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    await view.context.setOffline(true);
    await call.calls('connection', 'offline');
    await same('offline');
    await view.page.waitForTimeout(5500);
    await same('offline for a while, with its banner');
    await call.sees(true);
    await view.context.setOffline(false);
    await call.calls('connection', 'running');
    await call.calls('lose');
    await call.calls('tellAgain');
    await same('and back');
    await call.sees(true);
  });

  check('another window in front changes nothing', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    await view.inUse(false);
    await view.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await same('out of sight');
    await view.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await view.inUse(true);
    await same('and back');
  });

  check('a window of any size keeps the call', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    const { page } = view;
    /** Where the chat is by the call that is seen: it takes the call's place in a small window. */
    const chatPlace = async () => {
      if (!(await call.shown())) return 'instead';
      const screen = await call.holder.boundingBox();
      const box = await view.composer.boundingBox();
      if (screen.x + screen.width <= box.x) return 'beside';
      return screen.y + screen.height <= box.y ? 'below' : 'over one another';
    };
    for (const chat of [false, true]) {
      if (chat) await view.button('Open Chat').first().click();
      for (const [width, height, place] of [
        [1125, 800, 'beside'],
        [1124, 800, 'below'],
        [900, 700, 'below'],
        [390, 780, 'instead'],
        [780, 390, 'instead'],
        [560, 600, 'below'],
        [559, 600, 'instead'],
        [674, 841, 'below'],
        [560, 599, 'instead'],
        [390, 420, 'instead'],
        [683, 1032, 'below'],
        [1280, 800, 'beside'],
      ]) {
        await page.setViewportSize({ width, height });
        const what = `${width} x ${height}${chat ? ' with the chat' : ''}`;
        if (chat) await eventually(chatPlace, place, `the chat at ${what}`);
        await same(what);
      }
      await call.sees(true);
    }
    // Opened and closed in every kind of window.
    for (const [width, height] of [
      [683, 1032],
      [390, 780],
      [1280, 800],
    ]) {
      await page.setViewportSize({ width, height });
      await view.button('Close chat').click();
      await call.sees(true, 'the call alone');
      await same(`closed at ${width} x ${height}`);
      await view.button('Open Chat').first().click();
      await view.sees(view.message(PIER));
      await same(`opened at ${width} x ${height}`);
    }
  });

  for (const { width, height, place } of CALL_WINDOWS) {
    check(
      `Mute and End are at hand whatever covers the call at ${width} by ${height}`,
      { ...inHarbor, screen: { viewport: { width, height } } },
      async (view, call) => {
        const phone = width <= 750;
        await call.start();
        const mark = await call.mark();
        const covers = callCovers(view, call, phone);
        let on = true;
        /** One set of buttons, and in a window wider than a phone the call's own beside the bar's. */
        const atHand = async (rowSeen, what) => {
          const sets = rowSeen && !phone ? 2 : 1;
          const count = async (name) => (await reached(view.page, name)).length;
          await eventually(async () => [await count(MUTE), await count(END)], [sets, sets], what);
          for (let one = 0; one < sets; one += 1) {
            await (await reached(view.page, MUTE))[one].click();
            on = !on;
            await call.devicesAre(on, false, true, `${what}: the microphone`);
          }
          assert.equal(await call.mark(), mark, `${what}: the same call`);
        };
        const where = async (chat) => ({
          call: await call.holder.boundingBox(),
          box: chat ? await view.composer.boundingBox() : null,
        });
        for (const chat of [false, true]) {
          if (chat) {
            await view.button('Open Chat').first().click();
            await view.sees(view.message(PIER));
          }
          const rowSeen = !chat || place !== 'instead';
          await atHand(rowSeen, `chat ${chat}`);
          const before = await where(chat);
          for (const [name, { overChat, overRoom, open, there, shut }] of Object.entries(covers)) {
            if (!rowSeen && !overChat) continue;
            const what = `${name}${chat ? ' over the chat' : ''}`;
            await open();
            await there();
            // It can stand beside the call, too.
            await atHand(await call.shown(), what);
            if (overRoom) {
              const { width: wide, height: high } = await call.holder.boundingBox();
              assert.deepEqual([wide, high], [before.call.width, before.call.height], what);
            }
            await shut();
            await atHand(rowSeen, `after ${what}`);
            await eventually(() => where(chat), before, `after ${what}, everything where it was`);
          }
        }
        // From under one of them the call can be ended.
        if (place !== 'instead') await covers['the pinned messages'].open();
        await call.bar.getByRole('button', { name: 'End', exact: true }).click();
        await call.over();
      }
    );
  }

  // Nothing names these to the bar: the chat pushes the call's row away.
  for (const [width, height, keyboard] of [
    [683, 1032, 420],
    [674, 841, 336],
    [561, 744, 300],
  ]) {
    check(
      `Mute and End are at hand over an emoji board at ${width} by ${height}`,
      {
        ...inHarbor,
        ...onScreen(width, height),
        phone: true,
        screen: { viewport: { width, height } },
      },
      async (view, call) => {
        const { page } = view;
        await call.start();
        const mark = await call.mark();
        let on = true;
        const atHand = async (what) => {
          const count = async (name) => (await reached(page, name)).length;
          const one = () =>
            eventually(async () => [await count(MUTE), await count(END)], [1, 1], what);
          await one();
          // It stays, and does not come and go with the room it takes.
          for (let look = 0; look < 6; look += 1) {
            await page.waitForTimeout(150);
            assert.deepEqual([await count(MUTE), await count(END)], [1, 1], `${what}, and stays`);
          }
          await (await reached(page, MUTE))[0].tap();
          on = !on;
          await call.devicesAre(on, false, true, `${what}: the microphone`);
          await one();
          assert.equal(await call.mark(), mark, `${what}: the same call`);
        };
        await view.button('Open Chat').first().tap();
        await view.sees(view.message(PIER));
        await atHand('the chat');
        const before = await call.holder.boundingBox();
        const composer = page.getByTestId('room-composer');
        const search = composer.getByPlaceholder('Search');
        const board = () => composer.getByLabel('Emoji', { exact: true }).first().tap();

        await view.composer.tap();
        for (let line = 0; line < 14; line += 1) {
          await page.keyboard.type('more');
          await page.keyboard.press('Shift+Enter');
        }
        await atHand('a long message');
        await board();
        await search.waitFor();
        await atHand('the board under it');
        await search.tap();
        await page.setViewportSize({ width, height: height - keyboard });
        await atHand('the board searched over the keyboard');
        await page.setViewportSize({ width, height });
        await search.evaluate((one) => one.blur());
        if (await search.count()) await board();
        await view.composer.tap();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Delete');
        await atHand('the chat again');
        await eventually(() => call.holder.boundingBox(), before, 'everything where it was');
      }
    );
  }

  /** Hears of every place the call has in between, too: one that is back a moment later counts. */
  const watchPlace = async ({ page }, call) => {
    await eventually(() => call.bar.count(), 0, 'no bar at first');
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      // Of this watch alone: one before it goes on looking.
      const places = [];
      window.callPlaces = places;
      const holder = document.querySelector('[data-call-embed-container]');
      const place = () => {
        const { left, top, width, height } = holder.getBoundingClientRect();
        return [left, top, width, height].map(Math.round).join();
      };
      const first = place();
      const look = () => {
        if (place() !== first) places.push(place());
        requestAnimationFrame(look);
      };
      look();
    });
    return async (what) => {
      await page.waitForTimeout(1_000);
      assert.deepEqual(await page.evaluate(() => window.callPlaces?.slice(0, 5)), [], what);
      assert.equal(await call.bar.count(), 0, `${what}: no bar`);
    };
  };

  for (const [width, height, chat] of [
    [390, 844, false],
    [683, 1032, false],
    [683, 1032, true],
  ]) {
    check(
      `a sheet or a dialog moves nothing of the call at ${width} by ${height}${
        chat ? ' with its chat' : ''
      }`,
      { ...inHarbor, phone: true, screen: { viewport: { width, height } } },
      async (view, call) => {
        const { page } = view;
        await call.start();
        if (chat) {
          await view.button('Open Chat').first().tap();
          await view.sees(view.message(PIER));
        }
        const still = await watchPlace(view, call);
        const dialog = page.getByRole('dialog');
        const menu = async () => {
          await view.button('More options').first().tap();
          await dialog.first().waitFor();
        };
        const shut = async (what) => {
          await page.keyboard.press('Escape');
          await eventually(() => dialog.count(), 0, `${what} is closed`);
          await still(`after ${what}`);
        };
        await menu();
        await still('the menu');
        await shut('the menu');
        await menu();
        await dialog.getByRole('button', { name: 'Invite', exact: true }).tap();
        await page.getByRole('dialog', { name: 'Invite people' }).waitFor();
        await still('a dialog');
        await shut('a dialog');
      }
    );
  }

  // Lower than these the call's row is under what floats over the message box.
  for (const [width, height] of [
    [561, 744],
    [674, 700],
  ]) {
    check(
      `what floats over the call's buttons moves nothing at ${width} by ${height}`,
      { ...inHarbor, screen: { viewport: { width, height } } },
      async (view, call) => {
        const { page } = view;
        await call.start();
        await view.button('Open Chat').first().click();
        await view.sees(view.message(PIER));
        const under = async () => (await reached(page, MUTE)).length === 0;

        const opened = await watchPlace(view, call);
        await page
          .getByTestId('room-composer')
          .getByLabel('Emoji', { exact: true })
          .first()
          .click();
        await page.getByPlaceholder('Search').last().waitFor();
        await eventually(under, true, 'the emoji board lies over the buttons');
        await opened('the emoji board');
        await page.keyboard.press('Escape');
        await eventually(under, false, 'and is gone');
        await opened('after the emoji board');

        await view.composer.click();
        for (let line = 0; line < 8; line += 1) {
          await page.keyboard.type('more');
          await page.keyboard.press('Shift+Enter');
        }
        const written = await watchPlace(view, call);
        await page.keyboard.type('@');
        await page.locator('[data-autocomplete-menu]').waitFor({ state: 'attached' });
        await eventually(under, true, 'the suggestions lie over the buttons');
        await written('the suggestions');
        await page.keyboard.press('Backspace');
        await eventually(under, false, 'and are gone');
        await written('after the suggestions');
      }
    );
  }

  check('light and dark change the look of the call alone', inHarbor, async (view, call) => {
    await view.page.emulateMedia({ colorScheme: 'light' });
    const same = await settled(view, call, () => call.start());
    await view.page.emulateMedia({ colorScheme: 'dark' });
    await same('dark');
    await eventually(
      () => call.on(({ heard }) => heard.filter(({ action }) => action === 'theme_change').at(-1)),
      { action: 'theme_change', data: { name: 'dark' } },
      'the call is told'
    );
    await view.page.emulateMedia({ colorScheme: 'light' });
    await same('light');
  });

  check('what opens and closes over a call leaves it alone', inHarbor, async (view, call) => {
    const { page } = view;
    const same = await settled(view, call, () => call.start());
    await view.button('Open Chat').first().click();
    await same('the chat opened');
    await view.button('Close chat').click();
    await same('and closed');
    await view.button('Members').click();
    await same('the members');
    await view.button('Members').click();
    await view.button('Pinned messages').click();
    await same('the pinned messages');
    await page.keyboard.press('Escape');
    await view.button('More options').first().click();
    await view.choose('Invite');
    await same('a dialog');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await same('Escape');
    await view.button('Call options').click();
    await page.keyboard.press('Escape');
    await same('the menu of the call');
    await page.keyboard.press('ControlOrMeta+k');
    await view.over.getByRole('textbox').waitFor();
    await same('finding a room');
    await page.keyboard.press('Escape');
    await call.sees(true, 'the call is seen again');
  });

  check('going all over the app leaves the call alone', inHarbor, async (view, call) => {
    const { page } = view;
    const same = await settled(view, call, () => call.start());
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    await same('another room');
    await view.row('Voice Deck').click();
    await view.sees(view.button('Join'));
    await same('a voice room');
    for (const address of [
      '/home/',
      '/guild/',
      '/!guild:example.org/',
      '/!guild:example.org/!looms:example.org/',
      '/inbox/notifications/',
      '/explore/',
      `/home/${encodeURIComponent('!unknown:example.org')}/`,
    ]) {
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, address);
      await page.waitForTimeout(80);
      await same(address);
    }
    await page.goBack();
    await page.goBack();
    await same('Back');
    await page.goForward();
    await same('Forward');
    await call.bar.getByRole('button', { name: 'Harbor Plans' }).click();
    await call.sees(true, 'and there it is');
    await same('back in its room');
  });

  check('another window of the app opens and closes', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    const other = await view.context.newPage();
    await other.goto(view.page.url());
    await other.getByTestId('room-title').waitFor();
    await same('opened');
    assert.equal(await other.evaluate(() => window.calls.starts().length), 0, 'none starts there');
    await other.reload();
    await other.getByTestId('room-title').waitFor();
    await other.close();
    await same('closed');
  });

  check('someone else rings meanwhile', inHarbor, async (view, call) => {
    const same = await settled(view, call, () => call.start());
    await call.calls('ring', DOV_CHAT, DOV);
    await view.sees(call.ring);
    await same('it rings');
    assert.equal(await call.ring.getByRole('button', { name: 'Voice' }).isDisabled(), true);
    await view.sees(call.ring.getByText('End the current call to answer.'));
    await pressSettled(call.ring.getByRole('button', { name: 'Decline' }));
    await call.ring.waitFor({ state: 'detached' });
    await same('declined');
  });

  check('a device the call turns on by itself is turned off again', inDeck, async (view, call) => {
    await view.button('Mute Microphone').click();
    await call.join();
    await call.devicesAre(false, false, true, 'as it was set');
    // Element Call falls back to its own defaults when a device appears.
    await call.on((screen) => screen.device('microphone', true));
    await call.devicesAre(false, false, true, 'the microphone stays off');
    await call.on((screen) => screen.device('camera', true));
    await call.devicesAre(false, false, true, 'the camera stays off');
    await view.sees(view.button('Unmute Microphone').first());

    // One that goes is shown as off, and is back as it was with the device.
    await view.button('Unmute Microphone').first().click();
    await call.devicesAre(true, false, true, 'on by hand');
    await call.on((screen) => screen.device('microphone', false));
    await view.sees(view.button('Unmute Microphone').first(), 'the headset is out');
    await call.on((screen) => screen.device('microphone', true));
    await call.devicesAre(true, false, true, 'and in again');
    await view.sees(view.button('Mute Microphone').first());
  });

  check('nothing but a press starts a call', {}, async (view, call) => {
    const { page } = view;
    const none = async (what) => {
      await page.waitForTimeout(120);
      assert.deepEqual(await call.calls('starts'), [], what);
    };
    await call.calls('inCall', DECK, [ADA]);
    await call.calls('inCall', HARBOR, [ADA]);
    await page.getByRole('link', { name: /Voice Deck/ }).click();
    await view.sees(view.button('Join'));
    await none('a voice room is opened');
    await view.button('Open Chat').click();
    await none('its chat');
    await page.getByRole('link', { name: /Harbor Plans/ }).click();
    await view.sees(view.message(PIER));
    await page.goBack();
    await view.sees(view.button('Join'));
    await none('Back into it');
    await page.reload();
    await view.sees(view.button('Join'));
    await none('loaded again');
    await call.calls('lose');
    await call.calls('tellAgain');
    await call.calls('inCall', DECK, [ADA, BRAM]);
    await none('told again');
    await page.setViewportSize({ width: 390, height: 780 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await none('resized');
  });

  check('a call that ended stays ended', inHarbor, async (view, call) => {
    await call.start();
    await view.button('End').first().click();
    await call.over();
    await call.calls('lose');
    await call.calls('tellAgain');
    await view.row('Garden Club').click();
    await view.row('Harbor Plans').click();
    await view.page.setViewportSize({ width: 390, height: 780 });
    await view.page.setViewportSize({ width: 1280, height: 800 });
    await call.over('after all that');

    // One that a reload cut off is not taken up again by itself.
    await call.start();
    await view.page.reload();
    await view.sees(view.message(PIER));
    await call.over('after a reload');
    assert.deepEqual(await call.calls('starts'), []);
  });

  check('the call is over with the room that is left', inHarbor, async (view, call) => {
    await call.start();
    await view.button('More options').first().click();
    await view.choose('Leave Room');
    await view.choose('Leave');
    await call.calls('end', 'bad_request', 'the account is no longer in the call’s room');
    await call.over();
  });
});
