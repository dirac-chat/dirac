// Every dialog that the whole app opens on the mock backend, worked with the
// keyboard: where the focus is when it opens, that no key typed over it
// reaches the room behind, that Escape closes it, and that the focus is back
// where it was.
import assert from 'node:assert/strict';
import { eventually, LIKE_SAFARI, mainViewSuite, TAB } from './support/mainView.mjs';
import { openPage, settingsOf } from './support/openSettings.mjs';
import { enterTwice, placeOf, pressTwice } from './support/pressTwice.mjs';

const BRAM = '@bram:example.org';
const HARBOR = '!harbor:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const DRAFT = 'Half a sentence';

/** The dialog itself has the focus: a key pressed by habit does nothing. */
const ITSELF = 'the dialog';
/**
 * What has the focus once the dialog that a click on a button opened is gone,
 * if not that button: Safari gives the focus to no button that is clicked.
 */
const CLICKED = LIKE_SAFARI ? 'nothing' : undefined;
const NARROW = { viewport: { width: 700, height: 800 } };

/** What has the focus, as a person would name it. */
const focused = (view) =>
  view.page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return 'nothing';
    if (element.getAttribute('data-editable-name') === 'RoomInput') return 'the message box';
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const by = document.getElementById(element.getAttribute('aria-labelledby') ?? '');
      const named =
        by?.textContent ?? element.getAttribute('aria-label') ?? element.labels?.[0]?.innerText;
      return `field: ${(named || element.placeholder || element.name).replace(/\s+/g, ' ').trim()}`;
    }
    if (element instanceof HTMLButtonElement) {
      const label = element.labels?.[0]?.innerText.split('\n')[0];
      return `button: ${element.getAttribute('aria-label') ?? label ?? element.innerText.trim()}`;
    }
    return element.matches('[data-dialog-frame], [data-mobile-fullscreen], [role="dialog"]')
      ? 'the dialog'
      : 'something else';
  });

/** Every command the app ran but those it runs by itself as time goes by. */
const asked = (view) =>
  view.page.evaluate(() =>
    window.mockBackend
      .calls()
      .map(({ method }) => method)
      .filter((method) => /send|redact|leave|setState|setData|invite|remove|logout/i.test(method))
  );

/**
 * Opens a dialog over the room and checks how it takes keys. `start` is what
 * has the focus then; `back`, what has it once Escape closed the dialog;
 * `search` says that its field only searches: one Escape closes it, text or no;
 * `empties`, that the first one empties the field and stays in it.
 */
const worked = async (
  view,
  name,
  { open, shows, start, back = 'the message box', search = false, empties = false }
) => {
  const { page, over } = view;
  const says = (what) => `${name}: ${what}`;
  if (back === 'the message box') {
    await view.composer.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(DRAFT);
  }
  await open();
  const title = over.getByText(shows, { exact: true }).first();
  await title.waitFor();
  await eventually(() => focused(view), start, says('it takes the focus'));
  const before = await asked(view);

  await page.keyboard.type('xyz');
  if (start.startsWith('field')) {
    const field = page.locator(':focus');
    assert.equal(await field.inputValue(), 'xyz', says('typed into its field'));
    if (empties) {
      await page.keyboard.press('Escape');
      await eventually(() => field.inputValue(), '', says('Escape empties the field'));
      assert.equal(await focused(view), start, says('and stays in it'));
    } else if (!search) {
      // One Escape never throws away what was typed: it only leaves the field.
      await page.keyboard.press('Escape');
      await eventually(() => focused(view), ITSELF, says('Escape leaves the field'));
    }
  } else if (start === ITSELF) {
    // Keys pressed by habit.
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.waitForTimeout(100);
    assert.ok(await title.isVisible(), says('it is still there'));
  }
  assert.deepEqual(await asked(view), before, says('nothing was asked for'));

  await page.keyboard.press('Escape');
  await title.waitFor({ state: 'detached' });
  await eventually(() => focused(view), back, says('the focus is back'));
  if (back === 'the message box') {
    assert.equal(await view.composer.innerText(), DRAFT, says('the draft is as it was'));
    await page.keyboard.type('!');
    await eventually(() => view.composer.innerText(), `${DRAFT}!`, says('writing goes on'));
  }
};

/** Runs `worked` on each of the dialogs, one after another. */
const eachOf = (view, dialogs) =>
  Object.entries(dialogs).reduce(
    (done, [name, dialog]) => done.then(() => worked(view, name, dialog)),
    Promise.resolve()
  );

/** Shorter than the pause at which a dialog that opened by itself takes the focus. */
const NO_PAUSE_MS = 800;
/**
 * Types in the message box, which is empty, as `run` says, with no pause that
 * a person would make: a key goes out whether or not the one before was
 * answered. A slow machine can be late with one all the same. That is a pause,
 * and it is all done once more. Where the page is made to stand still,
 * Playwright's Firefox makes the keys only as it goes on.
 */
const withoutPause = async (view, goToBox, run, standsStill = false) => {
  const { page } = view;
  for (let round = 1; round <= 8; round += 1) {
    await view.world('verify', false);
    await page.locator('[data-phase="requested"]').waitFor({ state: 'detached' });
    await goToBox(view);
    await eventually(() => focused(view), 'the message box');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    let last;
    let longest = 0;
    const answered = [];
    // A slow browser can make a key long after it was sent.
    await page.evaluate(() => {
      const kept = /** @type {{ keysMadeAt?: number[] }} */ (/** @type {unknown} */ (window));
      if (!kept.keysMadeAt)
        window.addEventListener('keydown', (key) => kept.keysMadeAt?.push(key.timeStamp), true);
      kept.keysMadeAt = [];
    });
    await run(async (keys) => {
      for (const key of keys) {
        const now = Date.now();
        longest = Math.max(longest, now - (last ?? now));
        last = now;
        answered.push(page.keyboard.press(key === ' ' ? 'Space' : key));
        await page.waitForTimeout(60);
      }
    });
    await Promise.all(answered);
    const madeAt = standsStill ? [] : await page.evaluate(() => Reflect.get(window, 'keysMadeAt'));
    longest = Math.max(longest, ...madeAt.slice(1).map((at, index) => at - madeAt[index]));
    if (longest < NO_PAUSE_MS) return;
    console.log(`     typed once more, after a pause of ${Math.round(longest)} ms`);
  }
  throw new Error('This machine is too slow to type without a pause');
};

/** Presses an item of the menu in the room's header. */
const fromHeader = (view, item) => async () => {
  await view.button('More options').first().click();
  await view.choose(item);
};

await mainViewSuite((check) => {
  check(
    "a message's dialogs take the keys",
    { at, settings: { developerTools: true } },
    async (view) => {
      await view.world('patch', HARBOR, '$pier', { receipts: [{ userId: BRAM, ts: 0 }] });
      await view.message(PIER).waitFor();
      await eachOf(view, {
        Delete: {
          open: () => view.act(PIER, 'Delete'),
          shows: 'Delete Message',
          start: 'field: Reason (optional)',
        },
        Report: {
          open: () => view.act(TIDES, 'Report'),
          shows: 'Report Message',
          start: 'field: Reason',
        },
        'Read Receipts': {
          open: () => view.act(PIER, 'Read Receipts'),
          shows: 'Seen by',
          start: ITSELF,
        },
        'View Reactions': {
          open: () => view.act(TIDES, 'View Reactions'),
          shows: 'Reacted with :thumbsup:',
          start: ITSELF,
        },
        'View Source': {
          open: () => view.act(TIDES, 'View Source'),
          shows: 'Source Code',
          start: ITSELF,
        },
        'who has read': {
          open: () =>
            view
              .button('Show users following the conversation')
              .focus()
              .then(() => view.page.keyboard.press('Enter')),
          shows: 'Seen by',
          start: ITSELF,
          back: 'button: Show users following the conversation',
        },
      });
    }
  );

  check('text typed at once after Delete stays in its dialog', { at }, async (view) => {
    const { page, over } = view;
    await view.composer.click();
    await view.act(TIDES, 'Delete');
    await page.keyboard.type('Wrong day');
    const reason = over.getByRole('textbox', { name: 'Reason (optional)' });
    await eventually(() => focused(view), 'field: Reason (optional)');
    // On a slow page keys come before the dialog is there, and go where the
    // user was: none is lost, and none is sent.
    await eventually(async () => {
      const words = (await view.composer.innerText()) + (await reason.inputValue());
      return words.replace(/\s/g, '');
    }, 'Wrongday');
    // Typed, as an answer before the dialog is drawn counts only from who typed in it.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Wrong day');
    // Enter gives the main answer.
    await page.keyboard.press('Enter');
    await view.sees(view.message('This message has been deleted. Wrong day'));
    assert.deepEqual(await view.asked('timeline.send'), []);
    await eventually(() => focused(view), 'the message box');
  });

  check("the header's dialogs take the keys", { at }, async (view) => {
    await view.message(PIER).waitFor();
    await eachOf(view, {
      Invite: {
        open: fromHeader(view, 'Invite'),
        shows: 'Invite people',
        start: 'field: Invite to Harbor Plans',
        empties: true,
      },
      'Jump to Time': {
        open: fromHeader(view, 'Jump to Time'),
        shows: 'Jump to Time',
        start: 'button: Open Timeline',
      },
      'Leave Room': {
        open: fromHeader(view, 'Leave Room'),
        shows: 'Leave Harbor Plans?',
        start: ITSELF,
      },
      topic: {
        open: () => view.button('Repairs before the summer season').click(),
        shows: 'Repairs before the summer season',
        start: ITSELF,
      },
      poll: {
        open: () => view.button('Poll').click(),
        shows: 'Create poll',
        start: 'field: Question',
      },
      'Find a room': {
        open: () => view.page.keyboard.press('ControlOrMeta+k'),
        shows: 'Harbor Plans',
        start: 'field: Search rooms, direct chats and spaces by name',
        search: true,
      },
    });
  });

  check("a question on a person's card keeps what is typed", { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type(DRAFT);
    await view.button('Ada Quill').last().click();
    await over.getByRole('button', { name: 'More about Ada Quill' }).click();
    await page.getByRole('menuitem', { name: 'Report…' }).click();
    const reason = over.getByRole('textbox', { name: 'Reason' });
    await reason.waitFor();
    await eventually(() => focused(view), 'field: Reason');
    const before = await asked(view);
    await page.keyboard.type('xyz');
    // One Escape never throws away what was typed: it only leaves the field.
    await page.keyboard.press('Escape');
    await eventually(() => focused(view), ITSELF);
    assert.equal(await reason.inputValue(), 'xyz');
    await page.keyboard.press('Escape');
    await over.getByTestId('user-profile').waitFor({ state: 'detached' });
    assert.deepEqual(await asked(view), before);
    await eventually(() => focused(view), 'the message box');
    assert.equal(await view.composer.innerText(), DRAFT);
  });

  check('dialogs in the settings lead back to them', { at }, async (view) => {
    const { page } = view;
    const settings = settingsOf(page);
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type(DRAFT);
    await view.button('Settings').click();
    await settings.waitFor();
    await eventually(
      () => settings.evaluate((area) => area.contains(document.activeElement)),
      true,
      'the settings take the focus'
    );
    await worked(view, 'Log out', {
      open: () => settings.getByRole('button', { name: 'Log out', exact: true }).first().click(),
      shows: 'Log out of this account?',
      start: ITSELF,
      back: CLICKED ?? 'button: Log out',
    });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'the message box');
    assert.equal(await view.composer.innerText(), DRAFT);
  });

  check('dialogs that change a room for good are never answered by habit', { at }, async (view) => {
    const { page } = view;
    const settings = settingsOf(page);
    await view.message(PIER).waitFor();
    await fromHeader(view, 'Room Settings')();
    await openPage(page, 'Access', undefined);
    await worked(view, 'Encryption', {
      open: () => settings.getByRole('switch', { name: 'Encryption' }).click(),
      shows: 'Turn on encryption?',
      start: ITSELF,
      back: CLICKED ?? 'button: Encryption',
    });
    await openPage(page, 'Advanced', undefined);
    await worked(view, 'Upgrade', {
      open: () => settings.getByRole('button', { name: 'Upgrade this room' }).click(),
      shows: 'Upgrade this room?',
      start: ITSELF,
      back: CLICKED ?? 'button: Upgrade this room',
    });
    assert.equal(await settings.count(), 1);
  });

  // A dialog takes its first focus a moment after it opened, which on a slow
  // page can be after the user has begun.
  check(
    'who left the field of a dialog is not put back as it starts late',
    { at },
    async (view) => {
      const { page, over } = view;
      await view.message(PIER).waitFor();
      await view.button('Add a room').click();
      await over.getByRole('button', { name: 'Join with an address', exact: true }).waitFor();
      await page.evaluate(() => {
        const held = [];
        const { setTimeout } = window;
        window.addEventListener(
          'focusin',
          ({ target }) => {
            if (!(target instanceof HTMLInputElement) || Reflect.has(window, 'startNow')) return;
            Reflect.set(window, 'startNow', () => held.splice(0).forEach((run) => run()));
            Reflect.set(window, 'setTimeout', (run, ms, ...given) => {
              if (ms) return setTimeout(run, ms, ...given);
              return held.push(() => run(...given));
            });
          },
          true
        );
      });
      await view.choose('Join with an address');
      await eventually(() => focused(view), 'field: Address');
      await page.keyboard.type('xyz');
      await page.keyboard.press('Escape');
      await eventually(() => focused(view), ITSELF, 'Escape leaves the field');
      await page.evaluate(() => Reflect.get(window, 'startNow')());
      assert.equal(await focused(view), ITSELF, 'and it stays left');
      await page.keyboard.press('Escape');
      await over.getByText('Join with Address', { exact: true }).waitFor({ state: 'detached' });
    }
  );

  check('dialogs to join, make and add rooms start at their field', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await worked(view, 'Join with Address', {
      open: async () => {
        await view.button('Add a room').click();
        await view.choose('Join with an address');
      },
      shows: 'Join with Address',
      start: 'field: Address',
    });
    await page
      .getByRole('button', { name: /^Makers Guild/ })
      .first()
      .click();
    await view.link('Browse Rooms').click();
    const add = (item) => async () => {
      await view.button('Add to Makers Guild').click();
      await page.getByRole('menuitem', { name: item, exact: true }).click();
    };
    const back = 'button: Add to Makers Guild';
    await worked(view, 'New room', {
      open: add('New room'),
      shows: 'Create a room',
      start: 'field: Name',
      back,
    });
    await worked(view, 'Existing room', {
      open: add('Existing room'),
      shows: 'Add Existing',
      start: 'field: Search',
      back,
    });
    await worked(view, 'New space', {
      open: add('New space'),
      shows: 'Create a space',
      start: 'field: Name',
      back,
    });
  });

  check('a room not added to a space is told after the box is closed', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    await page
      .getByRole('button', { name: /^Makers Guild/ })
      .first()
      .click();
    await view.link('Browse Rooms').click();
    await view.button('Add to Makers Guild').click();
    await page.getByRole('menuitem', { name: 'Existing room', exact: true }).click();
    await over.getByRole('button', { name: /Garden Club$/ }).click();
    await over.getByRole('button', { name: /Trail Notes$/ }).click();
    await view.world('hold', 'room.setState');
    const refusal = { message: 'The homeserver is away' };
    await view.world('fail', 'room.setState', refusal);
    await over.getByRole('button', { name: 'Apply Changes' }).click();
    await over.getByRole('button', { name: 'Close' }).click();
    await over.getByText('Add Existing').waitFor({ state: 'detached' });
    await view.world('release', 'room.setState');
    await page.getByText('Not added to Makers Guild: Garden Club.').last().waitFor();
    await page.getByRole('button', { name: 'Retry' }).click();
    await eventually(async () => (await view.asked('room.setState')).length, 3);
    await page.waitForTimeout(200);
    assert.equal(await page.getByText('Not added').count(), 0);
  });

  check('a dialog that opens by itself gives no answer', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type('Dear a');
    await view.world('change', HARBOR, { encrypted: true });
    await over.getByText('Show link previews here?').waitFor();
    await eventually(() => focused(view), ITSELF);
    await page.keyboard.type('ll ');
    await page.keyboard.press('Enter');
    await over.getByText('Show link previews here?').waitFor();
    assert.equal(await view.composer.innerText(), 'Dear a');
    assert.deepEqual(await view.asked('timeline.send'), []);
    await page.keyboard.press('Escape');
    await over.getByText('Show link previews here?').waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'the message box');
  });

  // The dialog that asks to verify another device opens by itself, while
  // somebody writes.
  // Each engine under a name of its own: the editor goes by it.
  const apple = process.env.MAIN_VIEW_TEST_BROWSER === 'webkit';
  const safari = (device) =>
    `Mozilla/5.0 (${device} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1`;
  const TABLET = apple
    ? safari('iPad; CPU OS 18_0')
    : 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const SCREENS = {
    desktop: {},
    'narrow window': { screen: NARROW },
    phone: {
      phone: true,
      screen: apple ? { userAgent: safari('iPhone; CPU iPhone OS 18_0') } : {},
    },
    tablet: {
      phone: true,
      screen: { viewport: { width: 820, height: 1180 }, userAgent: TABLET },
    },
    'wide tablet': {
      phone: true,
      screen: { viewport: { width: 1180, height: 820 }, userAgent: TABLET },
    },
  };
  for (const [name, options] of Object.entries(SCREENS)) {
    check(
      `writing goes on after a dialog that opened by itself: ${name}`,
      { at, ...options },
      async (view) => {
        const { page } = view;
        const press = (target) => (options.phone ? target.tap() : target.click());
        const verification = page.locator('[data-phase="requested"]');
        await view.message(PIER).waitFor();
        await press(view.composer);
        await page.keyboard.type('Dear a');
        // In the middle of what is written.
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');

        await view.world('verify', true);
        await verification.waitFor();
        await eventually(() => focused(view), ITSELF, 'no button of it has the focus');
        await page.keyboard.type('x ');
        await page.keyboard.press('Enter');
        await page.waitForTimeout(100);
        assert.ok(await verification.isVisible(), 'no key answers it');
        assert.deepEqual(
          (await view.page.evaluate(() => window.mockBackend.calls()))
            .map(({ method }) => method)
            .filter((method) => /^verification\./.test(method)),
          []
        );
        assert.deepEqual(await view.asked('timeline.send'), []);

        // The other device gives up.
        await view.world('verify', false);
        await verification.waitFor({ state: 'detached' });
        await eventually(() => focused(view), 'the message box');
        await page.keyboard.type('!');
        await eventually(() => view.composer.innerText(), 'Dear! a', 'where the caret was');
      }
    );
  }

  // Nothing typed as it opens is lost: the field keeps the focus until the
  // user pauses, also under the page that it is on the phone.
  for (const [name, options] of Object.entries(SCREENS)) {
    const goToBox = (view) => (options.phone ? view.composer.tap() : view.composer.click());
    check(
      `what is typed as a request to verify opens is all there: ${name}`,
      { at, ...options },
      async (view) => {
        const { page } = view;
        const verification = page.locator('[data-phase="requested"]');
        const answers = async () =>
          (await page.evaluate(() => window.mockBackend.calls()))
            .map(({ method }) => method)
            .filter((method) => /^verification\./.test(method));
        const wrote = (words) => eventually(() => view.composer.innerText(), words, 'the words');
        await view.message(PIER).waitFor();
        await withoutPause(view, goToBox, async (type) => {
          await type('Dear a');
          await view.world('verify', true);
          await type('ll of you at the harbor');
        });
        assert.ok(await verification.isVisible(), 'it is shown at once');
        await wrote('Dear all of you at the harbor');
        await eventually(() => focused(view), ITSELF, 'at the first pause it has the focus');
        await page.keyboard.type('x ');
        await page.keyboard.press('Enter');
        assert.ok(await verification.isVisible(), 'no key answers it');
        assert.deepEqual(await answers(), []);
        await wrote('Dear all of you at the harbor');

        await view.world('verify', false);
        await verification.waitFor({ state: 'detached' });
        await eventually(() => focused(view), 'the message box');
        await page.keyboard.type('!');
        await wrote('Dear all of you at the harbor!');

        // Asked again: Escape is for the dialog, not for the field.
        await withoutPause(view, goToBox, async (type) => {
          await type('Dear');
          await view.world('verify', true);
          await verification.waitFor();
          await type('!');
          await type(['Escape']);
        });
        await eventually(() => focused(view), ITSELF);
        assert.ok(await verification.isVisible());
        await wrote('Dear!');
      }
    );

    // What is typed then is told only once the page goes on, and a timer that
    // is due can come first.
    for (const [when, opensAfter] of [
      ['under a request to verify', false],
      ['as a request to verify comes', true],
    ]) {
      check(
        `what is typed while the page stands still ${when} is all there: ${name}`,
        { at, ...options },
        async (view) => {
          const { page } = view;
          const verification = page.locator('[data-phase="requested"]');
          await view.message(PIER).waitFor();
          await withoutPause(
            view,
            goToBox,
            async (type) => {
              await type('Dear');
              if (!opensAfter) {
                await view.world('verify', true);
                await verification.waitFor();
              }
              await page.evaluate((opens) => {
                const standStill = ({ key }) => {
                  if (key !== ' ') return;
                  window.removeEventListener('keyup', standStill);
                  setTimeout(() => {
                    const until = performance.now() + 1500;
                    while (performance.now() < until);
                    if (opens) /** @type {any} */ (window).world.verify(true);
                  }, 30);
                };
                window.addEventListener('keyup', standStill);
              }, opensAfter);
              await type(' ');
              await page.waitForTimeout(300);
              await type('all');
            },
            true
          );
          await verification.waitFor();
          await eventually(() => view.composer.innerText(), 'Dear all', 'the words');
          await eventually(() => focused(view), ITSELF, 'at the first pause it has the focus');
        }
      );
    }
  }

  // A machine under load tells the page of keys long after they were made. To
  // the page that was a pause, and the dialog has the focus.
  check('what was typed before a dialog took the focus is not lost', { at }, async (view) => {
    const { page } = view;
    const verification = page.locator('[data-phase="requested"]');
    const now = () => page.evaluate(() => performance.now());
    /** The next keys, all or so many, say that they were made then. */
    const madeAt = (time, keys = Infinity) =>
      page.evaluate(
        ([made, count]) => {
          const own = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, 'timeStamp');
          if (own) Reflect.deleteProperty(KeyboardEvent.prototype, 'timeStamp');
          if (made === undefined) return;
          const told = Object.getOwnPropertyDescriptor(Event.prototype, 'timeStamp');
          const pressed = new Set();
          Object.defineProperty(KeyboardEvent.prototype, 'timeStamp', {
            configurable: true,
            get() {
              if (this.type === 'keydown') pressed.add(this);
              return pressed.size > count ? told?.get?.call(this) : made;
            },
          });
        },
        [time, keys]
      );
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type('Dear a');
    let before = await now();
    await view.world('verify', true);
    await verification.waitFor();
    await eventually(() => focused(view), ITSELF, 'at the pause it has the focus');
    // In one go: nothing asked in between makes a pause of its own.
    await madeAt(before, 'll of'.length);
    await page.keyboard.type('ll of you');
    before = await now();
    await madeAt();
    await eventually(() => view.composer.innerText(), 'Dear all of you', 'late keys, then others');
    await eventually(() => focused(view), ITSELF, 'at the next pause it has the focus again');
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    assert.ok(await verification.isVisible(), 'no key answers it');
    assert.equal(await view.composer.innerText(), 'Dear all of you', 'made for the dialog');
    assert.deepEqual(await view.asked('timeline.send'), []);
    // Escape made then asked for no more than the focus.
    await madeAt(before);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.ok(await verification.isVisible(), 'a late Escape does not close it');
    await madeAt();
    await view.world('verify', false);
    await verification.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'the message box');
  });

  check('a press answers a request to verify also while writing', { at }, async (view) => {
    const { page } = view;
    const verification = page.locator('[data-phase="requested"]');
    await view.message(PIER).waitFor();
    await withoutPause(
      view,
      () => view.composer.click(),
      async (type) => {
        await type('Dear a');
        await view.world('verify', true);
        await verification.waitFor();
        await type('ll');
      }
    );
    await verification.getByRole('button', { name: 'Close' }).click();
    await verification.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'the message box');
    assert.equal(await view.composer.innerText(), 'Dear all');
  });

  check('a question that can wait opens once nobody types', { at }, async (view) => {
    const { page, over } = view;
    const question = over.getByText('Show link previews here?');
    const compose = (type) =>
      view.composer.evaluate((box, name) => {
        box.dispatchEvent(new CompositionEvent(name, { bubbles: true }));
      }, type);
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type('Dear a');
    await view.world('change', HARBOR, { encrypted: true });
    // Longer than the pause it waits for, a letter now and then.
    await page.keyboard.type('ll of you', { delay: 500 });
    assert.equal(await question.count(), 0);
    assert.equal(await view.composer.innerText(), 'Dear all of you');
    // A word being composed has no keys for a while.
    await compose('compositionstart');
    await page.waitForTimeout(4000);
    assert.equal(await question.count(), 0);
    await compose('compositionend');
    await question.waitFor();
    assert.equal(await view.composer.innerText(), 'Dear all of you');
  });

  // A busy browser draws late, and a closed menu gives the focus back only as
  // the page is drawn: the dialog it opened comes before that.
  const menus = {
    message: {
      at: `[data-item-id="$tides"]`,
      menu: 'Message options',
      items: {
        'View Reactions': 'Reacted with',
        'Read Receipts': 'Seen by',
        Delete: 'Delete Message',
        Report: 'Report Message',
      },
    },
    header: {
      at: 'button[aria-label="More options"]',
      items: {
        'Jump to Time': 'Jump to Time',
        'Leave Room': 'Leave Harbor Plans?',
        'Room Settings': undefined,
      },
    },
    room: {
      at: `[data-room-list] [data-room-id="${HARBOR}"] a[href]`,
      byKey: true,
      items: { Invite: 'Invite people', 'Leave Room': 'Leave Harbor Plans?' },
    },
  };
  Object.entries(menus).forEach(([name, { at: place, menu, byKey, items }]) =>
    check(`a dialog opened from a menu gives the focus back: ${name}`, { at }, async (view) => {
      const { page, over } = view;
      const { keyboard } = page;
      const opener = page.locator(place).first();
      const isOn = (locator) => locator.evaluate((one) => one === document.activeElement);
      await view.sees(view.message(TIDES));
      const late = (ms) =>
        page.evaluate((by) => {
          const own = /** @type {any} */ (window);
          own.onTime ??= window.requestAnimationFrame.bind(window);
          own.requestAnimationFrame = by
            ? (run) => window.setTimeout(() => own.onTime(run), by)
            : own.onTime;
        }, ms);
      const through = async (item, title, by) => {
        const says = (what) => `${item}, ${by ? 'late' : 'at once'}: ${what}`;
        await opener.focus();
        for (let step = 0; menu && step < 14; step += 1) {
          if ((await focused(view)) === `button: ${menu}`) break;
          await keyboard.press(TAB);
        }
        if (byKey) await view.menuByKey();
        else await keyboard.press('Enter');
        const entry = over.getByRole('button', { name: item, exact: true });
        await entry.waitFor();
        for (let step = 0; step < 20 && !(await isOn(entry)); step += 1) {
          await keyboard.press('ArrowDown');
        }
        await late(by);
        await keyboard.press('Enter');
        const shown = title ? over.getByText(title).first() : settingsOf(page);
        await shown.waitFor();
        await late(0);
        await page.waitForTimeout(by);
        await keyboard.press('Escape');
        await shown.waitFor({ state: 'detached' });
        // The list's menu stays open under its dialogs.
        if ((await entry.count()) > 0) {
          await eventually(() => isOn(entry), true, says('the focus is in the menu'));
          await keyboard.press('Escape');
        }
        await eventually(() => isOn(opener), true, says('the focus is back'));
      };
      for (const [item, title] of Object.entries(items)) {
        await through(item, title, 0);
        await through(item, title, 500);
      }
    })
  );

  for (const name of ['desktop', 'narrow window']) {
    check(
      `writing goes on after a dialog that a press opened: ${name}`,
      { at, ...SCREENS[name] },
      async (view) => {
        const { page } = view;
        const question = page.getByTestId('leave-prompt').getByText('Leave Harbor Plans?');
        await view.message(PIER).waitFor();
        await view.composer.click();
        await page.keyboard.type('Dear a');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await view.button('More options').first().click();
        await page.getByRole('button', { name: 'Leave Room', exact: true }).click();
        await question.waitFor();
        await eventually(() => focused(view), ITSELF);
        await page.keyboard.press('Enter');
        await page.keyboard.press('Escape');
        await question.waitFor({ state: 'detached' });
        await eventually(() => focused(view), 'the message box');
        await page.keyboard.type('!');
        await eventually(() => view.composer.innerText(), 'Dear! a', 'where the caret was');
        assert.deepEqual(await view.asked('room.leave'), []);
      }
    );
  }

  check(
    "a tablet's keyboard finds a room from the message box",
    { at, ...SCREENS.tablet },
    async (view) => {
      const { page, over } = view;
      await view.message(PIER).waitFor();
      await view.composer.tap();
      await page.keyboard.type(DRAFT);
      await page.keyboard.press('ControlOrMeta+k');
      await over.getByRole('textbox').waitFor();
      await eventually(() => focused(view), 'field: Search rooms, direct chats and spaces by name');
      await page.keyboard.type('Attic');
      await eventually(async () => (await view.offered())[0]?.startsWith('Attic'), true);
      await page.keyboard.press('Enter');
      await eventually(() => view.title.innerText(), 'Attic');
      assert.deepEqual(await view.asked('timeline.send'), []);
    }
  );

  check(
    "a tablet's keyboard finds whom to invite at once",
    { at, ...SCREENS['wide tablet'] },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await view.button('More options').first().tap();
      await page.getByRole('button', { name: 'Invite', exact: true }).tap();
      await page.getByRole('combobox', { name: 'Invite to Harbor Plans' }).waitFor();
      await eventually(() => focused(view), 'field: Invite to Harbor Plans');
      await page.keyboard.type('Cleo');
      assert.equal(await page.getByRole('combobox').inputValue(), 'Cleo');
    }
  );

  check('another field than the message box gets the focus back too', { at }, async (view) => {
    const { page } = view;
    const verification = page.locator('[data-phase="requested"]');
    const field = page.getByRole('textbox', { name: 'Search messages' });
    await view.message(PIER).waitFor();
    await view.composer.click();
    await field.click();
    await page.keyboard.type('tide');
    await page.keyboard.press('ArrowLeft');
    await view.world('verify', true);
    await verification.waitFor();
    await eventually(() => focused(view), ITSELF);
    await view.world('verify', false);
    await verification.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'field: Search messages');
    await page.keyboard.type('!');
    assert.equal(await field.inputValue(), 'tid!e');
  });

  check('in a narrow window the same dialogs do the same', { at, screen: NARROW }, async (view) => {
    const { page } = view;
    const sheet = page.getByRole('dialog');
    await view.message(PIER).waitFor();
    await view.composer.click();
    await page.keyboard.type(DRAFT);
    await view.message(TIDES).click({ button: 'right' });
    await sheet.getByRole('button', { name: 'Delete', exact: true }).click();
    // The sheet has the dialog's name, and shows it.
    const asks = page.getByRole('dialog', { name: 'Delete Message', exact: true });
    await asks.getByText('Delete Message').last().waitFor();
    await eventually(() => focused(view), 'field: Reason (optional)');
    await page.keyboard.type('xyz');
    assert.equal(await page.locator(':focus').inputValue(), 'xyz');
    assert.equal(await view.composer.innerText(), DRAFT);
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'the message box');
    await view.button('More options').first().click();
    await sheet.getByRole('button', { name: 'Leave Room', exact: true }).click();
    await sheet.getByText('Leave Harbor Plans?').last().waitFor();
    await eventually(() => focused(view), ITSELF);
    await page.keyboard.type('xyz');
    await page.keyboard.press('Enter');
    assert.deepEqual(await view.asked('room.leave'), []);
    assert.equal(await view.composer.innerText(), DRAFT);
  });

  check('on touch no dialog raises the keyboard', { at, phone: true }, async (view) => {
    const { page } = view;
    const sheet = page.getByRole('dialog');
    await view.message(PIER).waitFor();
    const more = view.button('More options');
    await more.tap();
    await sheet.getByRole('button', { name: 'Invite', exact: true }).tap();
    await sheet.getByRole('combobox', { name: 'Invite to Harbor Plans' }).waitFor();
    await page.waitForTimeout(300);
    assert.doesNotMatch(await focused(view), /^field|message box/);
    await page.goBack();
    await sheet.waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
    assert.notEqual(await focused(view), 'the message box');
  });

  const answered = async (view) => {
    const asked = await Promise.all(
      ['timeline.redact', 'room.leave', 'accounts.remove', 'raw.request'].map((method) =>
        view.asked(method)
      )
    );
    // The page asks for other things by itself.
    return asked.flat().filter(({ path }) => !path || path.includes('/report/')).length;
  };
  const inOver = (view, name) => view.over.getByRole('button', { name, exact: true }).last();
  // `answer` is the button of the dialog that acts for good.
  Object.entries({
    Delete: { open: (view) => view.openMenu(TIDES), shows: 'Delete Message', field: true },
    'Leave Room': {
      open: (view) => view.button('More options').first().click(),
      shows: 'Leave Harbor Plans?',
      answer: 'Leave',
    },
    'Log out': {
      settings: true,
      shows: 'Log out of this account?',
      answer: 'Log Out',
    },
  }).forEach(([item, { open, settings, shows, answer = item, field }]) =>
    check(`the press that opens it never answers: ${item}`, { at }, async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      if (settings) await view.button('Settings').click();
      const opener = settings
        ? settingsOf(page).getByRole('button', { name: item, exact: true }).first()
        : inOver(view, item);
      const question = page.getByText(shows).first();
      const close = async () => {
        await page.keyboard.press('Escape');
        // The first one only leaves the field for the reason.
        if (field) await page.keyboard.press('Escape');
        await question.waitFor({ state: 'detached' });
      };
      const before = await answered(view);
      // Where its answer stands, and then a press there at once.
      await open?.(view);
      await opener.click();
      await question.waitFor();
      const place = await placeOf(inOver(view, answer));
      await close();
      await open?.(view);
      await pressTwice(page, opener, { under: [shows, place], still: ['*', shows] });
      assert.equal(await answered(view), before, 'not answered');
      await question.waitFor();
      await close();

      // Enter in the field for the reason gives the main answer, but not by itself.
      if (field) {
        await open(view);
        await enterTwice(page, opener);
        assert.equal(await answered(view), before, 'not answered with Enter');
        await question.waitFor();
        await close();
      }

      // One that is meant answers; the page's world has no account to remove.
      if (settings) return;
      await open(view);
      await opener.click();
      await question.waitFor();
      await inOver(view, answer).click();
      await eventually(() => answered(view), before + 1);
    })
  );
});
