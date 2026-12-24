// What was begun before the window came to another layout and ends after it, in
// the whole app on the mock backend: a notification clicked, another account
// opened and a room created then still lead to their page, and Back from it.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const WREN = '@wren:example.org';
const QUIZ = {
  roomId: '!quiz:example.org',
  name: 'Quiz night',
  membership: 'invited',
  inviter: { userId: '@ada:example.org', displayName: 'Ada Quill' },
};

const PHONE = { width: 390, height: 780 };
const TABLET = { width: 1000, height: 780 };
const WIDE = { width: 1280, height: 800 };
const WAYS = {
  'in the same layout': [],
  'at a phone’s width': [PHONE],
  'at a tablet’s width': [TABLET],
  'at a phone’s width and back': [PHONE, WIDE],
  'at a tablet’s, then a phone’s width': [TABLET, PHONE],
};

/** Brings the window to each size in turn, each drawn before the next. */
const resize = async ({ page }, sizes) => {
  for (const size of sizes) {
    await page.setViewportSize(size);
    await page.waitForTimeout(500);
  }
};
const path = ({ page }) => new URL(page.url()).hash.slice(1).split('?')[0];
const home = (view, name) =>
  view.page.getByTestId('home-tab').and(view.page.getByLabel(`${name}: Home`));

/** The page's notifications are kept, not shown. */
const keeping = {
  before: ({ page }) =>
    page.addInitScript(() => {
      class KeptNotification {
        static permission = 'granted';

        constructor() {
          Reflect.set(window, 'lastTold', this);
        }

        close = () => undefined;
      }
      Reflect.set(window, 'Notification', KeptNotification);
    }),
};

await mainViewSuite((check) => {
  Object.entries(WAYS).forEach(([where, sizes]) => {
    check(`a notification clicked ${where} opens its page`, keeping, async (view) => {
      const { page } = view;
      await page.getByTestId('home-invites').waitFor();
      await view.world('addRoom', QUIZ);
      await eventually(() => page.evaluate(() => 'lastTold' in window), true, 'told');
      await resize(view, sizes);
      const before = path(view);
      await page.evaluate(() => Reflect.get(window, 'lastTold').onclick());
      await page.locator(`[data-invite="${QUIZ.roomId}"]`).waitFor();
      assert.equal(path(view), '/home/invites/');
      await page.goBack();
      await page.getByTestId('inbox-invites').waitFor({ state: 'detached' });
      assert.equal(path(view), before);
    });

    check(
      `an account that is ready ${where} opens`,
      { start: { secondAccount: true } },
      async (view) => {
        const { page } = view;
        await view.row('Attic').waitFor();
        await view.world('setAccountPhase', WREN, 'restoring');
        await page.getByTestId('account-home').and(page.getByLabel('Wren Vale: Home')).click();
        await resize(view, sizes);
        assert.equal(await home(view, 'Wren Vale').count(), 0, 'it is not ready yet');
        await view.world('setAccountPhase', WREN, 'ready');
        await home(view, 'Wren Vale').waitFor({ state: 'attached' });
        await view.row('Attic').waitFor();
        await page.goBack();
        await home(view, 'Wren Vale').waitFor({ state: 'detached' });
        await view.row('Attic').waitFor();
      }
    );

    check(`a room that is made ${where} opens`, {}, async (view) => {
      const { page } = view;
      await view.row('Attic').waitFor();
      const before = path(view);
      await view.button('Add a room').click();
      await view.choose('Create Room');
      const box = page.locator('form[data-create]');
      await box.getByLabel('Name', { exact: true }).fill('Paper Boats');
      await view.world('hold', 'room.create');
      await box.locator('button[type=submit]').click();
      await eventually(async () => (await view.asked('room.create')).length, 1, 'asked for');
      await resize(view, sizes);
      // It still says which, and that it is on its way.
      assert.equal(await box.getByLabel('Name', { exact: true }).inputValue(), 'Paper Boats');
      assert.equal(await box.getByLabel('Name', { exact: true }).isDisabled(), true);
      await view.world('release', 'room.create');
      await eventually(() => view.title.innerText(), 'Paper Boats');
      await box.waitFor({ state: 'detached' });
      assert.equal((await view.asked('room.create')).length, 1);
      await page.goBack();
      await view.title.waitFor({ state: 'detached' });
      assert.equal(path(view), before);
    });
  });

  // The pages of a space, as its address says, on a phone and in a wide window.
  const LIST = '/!guild:example.org';
  const LOBBY = `${LIST}/lobby`;
  const LOOMS = `${LIST}/!looms:example.org`;
  const HOME = '/home';
  const isAt = async (view, expected) => {
    const now = () => decodeURIComponent(path(view)).replace(/\/$/, '');
    await eventually(now, expected, 'the address');
    // Where it would be led on from there, it was.
    await view.page.waitForTimeout(400);
    assert.equal(now(), expected);
  };
  const steps = {
    back: async ({ page }) => page.goBack(),
    forward: async ({ page }) => page.goForward(),
    phone: (view) => resize(view, [PHONE]),
    turned: (view) => resize(view, [{ width: 844, height: 390 }]),
    tablet: (view) => resize(view, [TABLET]),
    wide: (view) => resize(view, [WIDE]),
    space: ({ page }) =>
      page
        .getByRole('button', { name: /^Makers Guild/ })
        .first()
        .click(),
    room: async (view) => {
      await view.row('Looms').first().click();
      await view.title.filter({ hasText: 'Looms' }).waitFor();
    },
  };
  const SMALL = { screen: { viewport: PHONE } };
  /** Each way is steps and the address after each. */
  const ways = [
    {
      name: 'a phone turned over a room of a space goes Back to the lobby, and on',
      options: SMALL,
      way: [
        ['space', LIST],
        ['room', LOOMS],
        ['turned', LOOMS],
        ['back', LOBBY],
        ['forward', LOOMS],
        ['back', LOBBY],
        ['back', HOME],
        ['forward', LOBBY],
        ['forward', LOOMS],
      ],
    },
    {
      name: 'a phone turned there and up again goes Back to the list, and on',
      options: SMALL,
      way: [
        ['space', LIST],
        ['room', LOOMS],
        ['turned', LOOMS],
        ['phone', LOOMS],
        ['back', LIST],
        ['forward', LOOMS],
        ['back', LIST],
        ['back', HOME],
      ],
    },
    {
      name: 'a phone turned up again on the lobby goes Back, and on',
      options: SMALL,
      way: [
        ['space', LIST],
        ['room', LOOMS],
        ['turned', LOOMS],
        ['back', LOBBY],
        ['phone', LOBBY],
        ['back', HOME],
        ['forward', LOBBY],
        ['forward', LOOMS],
      ],
    },
    {
      name: 'a phone turned at the list of a space goes Back from it once',
      options: SMALL,
      way: [
        ['space', LIST],
        ['turned', LOBBY],
        ['back', HOME],
        ['forward', LOBBY],
        ['phone', LOBBY],
        ['back', HOME],
      ],
    },
    {
      name: 'a wide window made narrow and wide again goes Back and Forward',
      options: {},
      way: [
        ['space', LOBBY],
        ['room', LOOMS],
        ['phone', LOOMS],
        ['wide', LOOMS],
        ['back', LOBBY],
        ['back', HOME],
        ['forward', LOBBY],
        ['forward', LOOMS],
      ],
    },
    {
      name: 'a space opened while the window was narrow is no trap for Back in a wide one',
      options: {},
      way: [
        ['phone', HOME],
        ['space', LIST],
        ['room', LOOMS],
        ['tablet', LOOMS],
        ['wide', LOOMS],
        ['back', LOBBY],
        ['back', HOME],
        ['forward', LOBBY],
      ],
    },
  ];
  ways.forEach(({ name, options, way }) => {
    check(name, options, async (view) => {
      await view.page.getByTestId('home-invites').waitFor({ state: 'attached' });
      for (const [step, address] of way) {
        await steps[step](view);
        try {
          await isAt(view, address);
        } catch (error) {
          error.message = `after ${step}: ${error.message}`;
          throw error;
        }
      }
    });
  });

  check(
    'the box opened over a phone’s list of a space stays as the window grows',
    { at: '/!guild:example.org/', screen: { viewport: PHONE } },
    async (view) => {
      const { page } = view;
      await page.getByTestId('create-tab').click();
      await page.getByText('Create Space', { exact: true }).click();
      const name = page.locator('form[data-create]').getByLabel('Name', { exact: true });
      await name.fill('Paper Boats');
      await view.world('hold', 'room.create');
      await page.locator('form[data-create] button[type=submit]').click();
      await eventually(async () => (await view.asked('room.create')).length, 1, 'asked for');
      await resize(view, [TABLET]);
      assert.match(decodeURIComponent(path(view)), /^\/!guild:example\.org\/lobby\/?$/);
      assert.equal(await name.inputValue(), 'Paper Boats');
      await view.world('release', 'room.create');
      await name.waitFor({ state: 'detached' });
      await eventually(() => /^\/!made/.test(decodeURIComponent(path(view))), true, 'it opens');
    }
  );
});
