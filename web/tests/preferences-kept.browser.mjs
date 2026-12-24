// Where the settings are kept, once they follow the user's accounts: the
// section "Your preferences", what is said where this device goes by its own
// or cannot read what the account has, and what is told once outside of the
// settings.
//
// PREFERENCES_ONLY and PREFERENCES_SHOTS as for the other suites of the
// settings (`support/preferencesSuite.mjs`).
import assert from 'node:assert/strict';
import { MIKA, OWL, flip, preferencesSuite, radio } from './support/preferencesSuite.mjs';

const STUDIO = '@m.arai:lumen.example';
const suite = await preferencesSuite('PREFERENCES_KEPT');
const { asked, check, eventually, inWorld, run, shoot, unevenButtons } = suite;

/** On the pages of the settings, and outside of them. */
const DIFFERS = 'Which preferences should this device use?';
const TOLD = 'This device has different settings from your other devices.';
const SAME = 'Use synced settings';
const APART = 'Keep separate';
const NOTE =
  'Your choice applies to all accounts on this device. Until then, your settings stay as they are.';
const ONE_SET_OF_ALERTS =
  'Whenever you open Dirac or change notification settings, this browser’s levels and keywords apply to alerts and unread counts in all your browsers on this server, even with “Keep separate.”';
/** The row of the account that keeps them. */
const KEPT_IN = 'Account for shared preferences';

/**
 * Opens the page with settings kept in accounts, and what this device had before.
 *
 * @param {string} view
 * @param {{ accounts?: object, here?: object, at?: string, query?: string }} options
 */
const open = (view, { accounts = {}, here, ...options } = {}) =>
  suite.open(view, {
    ...options,
    stored: { ...(here && { settings: here }), keptAtStart: accounts },
    before: () => {
      window.keptAtStart = JSON.parse(localStorage.getItem('keptAtStart') ?? '{}');
    },
  });
const get = (page, name, account) =>
  page.evaluate(([one, of]) => window.preferences.get(one, of), [name, account]);
const values = (page, account = MIKA) =>
  page.evaluate((id) => window.preferences.world.kept.values(id), account);
const say = (page, part, said, account = MIKA) =>
  inWorld(page, 'world.kept.say(value.account, value.part, value.said);', { account, part, said });
const notice = (settings) => settings.getByText(DIFFERS, { exact: true });

/** A device whose theme is another than the account's. */
const APART_FROM_START = {
  accounts: { [MIKA]: { theme: 'light', monochrome: true } },
  here: { useSystemTheme: false, themeId: 'dark-theme' },
};

check('a change goes to the account and shows on the way back', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=appearance', query: 'accounts=1' });
  await radio('theme', 'Light')({ row });
  await eventually(async () => (await values(page)).theme, 'light');
  await inWorld(
    page,
    `world.kept.write(value, { theme: 'dark', messageLayout: 'compact' });`,
    MIKA
  );
  await eventually(() => get(page, 'theme'), 'dark');
  await row('layout').getByRole('radio', { name: 'Compact', checked: true }).waitFor();
  await done();
});

check('with one account nobody is asked which one keeps them', async (view) => {
  const { page, settings, row, done } = await open(view, {
    at: 'settings=app',
    query: 'accounts=1',
  });
  await row('sync').getByRole('switch', { checked: true }).waitFor();
  assert.equal(await settings.getByText(KEPT_IN, { exact: true }).count(), 0);
  // Off, this device keeps its own from then on.
  await flip('sync')({ row });
  await row('sync').getByRole('switch', { checked: false }).waitFor();
  await inWorld(page, `world.kept.write(value, { theme: 'light' });`, MIKA);
  await page.waitForTimeout(150);
  assert.notEqual(await get(page, 'theme'), 'light');
  // On again it goes by the account's.
  await flip('sync')({ row });
  await eventually(() => get(page, 'theme'), 'light');
  await done();
});

check('with several, one keeps them and another can be chosen', async (view) => {
  const { page, settings, row, done } = await open(view, {
    at: 'settings=app',
    accounts: { [MIKA]: { theme: 'dark' }, [OWL]: { theme: 'light' } },
  });
  const keptIn = settings.locator('[data-row="kept-in"]');
  await keptIn.getByText('Mika Arai', { exact: true }).waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await shoot(page, 'your-preferences', view);
  await keptIn.getByRole('button').click();
  const owl = page.getByRole('menuitemradio', { name: /nightowl/ });
  await owl.getByText('Has different preferences').waitFor();
  assert.equal(await page.getByText('Has different preferences').count(), 1);
  await owl.click();
  await eventually(() => get(page, 'theme'), 'light');
  await keptIn.getByText('nightowl', { exact: true }).waitFor();
  await row('sync').getByRole('switch', { checked: true }).waitFor();
  // Nothing was written over what either had.
  assert.equal((await values(page)).theme, 'dark');
  assert.equal((await values(page, OWL)).theme, 'light');
  await done();
});

check('a device set up differently says so where it differs, and keeps its look', async (view) => {
  const { page, settings, heading, done } = await open(view, {
    ...APART_FROM_START,
    at: 'settings=appearance',
  });
  await notice(settings).waitFor();
  await settings.getByText(NOTE).waitFor();
  assert.equal(await get(page, 'theme'), 'dark');
  assert.deepEqual(await unevenButtons(page), []);
  await shoot(page, 'differs', view);
  // Media has nothing that differs.
  const go = async (to, name) => {
    await page.evaluate((next) => {
      window.location.hash = `#/home/!room:harbor.example?settings=${next}`;
    }, to);
    await heading(name).waitFor();
  };
  await go('media', 'Media');
  assert.equal(await notice(settings).count(), 0);
  await go('app', 'This Browser');
  await notice(settings).waitFor();
  await settings.getByRole('button', { name: SAME, exact: true }).click();
  await notice(settings).waitFor({ state: 'detached' });
  assert.equal(await get(page, 'theme'), 'light');
  assert.equal(await get(page, 'monochrome'), true);
  await done();
});

check('a device kept apart stays so, and can go by the others later', async (view) => {
  const { page, settings, row, done } = await open(view, {
    ...APART_FROM_START,
    at: 'settings=app',
  });
  await settings.getByRole('button', { name: APART, exact: true }).click();
  await notice(settings).waitFor({ state: 'detached' });
  await row('sync').getByRole('switch', { checked: false }).waitFor();
  assert.equal(await settings.getByText(KEPT_IN, { exact: true }).count(), 0);
  assert.equal(await get(page, 'theme'), 'dark');
  await flip('sync')({ row });
  await eventually(() => get(page, 'theme'), 'light');
  assert.equal((await values(page)).theme, 'light');
  await done();
});

check('what is one account’s own is asked about as well, and stays until then', async (view) => {
  const { page, settings, row, done } = await open(view, {
    accounts: { [MIKA]: { 'levels.dm': 'ignore', 'keyword:perseids': true } },
    here: {
      hideActivity: true,
      notificationSettings: { keywords: ['comet'], defaults: { room: 'ignore' } },
    },
    at: 'settings=privacy',
    query: 'accounts=1',
  });
  await notice(settings).waitFor();
  await settings.getByText('Syncing will turn on “Typing and read receipts.”').waitFor();
  const shown = () =>
    Promise.all(
      ['levels.dm', 'levels.room', 'activity', 'keywords'].map((name) => get(page, name, MIKA))
    );
  await eventually(shown, ['notifyLoud', 'ignore', false, ['comet']]);
  const before = { 'levels.dm': 'ignore', 'keyword:perseids': true };
  assert.deepEqual(await values(page), before, 'nothing goes there before the answer');
  await flip('activity')({ row });
  await flip('activity')({ row });
  await eventually(shown, ['notifyLoud', 'ignore', false, ['comet']]);
  assert.deepEqual(await values(page), before);
  await settings.getByRole('button', { name: SAME, exact: true }).click();
  await notice(settings).waitFor({ state: 'detached' });
  await eventually(shown, ['ignore', 'showUnread', true, ['perseids', 'comet']]);
  await eventually(() => values(page), { ...before, 'keyword:comet': true });
  await done();
});

check('on a Dirac server alone it says what its browsers share', async (view) => {
  const less = 'Syncing will turn on “Typing and read receipts.”';
  const notes = {
    server: `${NOTE} ${ONE_SET_OF_ALERTS} ${less}`,
    web: `${NOTE} ${less}`,
    desktop: `${NOTE} ${less}`,
    android: `${NOTE} ${less}`,
    ios: `${NOTE} ${less}`,
  };
  await Object.entries(notes).reduce(async (done, [app, note]) => {
    await done;
    const opened = await open(view, {
      accounts: { [MIKA]: { theme: 'light' } },
      here: { useSystemTheme: false, themeId: 'dark-theme', hideActivity: true },
      at: 'settings=privacy',
      query: `app=${app}`,
    });
    const { page, settings } = opened;
    await notice(settings).waitFor();
    const words = settings.getByText(note, { exact: true });
    await words.waitFor();
    assert.equal(await settings.getByText('all your browsers').count(), app === 'server' ? 1 : 0);
    if (app === 'server') {
      const cut = await words.evaluate((one) => one.scrollWidth - one.clientWidth);
      assert.ok(cut <= 0, `${cut} px of the note are cut off`);
      const buttons = [SAME, APART].map((name) =>
        settings.getByRole('button', { name, exact: true }).boundingBox()
      );
      const wide = page.viewportSize().width;
      (await Promise.all(buttons)).forEach((box) =>
        assert.ok(box.x >= 0 && box.x + box.width <= wide, `a button at ${JSON.stringify(box)}`)
      );
      assert.deepEqual(await unevenButtons(page), []);
      await shoot(page, 'differs-server', view);
    }
    await opened.done();
  }, Promise.resolve());
});

check('what becomes less careful is named before it is chosen', async (view) => {
  const { page, settings, done } = await open(view, {
    at: 'settings=privacy',
    accounts: { [MIKA]: { activity: false } },
  });
  await say(page, 'accountPrivate', { state: 'undecided', differs: ['activity'] });
  await notice(settings).waitFor();
  await settings
    .getByText('Syncing will turn on “Typing and read receipts.”', { exact: false })
    .waitFor();
  await settings.getByRole('button', { name: SAME, exact: true }).click();
  await notice(settings).waitFor({ state: 'detached' });
  assert.deepEqual((await asked(page, 'settings.choose')).at(-1), {
    part: 'accountPrivate',
    choice: 'together',
  });
  await done();

  // In both directions.
  const both = await open(view, {
    at: 'settings=privacy',
    here: { dateFormatString: 'YYYY/MM/DD' },
    accounts: { [MIKA]: { activity: false, askBeforeLinks: false } },
  });
  await say(both.page, 'accountPrivate', { state: 'undecided', differs: ['activity'] });
  await both.settings
    .getByText(
      'Syncing will turn on “Typing and read receipts” and turn off “Ask before opening a link.”',
      { exact: false }
    )
    .waitFor();
  await both.done();
});

check('outside of the settings it is told once, with the way there', async (view) => {
  const { page, settings, done, heading } = await open(view, APART_FROM_START);
  const told = page.getByRole('status').filter({ hasText: TOLD });
  await told.waitFor();
  await shoot(page, 'differs-told', view);
  await told.getByRole('button', { name: 'Review', exact: true }).click();
  await heading('This Browser').waitFor();
  await notice(settings).waitFor();
  await told.waitFor({ state: 'detached' });
  await page.goBack();
  await page.reload();
  await page.getByTestId('room').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await told.count(), 0);
  await done();
});

check('another account with preferences of its own is told of once', async (view) => {
  const accounts = { [MIKA]: { theme: 'dark' }, [STUDIO]: { theme: 'light' } };
  const { page, done } = await open(view, { accounts });
  const told = page.getByRole('status').filter({
    hasText: 'Use Mika · Lumen Studio’s shared preferences on this device instead of Mika Arai’s?',
  });
  await told.waitFor();
  assert.equal(await get(page, 'theme'), 'dark');
  await told.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await told.waitFor({ state: 'detached' });
  await page.reload();
  await page.getByTestId('room').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await told.count(), 0);
  await done();

  const other = await open(view, { accounts });
  await other.page.getByRole('button', { name: 'Switch', exact: true }).click();
  await eventually(() => get(other.page, 'theme'), 'light');
  await other.done();
});

const VIEW = 'View devices';
const REPLACE = 'Replace saved settings';
const ERASES = 'Replacing them may erase choices made on other devices.';
const LOCKS = {
  unverified: ['Verify this device to sync encrypted settings.', VIEW],
  waitingForKeys: ['This device is waiting for the keys to your encrypted settings.', VIEW],
  noIdentity: ['Set up verification to sync encrypted settings.', VIEW],
  otherIdentity: ['This device’s keys can’t open the settings saved in your account.'],
  damaged: [`Dirac can’t read the saved settings. ${ERASES}`, REPLACE],
  newerDirac: [`Update Dirac to read the saved settings. ${ERASES}`, REPLACE],
  tooLarge: [`The saved settings are too large to open. ${ERASES}`, REPLACE],
};

check('why this device cannot read what is encrypted is said beside it', async (view) => {
  const { page, settings, heading, done } = await open(view, { at: 'settings=privacy' });
  await heading('Privacy').waitFor();
  for (const [locked, [words, way]] of Object.entries(LOCKS)) {
    await say(page, 'accountPrivate', { locked, careful: locked === 'unverified' });
    await settings.getByText(words, { exact: true }).waitFor();
    const safer = settings.getByText('For now, typing indicators and read receipts are off.');
    assert.equal(await safer.count(), locked === 'unverified' ? 1 : 0, locked);
    if (way) await settings.getByRole('button', { name: way, exact: true }).waitFor();
    if (locked === 'unverified') await shoot(page, 'locked', view);
  }
  await settings.getByRole('button', { name: REPLACE }).click();
  await eventually(async () => (await asked(page, 'settings.choose')).at(-1), {
    part: 'accountPrivate',
    choice: 'overwrite',
  });
  await say(page, 'accountPrivate', { locked: 'unverified' });
  await settings.getByRole('button', { name: VIEW, exact: true }).click();
  await heading('Devices & Encryption').waitFor();
  await settings.getByRole('button', { name: /Back to Privacy/ }).waitFor();
  await done();
});

check('what is said once goes with a press', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=privacy' });
  await say(page, 'accountPrivate', { note: 'nothingFound' });
  const none = 'Dirac found no encrypted settings for this account. Review your privacy settings.';
  await settings.getByText(none, { exact: true }).waitFor();
  await settings.getByRole('button', { name: 'OK', exact: true }).click();
  await settings.getByText(none).waitFor({ state: 'detached' });
  await say(page, 'accountPrivate', { note: 'carefulAfterReset' });
  await settings
    .getByText(
      'After the reset, Dirac used more private defaults for settings it couldn’t recover. Review your privacy settings.',
      { exact: true }
    )
    .waitFor();
  await done();
});

check('a change the homeserver does not take is said on the page', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=appearance' });
  await say(page, 'you', { problem: 'refused' });
  const refused = settings.getByText(
    'Your homeserver couldn’t save your changes. They apply only on this device for now.',
    { exact: true }
  );
  await refused.waitFor();
  await say(page, 'you', { problem: undefined });
  await refused.waitFor({ state: 'detached' });
  await done();
});

check(
  'levels and keywords are the account’s, and marked where they are encrypted',
  async (view) => {
    const { page, settings, row, done } = await open(view, {
      at: 'settings=notifications',
      accounts: { [MIKA]: { 'levels.dm': 'notifySilent', 'keyword:perseids': true } },
    });
    await settings.getByRole('listitem').filter({ hasText: 'perseids' }).waitFor();
    await settings.getByText('Encrypted for your devices').waitFor();
    await settings.getByRole('textbox', { name: 'Add a word' }).fill('comet');
    await settings.getByRole('button', { name: 'Add', exact: true }).click();
    await eventually(async () => (await values(page))['keyword:comet'], true);
    assert.equal((await values(page, OWL))['keyword:comet'], undefined);
    await row('levels')
      .getByRole('radiogroup', { name: /Direct messages/ })
      .waitFor();
    assert.equal(await get(page, 'levels.dm', MIKA), 'notifySilent');
    await done();
  }
);

check('what a tab of an older version turns off is off here', async (view) => {
  const { page, done } = await open(view, {
    at: 'settings=privacy',
    accounts: {
      [MIKA]: { encryptedPreviews: true, activity: true },
      [OWL]: { encryptedPreviews: true, activity: true },
    },
    query: 'accounts=2',
  });
  const shown = () =>
    Promise.all(
      [MIKA, OWL].flatMap((account) =>
        ['encryptedPreviews', 'activity'].map((name) => get(page, name, account))
      )
    );
  await eventually(shown, [true, true, true, true]);
  // Such a tab knows nothing of the accounts' settings: it writes its own.
  const old = await page.context().newPage();
  await old.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
  await old.goto(new URL('/old', page.url()).href);
  const inOld = (key, value) =>
    old.evaluate(
      ([name, more]) => {
        const before = JSON.parse(localStorage.getItem(name) ?? '{}');
        localStorage.setItem(name, JSON.stringify({ ...before, ...more }));
      },
      [key, value]
    );
  await inOld(`encUrlPreview${OWL}`, { decided: true, show: false });
  await eventually(shown, [true, true, false, true]);
  await eventually(async () => (await values(page, OWL)).encryptedPreviews, false);
  await inOld('settings', { hideActivity: true });
  await eventually(shown, [true, false, false, false]);
  await eventually(async () => (await values(page, OWL)).activity, false);
  assert.equal((await values(page)).encryptedPreviews, true);
  await old.close();
  await done();
});

suite.checkPage('kept-app', 'settings=app', '');
await run();
