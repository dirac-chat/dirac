// The settings that follow an account, by what somebody at the screen sees,
// in every view of the client (`DIRAC_VIEW`, support/views.mjs), against a
// real homeserver: a theme chosen in Settings goes to the account; what
// another device chose shows in the page and in a second tab without a reload,
// and after one; and what is this device's own, the Enter key, is written
// nowhere and stays. `settings-sync` has the rest, on a development server.
//
// It needs one account that keeps no settings yet.

import assert from 'node:assert/strict';
import { device, eventually } from './support/homeserver.mjs';
import { closeSettings, openSettings, settingRow } from './support/openSettings.mjs';
import { missingFor, openView, viewOfRun } from './support/views.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const view = process.env.BACKEND_TEST_URL && !process.env.DIRAC_VIEW ? 'web' : viewOfRun();
const missing = missingFor(view);
if (!homeserver || accounts.length < 1 || missing.length > 0) {
  console.log(
    `skipped: DIRAC_TEST_HOMESERVER, a DIRAC_TEST_ACCOUNTS entry and ${
      missing.join(', ') || 'nothing else'
    } are not all set`
  );
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const PREFERENCES = 'chat.dirac.preferences';
const me = await device(homeserver, accounts[0]);
const kept = () =>
  me.getAccountData(PREFERENCES).then(
    ({ s }) => s ?? {},
    () => ({})
  );

const { page, context, base, close, tail } = await openView(view, {
  homeserver,
  account: accounts[0],
});

const themeOf = (tab) =>
  tab.evaluate(() =>
    ['dark', 'light'].find((name) => document.documentElement.classList.contains(`${name}-theme`))
  );
const looks = (tab, theme, what) =>
  eventually(async () => (await themeOf(tab)) === theme, PATIENCE).catch(async () => {
    throw new Error(`${view}: ${what}: ${await themeOf(tab)} instead of ${theme}`);
  });
const chosen = (id, name) =>
  settingRow(page, id).getByRole('radio', { name, exact: true, checked: true });
const say = (what) => console.log(`${view}: ${what}`);

try {
  await openSettings(page, 'Appearance', PATIENCE);
  await settingRow(page, 'theme').getByRole('radio', { name: 'Dark', exact: true }).click(PATIENCE);
  await looks(page, 'dark', 'the theme chosen here');
  await eventually(async () => (await kept()).theme?.v === 'dark', PATIENCE);
  say('a choice goes to the account');

  await openSettings(page, 'Messages', PATIENCE);
  await settingRow(page, 'enterKey').getByRole('radio').last().click(PATIENCE);
  const enter = await settingRow(page, 'enterKey')
    .getByRole('radio', { checked: true })
    .evaluate((radio) => radio.getAttribute('aria-label') ?? radio.textContent);
  await closeSettings(page, PATIENCE);

  const tab = await context.newPage();
  await tab.goto(base);
  await tab.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await looks(tab, 'dark', 'a second tab');

  // As another device of the account writes it.
  const event = await me.getAccountData(PREFERENCES);
  await me.setAccountData(PREFERENCES, {
    ...event,
    s: { ...event.s, theme: { v: 'light', t: Date.now() } },
  });
  await Promise.all([
    looks(page, 'light', 'what another device chose'),
    looks(tab, 'light', 'the same in the second tab'),
  ]);
  say('what another device chose shows in every tab');

  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await looks(page, 'light', 'after a reload');
  await openSettings(page, 'Appearance', PATIENCE);
  await chosen('theme', 'Light').waitFor(PATIENCE);
  await openSettings(page, 'Messages', PATIENCE);
  await chosen('enterKey', enter).waitFor(PATIENCE);
  assert.deepEqual(Object.keys(await kept()), ['theme'], 'nothing but the theme was written');
  say('what is this device’s own stays, and goes nowhere');
  console.log(`settings-views: passed in ${view}`);
} catch (error) {
  console.error(`KEPT ${JSON.stringify(await kept())}`);
  console.error(`PAGE ${(await page.innerText('body').catch(() => '')).slice(-1500)}`);
  console.error(tail().slice(-1500));
  throw error;
} finally {
  await close();
}
