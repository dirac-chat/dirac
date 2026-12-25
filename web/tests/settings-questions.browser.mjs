import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { PLACED_FILM, PLACED_PHOTO, tells } from './support/placedPicture.mjs';
import {
  eventually,
  openValues,
  sent,
  storedItem,
  storedSettings,
} from './support/settingsValues.mjs';

const origin = process.env.SETTINGS_VALUES_TEST_URL ?? 'http://127.0.0.1:8095';

// --- Finding the controls: all that knows how the questions are laid out. ---

const button = (page, name) => page.getByRole('button', { name, exact: true });

/** The questions of a first start, by their titles. */
const TITLES = {
  media: 'When should pictures and videos load automatically?',
  rooms: 'Which room notification settings should sync?',
  lists: 'Sync hidden media lists?',
  previews: 'Show link previews here?',
};
const title = (page, question) => page.getByText(TITLES[question], { exact: true });

/** The question about a large picture. */
const large = (page) => ({
  title: page.getByText('Compress this image?', { exact: true }),
  once: button(page, 'Compress this image only'),
  always: page.getByRole('button', {
    name: /^Automatically compress screenshots and drawings at .* MiB or more$/,
  }),
  notNow: button(page, 'Use the original this time'),
  never: button(page, 'Turn off compression for screenshots and drawings'),
  advanced: button(page, 'Advanced'),
  askAbove: page.getByRole('spinbutton').first(),
  automaticAbove: page.getByRole('spinbutton').nth(1),
});

// --- What the questions store and send. ---

const PREVIEWS = 'encUrlPreview@me:test';
const HIDDEN_MEDIA = 'chat.dirac.hidden_media';
const ROOM_NOTIFICATIONS = 'chat.dirac.room_notifications';

const browser = await openHarnessBrowser(process.env.SETTINGS_VALUES_TEST_BROWSER ?? 'msedge');
const open = (options) => openValues(browser, origin, { view: 'questions', ...options });

/** The page as the Android app shows it, where alone media is asked about. */
const ANDROID = {
  mobile: true,
  contextOptions: {
    userAgent:
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  },
  prepare: (context) =>
    context.addInitScript(() => {
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          invoke: () => Promise.resolve(null),
          transformCallback: () => 0,
          convertFileSrc: (path) => path,
        },
      });
    }),
};

/** Lists and room settings that differ from the account's, never yet shared. */
const DIFFERENT = {
  stored: {
    'hiddenMedia@me:test': ['user:@here:test'],
    'roomNotificationOverrides@me:test': { '!here:test': { regularMessages: 'ignore' } },
  },
  setup: {
    accountData: {
      [HIDDEN_MEDIA]: { user_ids: ['@there:test'], room_ids: [] },
      [ROOM_NOTIFICATIONS]: { rooms: { '!there:test': { regular: 'notify_loud' } } },
    },
  },
};

try {
  // --- One question at a time: media, the rooms' settings, the lists, link
  // previews. Sending one away brings the next, and answers nothing.
  {
    const { page, done } = await open({ ...ANDROID, ...DIFFERENT });
    const order = ['media', 'rooms', 'lists', 'previews'];
    for (const question of order) {
      await title(page, question).waitFor();
      for (const other of order.filter((one) => one !== question)) {
        assert.equal(await title(page, other).count(), 0, `${other} beside ${question}`);
      }
      await page.keyboard.press('Escape');
      await title(page, question).waitFor({ state: 'detached' });
    }
    assert.equal(await storedSettings(page), null);
    assert.deepEqual(await storedItem(page, 'hiddenMedia@me:test'), ['user:@here:test']);
    assert.equal(await storedItem(page, 'hiddenMediaSyncJoined@me:test'), null);
    assert.deepEqual(await sent(page, 'account.setData', 'notifications.muteRoom'), []);
    const previews = await storedItem(page, PREVIEWS);
    assert.deepEqual([previews.decided, previews.show], [false, false]);
    assert.equal(previews.dismissedIn.length, 1);
    // All of them are asked again at the next start.
    await page.reload();
    await title(page, 'media').waitFor();
    await done();
  }

  // --- Media on mobile data.
  for (const [answer, mediaAutoLoad] of [
    ['Always', 'always'],
    ['Wi-Fi only', 'unmetered'],
  ]) {
    const { page, done } = await open({ ...ANDROID, query: { plain: '' } });
    await button(page, answer).click();
    await title(page, 'media').waitFor({ state: 'detached' });
    const settings = await storedSettings(page);
    assert.equal(settings.mediaAutoLoad, mediaAutoLoad);
    assert.equal(settings.mediaAutoLoadDecided, true);
    await page.reload();
    await page.waitForFunction(() => window.mockBackend !== undefined);
    await page.waitForTimeout(300);
    assert.equal(await title(page, 'media').count(), 0, 'answered once');
    await done();
  }

  // --- Sharing at the start: the account's, or this device's.
  {
    const { page, done } = await open({ ...DIFFERENT, query: { plain: '' } });
    assert.equal(await title(page, 'media').count(), 0, 'not asked in a browser');
    await title(page, 'rooms').waitFor();
    await page
      .getByText(
        'This device and your account have different settings. This device has custom settings for 1 room. Your account has them for 1 room. The list you choose will replace the other and stay in sync.',
        { exact: true }
      )
      .waitFor();
    await page
      .getByText(
        '“Use device settings” can also mute rooms in your other apps. Rooms already muted on your account stay muted.',
        { exact: true }
      )
      .waitFor();
    await button(page, 'Use account settings').click();
    await title(page, 'rooms').waitFor({ state: 'detached' });
    assert.deepEqual(await storedItem(page, 'roomNotificationOverrides@me:test'), {
      '!there:test': { regularMessages: 'notify_loud' },
    });
    assert.equal(await storedItem(page, 'roomNotificationsSyncJoined@me:test'), true);
    assert.deepEqual(await sent(page, 'account.setData'), []);
    // At the next start only the lists are left to ask about.
    await page.reload();
    await title(page, 'lists').waitFor();
    await page.evaluate(() => window.settingsHarness.fail('account.setData', 'Not now'));
    await button(page, 'Keep this device’s lists').click();
    await page.getByText('Couldn’t reach your homeserver.').waitFor();
    assert.equal(await storedItem(page, 'hiddenMediaSyncJoined@me:test'), null);
    await page.evaluate(() => window.settingsHarness.fail('account.setData'));
    await button(page, 'Keep this device’s lists').click();
    await title(page, 'lists').waitFor({ state: 'detached' });
    assert.deepEqual(await storedItem(page, 'hiddenMedia@me:test'), ['user:@here:test']);
    assert.equal(await storedItem(page, 'hiddenMediaSyncJoined@me:test'), true);
    (await sent(page, 'account.setData')).forEach(([, params]) =>
      assert.deepEqual(params, {
        type: HIDDEN_MEDIA,
        content: { user_ids: ['@here:test'], room_ids: [] },
      })
    );
    await done();
  }

  // --- Previews in encrypted rooms: kept per account, asked in those only.
  for (const [answer, show] of /** @type {[string, boolean][]} */ ([
    ['Keep off', false],
    ['Show previews', true],
  ])) {
    const { page, context, done } = await open();
    await button(page, answer).click();
    await title(page, 'previews').waitFor({ state: 'detached' });
    assert.deepEqual(await storedItem(page, PREVIEWS), { decided: true, show });
    assert.equal(await storedSettings(page), null);
    const other = await open({ account: '@other:test', context });
    await title(other.page, 'previews').waitFor();
    await other.done();
    const again = await open({ context });
    await again.page.waitForTimeout(300);
    assert.equal(await title(again.page, 'previews').count(), 0, 'answered once');
    await again.done();
    await done();
  }
  {
    const { page, done } = await open({ query: { plain: '' } });
    await page.waitForTimeout(300);
    assert.equal(await title(page, 'previews').count(), 0, 'not in a room without encryption');
    await done();
  }

  // --- A large picture. A lossless one is asked about above 3.5 MiB.
  const attach = (page, ...sides) =>
    page.evaluate((given) => window.settingsHarness.attach(...given), sides);
  const attached = (page) => page.evaluate(() => window.settingsHarness.attached());
  const openPicture = (options) => openValues(browser, origin, { view: 'picture', ...options });
  const PNG = { type: 'image/png', waiting: false };
  const JPEG = { type: 'image/jpeg', waiting: false };
  const lossless = async (page) =>
    (await storedSettings(page))?.imageCompression.categories.lossless;
  {
    const { page, done } = await openPicture();
    const { title: asked, once, notNow, never } = large(page);
    // A small one goes as it is.
    await attach(page, 100);
    assert.deepEqual(await attached(page), [PNG]);
    assert.equal(await asked.count(), 0);

    await attach(page, 1250);
    await asked.waitFor();
    assert.deepEqual(await attached(page), [PNG, { ...PNG, waiting: true }]);
    await once.click();
    await eventually(() => attached(page), [PNG, JPEG]);
    await attach(page, 1250);
    await notNow.click();
    await eventually(() => attached(page), [PNG, JPEG, PNG]);
    await attach(page, 1250);
    await asked.waitFor();
    await page.keyboard.press('Escape');
    await eventually(() => attached(page), [PNG, JPEG, PNG, PNG]);
    assert.equal(await storedSettings(page), null, 'answers for this picture alone');

    await attach(page, 1250);
    await never.click();
    await eventually(() => attached(page), [PNG, JPEG, PNG, PNG, PNG]);
    assert.deepEqual(await lossless(page), {
      enabled: false,
      askAboveMib: 3.5,
      autoAboveMib: null,
    });
    await attach(page, 1250);
    assert.equal((await attached(page)).length, 6);
    assert.equal(await asked.count(), 0, 'not asked again');
    await done();
  }
  {
    // Neither a photo nor a film tells where it was taken, also when it is sent
    // as a file.
    const { page, done } = await openPicture();
    assert.deepEqual(tells(PLACED_PHOTO.buffer), { camera: true, place: true });
    assert.deepEqual(tells(PLACED_FILM), { camera: true, place: true });
    const picked = [
      { file: PLACED_PHOTO.buffer, type: 'image/jpeg' },
      { file: PLACED_PHOTO.buffer, type: 'application/octet-stream' },
      { file: PLACED_PHOTO.buffer, type: '' },
      { file: PLACED_FILM, type: 'video/mp4' },
    ];
    for (const { file, type } of picked) {
      await page.evaluate(({ bytes, given }) => window.settingsHarness.attachFile(bytes, given), {
        bytes: [...file],
        given: type,
      });
    }
    const files = await page.evaluate(() => window.settingsHarness.attachedBytes());
    assert.deepEqual(
      files.map(tells),
      picked.map(() => ({ camera: true, place: false }))
    );
    await done();
  }
  {
    // Always: the size the button names is stored, and the next goes by it.
    const { page, done } = await openPicture();
    const { always, title: asked } = large(page);
    await attach(page, 1250);
    const named = Number((await always.textContent()).match(/over ([\d.]+) MiB/)[1]);
    assert.ok(named > 3.5 && named < 5, `${named}`);
    await always.click();
    await eventually(() => attached(page), [JPEG]);
    assert.deepEqual(await lossless(page), {
      enabled: true,
      askAboveMib: 3.5,
      autoAboveMib: named,
    });
    await attach(page, 1250);
    await eventually(() => attached(page), [JPEG, JPEG]);
    assert.equal(await asked.count(), 0, 'not asked again');
    await done();
  }
  {
    // The sizes under Advanced are stored as they are typed.
    const { page, done } = await openPicture();
    const { advanced, askAbove, automaticAbove, notNow } = large(page);
    await attach(page, 1250);
    await advanced.click();
    await automaticAbove.fill('9');
    assert.equal((await lossless(page)).autoAboveMib, 9);
    await askAbove.fill('2');
    await askAbove.fill('0');
    assert.deepEqual(await lossless(page), { enabled: true, askAboveMib: 2, autoAboveMib: 9 });
    await notNow.click();
    await eventually(() => attached(page), [PNG]);
    await done();
  }
  {
    // Turned off in the settings, nothing is asked.
    const { page, done } = await openPicture({
      stored: { settings: { imageCompression: { enabled: false } } },
    });
    await attach(page, 1250);
    assert.deepEqual(await attached(page), [PNG]);
    assert.equal(await large(page).title.count(), 0);
    await done();
  }

  console.log(JSON.stringify({ passed: true }));
} finally {
  await browser.close();
}
