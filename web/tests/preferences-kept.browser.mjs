// Where the settings are kept, once they follow the user's accounts: the
// section "Your preferences", what is said where this device goes by its own
// or cannot read what the account has, and what is told once outside of the
// settings. The accounts of the harness page keep settings here; elsewhere
// (`preferences`) each stays on the device.
//
// PREFERENCES_ONLY and PREFERENCES_SHOTS as for the other suites of the
// settings (`support/preferencesSuite.mjs`).
import assert from 'node:assert/strict';
import { MIKA, OWL, flip, preferencesSuite, radio } from './support/preferencesSuite.mjs';

const STUDIO = '@m.arai:lumen.example';
const suite = await preferencesSuite('PREFERENCES_KEPT');
const { asked, check, eventually, inWorld, run, shoot, unevenButtons } = suite;

const DIFFERS = 'This device is set up differently from your others.';
const SAME = 'Same as my others';
const APART = 'Keep this one apart';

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
      localStorage.setItem('settingsSync', 'on');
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
  assert.equal(await settings.getByText('Kept in', { exact: true }).count(), 0);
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
  await owl.getByText('Has preferences of its own').waitFor();
  assert.equal(await page.getByText('Has preferences of its own').count(), 1);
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
  await settings.getByText('It stays as it is until you choose.').waitFor();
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
  assert.equal(await settings.getByText('Kept in', { exact: true }).count(), 0);
  assert.equal(await get(page, 'theme'), 'dark');
  await flip('sync')({ row });
  await eventually(() => get(page, 'theme'), 'light');
  assert.equal((await values(page)).theme, 'light');
  await done();
});

check('what becomes less careful is named before it is chosen', async (view) => {
  const { page, settings, done } = await open(view, {
    at: 'settings=privacy',
    accounts: { [MIKA]: { activity: false } },
  });
  await say(page, 'accountPrivate', { state: 'undecided', differs: ['activity'] });
  await notice(settings).waitFor();
  await settings
    .getByText('Going by them turns on “Typing and read receipts”.', { exact: false })
    .waitFor();
  await settings.getByRole('button', { name: SAME, exact: true }).click();
  await notice(settings).waitFor({ state: 'detached' });
  assert.deepEqual((await asked(page, 'settings.choose')).at(-1), {
    part: 'accountPrivate',
    choice: 'together',
  });
  await done();
});

check('outside of the settings it is told once, with the way there', async (view) => {
  const { page, settings, done, heading } = await open(view, APART_FROM_START);
  const told = page.getByRole('status').filter({ hasText: DIFFERS });
  await told.waitFor();
  await shoot(page, 'differs-told', view);
  await told.getByRole('button', { name: 'Choose', exact: true }).click();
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
    hasText: 'Mika · Lumen Studio has its own preferences. This device keeps Mika Arai’s.',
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

const LOCKS = {
  unverified: ['What you chose on your other devices shows once this one is verified.', 'Devices'],
  waitingForKeys: [
    'What you chose on your other devices shows once their keys have arrived.',
    'Devices',
  ],
  noIdentity: ['Only this device knows your choice until you set up verification.', 'Devices'],
  otherIdentity: ['What was chosen before was encrypted with keys your account no longer uses.'],
  damaged: ['What your account keeps of this cannot be read.', 'Use this device’s settings'],
  newerDirac: [
    'A newer Dirac changed this. Update this one to go by it.',
    'Use this device’s settings',
  ],
  tooLarge: ['What your account keeps of this is too large to read.', 'Use this device’s settings'],
};

check('why this device cannot read what is encrypted is said beside it', async (view) => {
  const { page, settings, heading, done } = await open(view, { at: 'settings=privacy' });
  await heading('Privacy').waitFor();
  for (const [locked, [words, way]] of Object.entries(LOCKS)) {
    await say(page, 'accountPrivate', { locked, careful: locked === 'unverified' });
    await settings.getByText(words, { exact: true }).waitFor();
    const safer = settings.getByText('Until then Dirac takes the safer choice.');
    assert.equal(await safer.count(), locked === 'unverified' ? 1 : 0, locked);
    if (way) await settings.getByRole('button', { name: way, exact: true }).waitFor();
    if (locked === 'unverified') await shoot(page, 'locked', view);
  }
  await settings.getByRole('button', { name: 'Use this device’s settings' }).click();
  await eventually(async () => (await asked(page, 'settings.choose')).at(-1), {
    part: 'accountPrivate',
    choice: 'overwrite',
  });
  await say(page, 'accountPrivate', { locked: 'unverified' });
  await settings.getByRole('button', { name: 'Devices', exact: true }).click();
  await heading('Devices & Encryption').waitFor();
  await settings.getByRole('button', { name: /Back to Privacy/ }).waitFor();
  await done();
});

check('what is said once goes with a press', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=privacy' });
  await say(page, 'accountPrivate', { note: 'nothingFound' });
  await settings.getByText('No earlier choices were found in this account.').waitFor();
  await settings.getByRole('button', { name: 'OK', exact: true }).click();
  await settings.getByText('No earlier choices were found').waitFor({ state: 'detached' });
  await say(page, 'accountPrivate', { note: 'carefulAfterReset' });
  await settings.getByText('After the reset Dirac took the safer choice here.').waitFor();
  await done();
});

check('a change the homeserver does not take is said on the page', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=appearance' });
  await say(page, 'you', { problem: 'refused' });
  await settings.getByText('Your homeserver did not take your last change.').waitFor();
  await say(page, 'you', { problem: undefined });
  await settings.getByText('did not take your last change').waitFor({ state: 'detached' });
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

check('a room of another account changes, and its levels stay the account’s own', async (view) => {
  const room = encodeURIComponent('!briefs:lumen.example');
  const account = encodeURIComponent(STUDIO);
  const { page, settings, done } = await open(view, {
    at: `settings=mine-notifications&settingsRoom=${room}&settingsAccount=${account}`,
    accounts: { [STUDIO]: { 'levels.dm': 'notifySilent' } },
  });
  await settings.getByRole('switch', { name: 'Let @room notify you' }).click();
  const rules = () =>
    page.evaluate((id) => {
      const calls = window.mockBackend.calls().filter((call) => call.account === id);
      const last = calls.filter((call) => call.method === 'notifications.setRules').at(-1);
      if (!last) return undefined;
      const { fromSettings, rooms } = /** @type {any} */ (last.params);
      return [fromSettings, rooms[0].suppressAtRoom];
    }, STUDIO);
  await eventually(rules, [true, true]);
  await done();
});

suite.checkPage('kept-app', 'settings=app', '');
await run();
