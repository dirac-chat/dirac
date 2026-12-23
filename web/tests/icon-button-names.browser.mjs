// Every button, link, switch, checkbox, field and drop-down on the screen has
// a name a screen reader can say, also one that shows only an icon or a
// picture, and one whose words stand beside it: a tooltip that is there only
// while the pointer rests on the button is no name, and neither is the value a
// drop-down shows. Opens the harness pages of other suites and the settings,
// with what they can show open, and lists what has none.
//
// Needs no homeserver.
/* eslint-disable no-await-in-loop, no-restricted-syntax */

import assert from 'node:assert/strict';
import { Icons } from 'folds';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.ICON_NAMES_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.ICON_NAMES_TEST_BROWSER ?? 'msedge');
const PATIENCE = { timeout: 15_000 };
const PHONE = { width: 390, height: 844 };
const COMPUTER = { width: 1280, height: 800 };

const button = (page, name) => page.getByRole('button', { name, exact: true });

const ROLES = /** @type {const} */ ([
  'button',
  'link',
  'switch',
  'checkbox',
  'radio',
  'textbox',
  'searchbox',
  'spinbutton',
  'combobox',
  'slider',
]);

/** What is visible in one of the roles and has an empty name, as its HTML. */
const nameless = async (page) => {
  const found = await Promise.all(
    ROLES.map((role) =>
      page
        .getByRole(role, { name: /^\s*$/ })
        .filter({ visible: true })
        .evaluateAll((elements) => elements.map((element) => element.outerHTML.slice(0, 300)))
    )
  );
  return found.flat();
};

/** What the arrow of a drop-down is drawn with. */
const ARROW = Icons.ChevronBottom(false).props.d;
/** Buttons with the same arrow that say what they do: they open a part of the page. */
const OPENERS = ['Expand', 'Advanced Options'];

/** The visible drop-downs named only by the value they show, as their HTML. */
const namedByValue = (page) =>
  page
    .getByRole('button')
    .filter({ visible: true })
    .evaluateAll(
      (elements, { arrow, openers }) =>
        elements
          .filter(
            (element) =>
              [...element.querySelectorAll('path')].some(
                (path) => path.getAttribute('d') === arrow
              ) &&
              !element.hasAttribute('aria-label') &&
              !element.hasAttribute('aria-labelledby') &&
              !openers.includes(element.textContent.trim())
          )
          .map((element) => element.outerHTML.slice(0, 300)),
      { arrow: ARROW, openers: OPENERS }
    );

/** The visible controls named or described by an ID that is not on the page, as their HTML. */
const lostNames = (page) =>
  page
    .locator('[aria-labelledby], [aria-describedby]')
    .filter({ visible: true })
    .evaluateAll((elements) =>
      elements
        .filter((element) =>
          ['aria-labelledby', 'aria-describedby']
            .flatMap((name) => element.getAttribute(name)?.split(/\s+/).filter(Boolean) ?? [])
            .some((id) => !document.getElementById(id))
        )
        .map((element) => element.outerHTML.slice(0, 300))
    );

const surfaces = [
  { press: ['search'], names: ['Test room'] },
  { press: ['join'], names: ['Close'], controls: { textbox: ['Address'] } },
  { press: ['topic'], names: ['Close'] },
  { press: ['uia'], names: ['Show password', 'Exit authentication'] },
  { press: ['share'], names: ['Test room'] },
  { press: ['create-room'], names: ['Close'], controls: { textbox: ['Name'] } },
  { press: ['create-space'], names: ['Close'], controls: { textbox: ['Name'] } },
  { press: ['Add Server'], names: ['Close'] },
  { press: ['pwa'], names: ['Close'] },
  { press: ['menu', 'View Source'], names: ['Close'] },
  { press: ['menu', 'Report'], names: ['Close'], controls: { textbox: ['Reason'] } },
];

const TOOLBAR = [
  'Bold',
  'Italic',
  'Underline',
  'Strike Through',
  'Inline Code',
  'Spoiler',
  'Block Quote',
  'Block Code',
  'Ordered List',
  'Unordered List',
  'Markdown',
];

/** The settings and a room's settings: one page of them each. */
const settings = [
  {
    query: 'settings=GeneralPage',
    names: ['Theme Light', 'Time Zone System'],
    controls: { switch: ['System Theme'], spinbutton: ['Page Zoom'] },
  },
  { query: 'settings=MessagesPage', names: ['Message Layout Modern'] },
  { query: 'settings=MediaUploadsPage' },
  { query: 'settings=SearchPage' },
  { query: 'settings=EmojisStickersPage' },
  {
    query: 'settings=AccountPage',
    controls: {
      switch: ['Optimize profile pictures'],
      textbox: ['Display Name', 'Select User'],
    },
  },
  {
    query: 'settings=NotificationPage',
    names: ['Rooms Show Unread', 'Mention @room Notify Silent'],
    controls: {
      switch: ['Notification Sound', 'Sync Across Devices'],
      textbox: ['Select Keyword', 'Block Mentions'],
    },
  },
  { query: 'settings=DeveloperToolsPage' },
  { query: 'room=GeneralPage' },
  { query: 'room=PermissionsPage' },
  { query: 'room=EmojisStickersPage', controls: { textbox: ['Name'] } },
  { query: 'room=SearchIndexPage' },
  { query: 'room=DeveloperToolsPage' },
  { query: 'dialog=poll' },
  { query: 'dialog=jump' },
];

/**
 * A harness page, what brings up what it can show (its own API, then buttons
 * to press), and names that must be there then, so that a page that shows
 * nothing does not pass: `names` of buttons, `controls` of the other roles.
 */
const SCENES = [
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html', phone: true, ...scene })),
  ...surfaces.map((scene) => ({ url: 'mobile-surfaces.html?mobile=false', ...scene })),
  {
    url: 'mobile-surfaces.html?mobile=false',
    press: ['create-room', 'Advanced Options'],
    names: ['Close'],
  },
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
      'Call options',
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
  {
    url: 'message-edit.html',
    names: ['Formatting', 'Emoji'],
    controls: { textbox: ['Edit message...'] },
  },
  { url: 'message-edit.html?touch', phone: true, names: ['Formatting', 'Emoji'] },
  { url: 'message-edit.html', press: ['Formatting'], names: [...TOOLBAR, 'Heading'] },
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Heading'],
    names: ['Heading 1', 'Heading 2', 'Heading 3'],
  },
  // The heading button says which heading the text is.
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Heading', 'Heading 2'],
    names: [...TOOLBAR, 'Heading 2'],
  },
  {
    url: 'message-edit.html',
    press: ['Formatting', 'Bold'],
    names: [...TOOLBAR, 'Heading', 'Exit Formatting'],
  },
  {
    url: 'message-edit.html?touch',
    phone: true,
    press: ['Formatting'],
    names: [...TOOLBAR, 'Heading'],
  },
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
  ...settings.map(({ query, ...scene }) => ({ url: `settings-pages.html?${query}`, ...scene })),
  ...settings.map(({ query, ...scene }) => ({
    url: `settings-pages.html?${query}&mobile`,
    phone: true,
    ...scene,
  })),
];

const failures = [];
const check = async (scene) => {
  const { url, phone = false, mount = undefined, press = [], names = [], controls = {} } = scene;
  const context = await browser.newContext({ viewport: phone ? PHONE : COMPUTER });
  const page = await context.newPage();
  const label = [url, ...press].join(' > ');
  const expected = Object.entries({ button: names, ...controls }).flatMap(([role, named]) =>
    named.map((name) => ({ role, name }))
  );
  try {
    await page.goto(`${base}/tests/${url}`);
    if (mount) await page.evaluate(mount);
    for (const name of press) await button(page, name).last().click(PATIENCE);
    // Waits until all names are there. Something without a name ends the wait:
    // it has failed already.
    const missing = async () => {
      const shown = await Promise.all(
        expected.map(({ role, name }) =>
          page.getByRole(/** @type {any} */ (role), { name, exact: true }).count()
        )
      );
      return expected.filter((_, index) => shown[index] === 0);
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
    failures.push(...(await nameless(page)).map((html) => `${label}: no name: ${html}`));
    failures.push(
      ...(await namedByValue(page)).map((html) => `${label}: named only by its value: ${html}`)
    );
    failures.push(
      ...(await lostNames(page)).map((html) => `${label}: named by what is not there: ${html}`)
    );
    failures.push(...(await missing()).map(({ role, name }) => `${label}: no ${role} "${name}"`));
  } catch (error) {
    failures.push(`${label}: ${error}`);
  } finally {
    await context.close();
  }
};

try {
  // The checks themselves find an icon alone, one named only by a tooltip that
  // is not there, a control with its words only beside it, and a drop-down
  // with only its value.
  const page = await browser.newPage();
  const arrow = `<svg width="9" height="9"><path d="${ARROW}"></path></svg>`;
  await page.setContent(
    `<button><svg width="9" height="9"></svg></button>
     <button aria-labelledby="tooltip"><svg width="9" height="9"></svg></button>
     <a href="#x"><img alt="" width="9" height="9"></a>
     <button aria-label="Close"><svg width="9" height="9"></svg></button>
     <button style="display: none"></button>
     <p id="title">Sound</p>
     <button role="switch" aria-checked="true"></button>
     <button role="switch" aria-checked="true" aria-labelledby="title"></button>
     <input type="checkbox"><input><input type="number"><input type="range">
     <select><option></option></select>
     <button>Light ${arrow}</button>
     <button id="value" aria-labelledby="title value">Light ${arrow}</button>
     <button id="lost" aria-labelledby="gone lost">Light ${arrow}</button>
     <button>Expand ${arrow}</button>`
  );
  assert.equal((await nameless(page)).length, 9);
  assert.equal((await namedByValue(page)).length, 1);
  assert.equal((await lostNames(page)).length, 2);
  await page.close();

  const waiting = [...SCENES];
  const lane = async () => {
    for (let scene = waiting.shift(); scene; scene = waiting.shift()) await check(scene);
  };
  await Promise.all([lane(), lane(), lane()]);
  assert.deepEqual(failures, []);
  console.log(`Every visible control has a name in ${SCENES.length} scenes.`);
} finally {
  await browser.close();
}
