// Every button and link on the screen has a name a screen reader can say, also
// one that shows only an icon or a picture: a tooltip that is there only while
// the pointer rests on the button is no name. Opens the harness pages of other
// suites, with what they can show open, and lists what has none.
//
// Needs no homeserver. The formatting toolbar is not opened here.
/* eslint-disable no-await-in-loop, no-restricted-syntax */

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.ICON_NAMES_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.ICON_NAMES_TEST_BROWSER ?? 'msedge');
const PATIENCE = { timeout: 15_000 };
const PHONE = { width: 390, height: 844 };
const COMPUTER = { width: 1280, height: 800 };

const button = (page, name) => page.getByRole('button', { name, exact: true });

/** What is visible in one of the roles and has an empty name, as its HTML. */
const nameless = async (page) => {
  const found = await Promise.all(
    /** @type {const} */ (['button', 'link']).map((role) =>
      page
        .getByRole(role, { name: /^\s*$/ })
        .filter({ visible: true })
        .evaluateAll((elements) => elements.map((element) => element.outerHTML.slice(0, 300)))
    )
  );
  return found.flat();
};

const surfaces = [
  { press: ['search'], names: ['Test room'] },
  { press: ['join'], names: ['Close'] },
  { press: ['topic'], names: ['Close'] },
  { press: ['uia'], names: ['Show password', 'Exit authentication'] },
  { press: ['share'], names: ['Test room'] },
  { press: ['create-room'], names: ['Close'] },
  { press: ['create-space'], names: ['Close'] },
  { press: ['Add Server'], names: ['Close'] },
  { press: ['pwa'], names: ['Close'] },
  { press: ['menu', 'View Source'], names: ['Close'] },
  { press: ['menu', 'Report'], names: ['Close'] },
];

/**
 * A harness page, what brings up what it can show (its own API, then buttons
 * to press), and names that must be there then, so that a page that shows
 * nothing does not pass.
 */
const SCENES = [
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html', phone: true, ...scene })),
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html?mobile=false', ...scene })),
  {
    url: 'mobile-surfaces.html?stack=emoji',
    phone: true,
    press: ['Open child'],
    names: ['Recent', 'Smileys & People', 'Flags'],
  },
  {
    url: 'call-share.html',
    mount: () => window.callShareHarness.mount(true),
    names: [
      'Turn Off Microphone',
      'Turn Off Sound',
      'Start Camera',
      'Start Screenshare',
      'Open Chat',
      'More options',
      'End',
    ],
  },
  // The name of a toggle says what a press does now.
  {
    url: 'call-share.html',
    mount: () => window.callShareHarness.mount(true),
    press: ['Turn Off Sound', 'Open Chat'],
    names: ['Turn On Sound', 'Close Chat'],
  },
  { url: 'copy-chat-log.html', names: ['Ada', 'Bob'] },
  { url: 'copy-chat-log.html?compact', names: ['Ada', 'Bob'] },
  { url: 'message-edit.html', names: ['Formatting', 'Emoji'] },
  { url: 'message-edit.html?touch', phone: true, names: ['Formatting', 'Emoji'] },
  {
    url: 'pack-media.html',
    mount: () => window.packTests.mountPack(true, true),
    names: ['Delete', 'Edit'],
  },
  {
    url: 'pack-management.html',
    mount: () => window.packManagement.mount('room'),
    names: ['Close'],
  },
  {
    url: 'pack-management.html',
    mount: () => window.packManagement.mount('favorites'),
    names: ['View'],
  },
  { url: 'crypto-dialogs.html?view=message-keys', names: ['Close'] },
  { url: 'crypto-dialogs.html?view=set-up-recovery&phone', phone: true, names: ['Close'] },
  { url: 'crypto-dialogs.html?view=devices', names: ['Close'] },
  { url: 'crypto-dialogs.html?view=devices&phone', phone: true, names: ['Back'] },
  { url: 'search-settings.html', names: ['Close'] },
  { url: 'search-settings.html?mobile', phone: true, names: ['Back'] },
  { url: 'recent-mentions.html', press: ['Open mentions'], names: ['Close'] },
  { url: 'login-switch.html', names: ['Username help', 'Show password'] },
  { url: 'sign-out.html?view=ended', names: ['Log in again'] },
];

const failures = [];
const check = async ({ url, phone = false, mount = undefined, press = [], names }) => {
  const context = await browser.newContext({ viewport: phone ? PHONE : COMPUTER });
  const page = await context.newPage();
  const scene = [url, ...press].join(' > ');
  try {
    await page.goto(`${base}/tests/${url}`);
    if (mount) await page.evaluate(mount);
    for (const name of press) await button(page, name).last().click(PATIENCE);
    // Waits until all names are there. Something without a name ends the wait:
    // it has failed already.
    const missing = async () => {
      const shown = await Promise.all(names.map((name) => button(page, name).count()));
      return names.filter((_, index) => shown[index] === 0);
    };
    await page.getByRole('button').first().waitFor(PATIENCE);
    const until = Date.now() + PATIENCE.timeout;
    while (
      (await missing()).length > 0 &&
      (await nameless(page)).length === 0 &&
      Date.now() < until
    ) {
      await page.waitForTimeout(100);
    }
    failures.push(...(await nameless(page)).map((html) => `${scene}: no name: ${html}`));
    failures.push(...(await missing()).map((name) => `${scene}: no button "${name}"`));
  } catch (error) {
    failures.push(`${scene}: ${error}`);
  } finally {
    await context.close();
  }
};

try {
  // The check itself finds an icon alone, and one named only by a tooltip that
  // is not there.
  const page = await browser.newPage();
  await page.setContent(
    `<button><svg width="9" height="9"></svg></button>
     <button aria-labelledby="tooltip"><svg width="9" height="9"></svg></button>
     <a href="#x"><img alt="" width="9" height="9"></a>
     <button aria-label="Close"><svg width="9" height="9"></svg></button>
     <button style="display: none"></button>`
  );
  assert.equal((await nameless(page)).length, 3);
  await page.close();

  const waiting = [...SCENES];
  const lane = async () => {
    for (let scene = waiting.shift(); scene; scene = waiting.shift()) await check(scene);
  };
  await Promise.all([lane(), lane(), lane()]);
  assert.deepEqual(failures, []);
  console.log(`Every visible button and link has a name in ${SCENES.length} scenes.`);
} finally {
  await browser.close();
}
