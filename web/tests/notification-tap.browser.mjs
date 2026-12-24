// A tap on one of the Android app's notifications that starts the app, in the
// whole app on the mock backend, which plays the Android app here: it opens
// the account it was for at the message, whatever else the start does, though
// another account was open last.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const WREN = '@wren:example.org';
const ATTIC = '!attic:example.org';
const LOOMS = '!looms:example.org';
const GUILD = '!guild:example.org';

/** What the app answers the page; the tap is kept until the page takes it, once. */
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
};

const taps =
  (what) =>
  ({ page }) =>
    page.addInitScript(playAndroid, { account: WREN, opens: 'room', ...what });
const MESSAGE = { roomId: ATTIC, eventId: '$survey' };
const SCREENS = {
  'on a phone': {},
  'on a tablet': { viewport: { width: 1180, height: 820 } },
};
/** Its account is still being restored when the page takes the tap. */
const start = { start: { secondAccount: true }, world: [['setAccountPhase', WREN, 'restoring']] };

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
      { ...options, at: `/home/${LOOMS}/`, world: [...start.world, ['setSpaces', []]] },
      async (view) => {
        const { page } = view;
        await eventually(() => view.title.innerText(), 'Looms', 'the room that is open');
        const child = { roomId: LOOMS, via: ['example.org'], order: 'a', suggested: false, ts: 0 };
        await view.world('setSpaces', [{ roomId: GUILD, children: [child] }]);
        await page.waitForURL((url) => decodeURIComponent(url.hash).includes(GUILD));
        await view.world('setAccountPhase', WREN, 'ready');
        await opens(view);
      }
    );
  });
});
