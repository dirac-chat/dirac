// A tap on one of the Android app's notifications, in the whole app on the
// mock backend, which plays the Android app here: it opens the account it was
// for at the message, though another account is open and this one is ready only
// later, whatever the app itself does meanwhile. Who goes elsewhere meanwhile
// stays there. A notification that the page shows waits as long.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const WREN = '@wren:example.org';
const ATTIC = '!attic:example.org';
const LOOMS = '!looms:example.org';
const GUILD = '!guild:example.org';
const CRAFTS = '!crafts:example.org';

/**
 * What the app answers the page; the tap is kept until the page takes it, once.
 * `window.tapped` is one that comes while the app runs.
 */
const playAndroid = (tap) => {
  if (window !== window.top) return;
  let kept = tap;
  const answers = {
    'plugin:notifier|take_tap': () => {
      const taken = kept ? { tap: kept } : {};
      kept = undefined;
      return taken;
    },
    'plugin:notifier|state': () => ({ permission: 'granted', enabled: true, blocked: [] }),
    'plugin:notifier|downgraded_pushes': () => ({ count: 0, times: [] }),
    'plugin:connectivity|is_metered': () => ({ metered: false }),
  };
  Reflect.set(window, '__TAURI_INTERNALS__', {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    unregisterCallback: () => undefined,
    convertFileSrc: (path) => path,
    invoke: async (name) => answers[name]?.() ?? null,
  });
  window.tapped = (next) => {
    kept = next;
    document.dispatchEvent(new Event('visibilitychange'));
  };
};

const MESSAGE = { account: WREN, opens: 'room', roomId: ATTIC, eventId: '$survey' };
const taps =
  (tap) =>
  ({ page }) =>
    page.addInitScript(playAndroid, tap);
const tapNow = ({ page }) => page.evaluate((tap) => window.tapped(tap), MESSAGE);
const SCREENS = {
  'on a phone': {},
  'on a tablet': { viewport: { width: 1180, height: 820 } },
};
/** Its account is still being restored when the page takes the tap. */
const start = { start: { secondAccount: true }, world: [['setAccountPhase', WREN, 'restoring']] };
/** The spaces: one with Looms in it, or none. */
const spaceOfLooms = (roomId) => {
  const looms = { roomId: LOOMS, via: ['example.org'], order: 'a', suggested: false, ts: 0 };
  return [{ roomId, children: [looms] }];
};
const noSpaces = [...start.world, ['setSpaces', []]];
/** The Android app's question at the first start is answered: nothing lies over the page. */
const answered = { settings: { mediaAutoLoad: 'always', mediaAutoLoadDecided: true } };
const addressHas = ({ page }, part) =>
  page.waitForURL((url) => decodeURIComponent(url.hash).includes(part));

/** The notifications of the page, which the browser would show. */
const keepNotifications = () => {
  window.testNotifications = [];
  window.Notification = /** @type {any} */ (
    class {
      static permission = 'granted';

      constructor(title, options) {
        Object.assign(this, { title, ...options, close: () => undefined });
        window.testNotifications.push(this);
      }
    }
  );
};

const openAccount = ({ page }) =>
  page.locator('[data-testid="account-group"][data-active="true"]').getAttribute('data-account');
const opens = async (view) => {
  await eventually(() => openAccount(view), WREN, 'the account that is open');
  await eventually(() => view.title.innerText(), 'Attic', 'the room that is open');
};

await mainViewSuite((check) => {
  Object.entries(SCREENS).forEach(([size, screen]) => {
    const options = { ...start, phone: true, screen, before: taps(MESSAGE) };

    check(`a tap opens its account ${size}`, options, async (view) => {
      await view.page.waitForTimeout(1_000);
      assert.notEqual(await openAccount(view), WREN, 'it is not ready yet');
      await view.world('setAccountPhase', WREN, 'ready');
      await opens(view);
    });

    check(`a tap opens its account after a slow start ${size}`, options, async (view) => {
      await view.page.waitForTimeout(12_000);
      await view.world('setAccountPhase', WREN, 'ready');
      await opens(view);
    });

    check(`a tap opens its account over a dialog that comes ${size}`, options, async (view) => {
      await view.page.waitForTimeout(500);
      await view.world('verify', true);
      await view.page.locator('[data-phase="requested"]').waitFor();
      await view.world('setAccountPhase', WREN, 'ready');
      await eventually(() => openAccount(view), WREN, 'the account that is open');
    });

    // The room open last is in a space since: its address changes by itself.
    check(
      `a tap opens its account though the address changes ${size}`,
      { ...options, at: `/home/${LOOMS}/`, world: noSpaces },
      async (view) => {
        await eventually(() => view.title.innerText(), 'Looms', 'the room that is open');
        await view.world('setSpaces', spaceOfLooms(GUILD));
        await addressHas(view, GUILD);
        await view.world('setAccountPhase', WREN, 'ready');
        await opens(view);
      }
    );

    // It was opened as a room: on a tablet the space leads on to its lobby.
    check(
      `a tap opens its account though the room is a space ${size}`,
      {
        ...options,
        at: `/home/${GUILD}/`,
        world: [...noSpaces, ['change', GUILD, { isSpace: false }]],
      },
      async (view) => {
        await eventually(() => view.title.innerText(), 'Makers Guild', 'the room that is open');
        await view.world('change', GUILD, { isSpace: true });
        await addressHas(view, screen.viewport ? '/lobby' : `/${GUILD}/`);
        await view.page.waitForURL((url) => !url.hash.startsWith('#/home/'));
        await view.world('setAccountPhase', WREN, 'ready');
        await opens(view);
      }
    );

    check(
      `a tap between two changes of the address opens its account ${size}`,
      { ...options, before: taps(), at: `/home/${LOOMS}/`, world: noSpaces },
      async (view) => {
        await eventually(() => view.title.innerText(), 'Looms', 'the room that is open');
        await view.world('setSpaces', spaceOfLooms(GUILD));
        await addressHas(view, GUILD);
        await tapNow(view);
        await view.page.waitForTimeout(300);
        // The room is not where its address says: it leads on to where it is.
        await view.world('setSpaces', spaceOfLooms(CRAFTS));
        await addressHas(view, CRAFTS);
        await view.world('setAccountPhase', WREN, 'ready');
        await opens(view);
      }
    );

    const free = { ...options, ...answered };
    check(`who goes elsewhere and comes back stays there ${size}`, free, async (view) => {
      const { page } = view;
      const before = page.url();
      await view.row('Trail Notes').click();
      await eventually(() => view.title.innerText(), 'Trail Notes', 'the room that is open');
      await page.goBack();
      await page.waitForURL(before);
      await view.world('setAccountPhase', WREN, 'ready');
      await page.waitForTimeout(2_000);
      assert.notEqual(await openAccount(view), WREN, 'the account that is open');
      assert.equal(page.url(), before);
    });

    check(
      `the open room stays usable while a tap waits for its account ${size}`,
      { ...free, before: taps(), at: `/home/${LOOMS}/`, world: noSpaces },
      async (view) => {
        const { page, composer } = view;
        await eventually(() => view.title.innerText(), 'Looms', 'the room that is open');
        await composer.click();
        await tapNow(view);
        await page.waitForTimeout(300);
        await page.keyboard.type('Dear all');
        await eventually(() => composer.innerText(), 'Dear all', 'what was typed');
        await view.world('setAccountPhase', WREN, 'ready');
        await opens(view);
      }
    );
  });

  // Both accounts are invited: the page tells for each, and one is not open.
  const inBrowser = {
    start: start.start,
    before: ({ page }) => page.addInitScript(keepNotifications),
  };
  check('a notification of the page waits as long for its account', inBrowser, async (view) => {
    const { page } = view;
    await view.row('Trail Notes').waitFor();
    await page.waitForTimeout(500);
    const inviter = { userId: '@ada:example.org', displayName: 'Ada Quill' };
    const quiz = {
      roomId: '!quiz:example.org',
      name: 'Quiz night',
      membership: 'invited',
      inviter,
    };
    await view.world('addRoom', quiz);
    const place = `window.testNotifications.find((one) => one.tag.includes('${WREN}'))`;
    await page.waitForFunction(place);
    await view.world('setAccountPhase', WREN, 'restoring');
    await page.waitForTimeout(300);
    await page.evaluate(`${place}.onclick()`);
    await page.waitForTimeout(9_000);
    await view.world('setAccountPhase', WREN, 'ready');
    await eventually(() => openAccount(view), WREN, 'the account that is open');
  });
});
