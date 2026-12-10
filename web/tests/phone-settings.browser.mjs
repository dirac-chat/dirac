// Every page of Settings, of a room's settings and of a space's settings at
// phone width, against a real homeserver, with long names everywhere: at 320
// and 360 px, at 100% and 130% text size, light and dark. On each page no
// text is squeezed into a narrow column, no word is broken across lines, no
// control reaches past the screen's edge and no two controls overlap. It
// needs what the `app` suite needs; see the README.
//
// PHONE_SETTINGS_SHOTS names a directory for a capture of every page in every
// combination (`<group>-<page>-<width>-<size>-<theme>.png`), with
// PHONE_SETTINGS_DESKTOP=1 also at desktop width. PHONE_SETTINGS_REPORT=1
// lists every finding without failing. Runners that pass no environment of
// their own can put the same in `tmp/phone-settings.<PORT>.json` or else
// `tmp/phone-settings.json` (in `web/`):
// { "shots", "desktop", "report", "only" }.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const optionsFile = (name) =>
  readFile(new URL(`../tmp/${name}`, import.meta.url), 'utf8').then((text) => JSON.parse(text));
const options = await optionsFile(`phone-settings.${process.env.PORT}.json`)
  .catch(() => optionsFile('phone-settings.json'))
  .catch(() => ({}));
const shots = process.env.PHONE_SETTINGS_SHOTS ?? options.shots;
const desktop = (process.env.PHONE_SETTINGS_DESKTOP ?? String(options.desktop ?? '')) === '1';
const reportOnly = (process.env.PHONE_SETTINGS_REPORT ?? String(options.report ?? '')) === '1';
const only = process.env.PHONE_SETTINGS_ONLY ?? options.only;
const PATIENCE = { timeout: 60_000 };
const HEIGHT = 800;
const WIDTHS = [320, 360];
const SIZES = [100, 130];
const THEMES = ['light', 'dark'];
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const errors = [];
const findings = [];
const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const ROOM_NAME = 'Interdepartmental Coordination Room for the Quarterly Planning Committee';
const SPACE_NAME = 'Northwestern Regional Association of Independent Community Libraries';
const MY_NAME = 'Maximiliana Constantinopoulou-Abernathy of the Wolfeschlegelsteinhausen Family';
const FRIEND_NAME = 'Bartholomew Featherstonehaugh-Cholmondeley the Third';
const DEVICE_NAME = 'Workstation in the Northwest Engineering Laboratory Annex Building';
const PACK_NAME = 'Celebrations, Reactions and Assorted Seasonal Stickers';

/**
 * What is wrong with the layout of the page on the screen now, as short
 * descriptions: text squeezed into a narrow column, a word broken across
 * lines, something reaching past the screen's edge, overlapping controls.
 */
const inspect = (page) =>
  page.evaluate(() => {
    const width = window.innerWidth;
    const problems = [];
    const label = (element) => {
      const text = (element.innerText || element.getAttribute('aria-label') || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      return `${element.tagName.toLowerCase()} "${text}"`;
    };
    const visible = (element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const all = [...document.body.querySelectorAll('*')].filter((element) => {
      const rect = element.getBoundingClientRect();
      // A panel slid off the screen (the menu behind a page) is not shown.
      return rect.width > 0 && rect.height > 0 && rect.right > 1 && rect.left < width - 1;
    });
    const clipped = (element) => {
      for (let up = element.parentElement; up; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX !== 'visible' || style.textOverflow === 'ellipsis') return true;
      }
      return false;
    };
    // Whether the element is what shows at its place on the screen, not
    // something under the page, as the list is while Settings covers it.
    const shown = (element, rect) => {
      const x = (Math.max(rect.left, 0) + Math.min(rect.right, width)) / 2;
      const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, window.innerHeight)) / 2;
      const top = document.elementFromPoint(x, y);
      return !!top && (element === top || element.contains(top) || top.contains(element));
    };
    // Past the edge of the screen.
    all.forEach((element) => {
      if (element instanceof SVGElement && !(element instanceof SVGSVGElement)) return;
      if (!visible(element)) return;
      const rect = element.getBoundingClientRect();
      if (rect.right <= width + 1 && rect.left >= -1) return;
      if ([...element.children].some((c) => c.getBoundingClientRect().right > width + 1)) return;
      if (!shown(element, rect)) return;
      problems.push(
        `past the edge (${Math.round(rect.left)}..${Math.round(rect.right)}): ${label(element)}`
      );
    });
    // Squeezed and broken text.
    const seen = new Set();
    const lookAtText = (node) => {
      const element = node.parentElement;
      const text = node.textContent ?? '';
      if (!element || text.trim().length < 4 || seen.has(element)) return;
      if (element.closest('pre, code, textarea, [contenteditable="true"]')) return;
      if (!visible(element)) return;
      // The width of the text's column, not of an inline piece of it.
      let block = element;
      while (block.parentElement && getComputedStyle(block).display === 'inline') {
        block = block.parentElement;
      }
      const rect = block.getBoundingClientRect();
      if (rect.width === 0 || rect.right <= 1 || rect.left >= width - 1) return;
      const fontSize = parseFloat(getComputedStyle(element).fontSize);
      const range = document.createRange();
      range.selectNodeContents(node);
      const lineTops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
      // Text in a column under two fifths of the screen, wrapping onto three
      // or more lines, is squeezed by what stands beside it.
      if (
        lineTops.size > 2 &&
        (rect.width < fontSize * 4 || rect.width < width * 0.4) &&
        shown(element, rect)
      ) {
        seen.add(element);
        problems.push(`squeezed to ${Math.round(rect.width)} px: ${label(element)}`);
        return;
      }
      const words = /[A-Za-z][a-z]{3,}/g;
      for (let match = words.exec(text); match; match = words.exec(text)) {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        // A word of a long name or address may break; a word of the app's own
        // text never should.
        const after = text[match.index + match[0].length] ?? ' ';
        const before = text[match.index - 1] ?? ' ';
        const partOfToken =
          (/[^\s]/.test(after) && !/[,.;:!?)]/.test(after)) || /[^\s(]/.test(before);
        if (tops.size > 1 && !partOfToken) {
          seen.add(element);
          problems.push(`word broken: "${match[0]}" in ${label(element)}`);
          return;
        }
      }
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) lookAtText(node);
    // Overlapping controls.
    const controls = all.filter(
      (element) =>
        element.matches(
          'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"]'
        ) &&
        visible(element) &&
        !clipped(element)
    );
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i];
        const b = controls[j];
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (w > 2 && h > 2 && !a.contains(b) && !b.contains(a)) {
          problems.push(`overlap: ${label(a)} and ${label(b)}`);
        }
      }
    }
    return [...new Set(problems)];
  });

/** Grows the window until the longest scrolling column fits, for one capture of the whole page. */
const fitHeight = async (page) => {
  const extra = await page.evaluate(() =>
    Math.max(
      0,
      ...[...document.querySelectorAll('*')]
        .filter((element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          if (
            !/(auto|scroll)/.test(style.overflowY) ||
            rect.width === 0 ||
            rect.right <= 1 ||
            rect.left >= window.innerWidth - 1
          )
            return false;
          // Only a column on top: not the timeline under Settings.
          const top = document.elementFromPoint(
            (Math.max(rect.left, 0) + Math.min(rect.right, window.innerWidth)) / 2,
            Math.min(rect.top + 40, window.innerHeight - 1)
          );
          return !!top && element.contains(top);
        })
        .map((element) => element.scrollHeight - element.clientHeight)
    )
  );
  return Math.min(HEIGHT + extra, 8000);
};

const settle = async (page) => {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
  );
  await wait(400);
};

/** Looks at the page shown now in every combination, and captures it. */
const sweep = async (page, group, name) => {
  const slug = `${group}-${name
    .toLowerCase()
    .replace(/&/g, '')
    .replace(/[^a-z0-9]+/g, '-')}`;
  // eslint-disable-next-line no-restricted-syntax
  for (const width of WIDTHS) {
    // eslint-disable-next-line no-restricted-syntax
    for (const size of SIZES) {
      // eslint-disable-next-line no-restricted-syntax
      for (const theme of THEMES) {
        /* eslint-disable no-await-in-loop */
        await page.setViewportSize({ width, height: HEIGHT });
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate((percent) => {
          document.documentElement.style.fontSize = `${percent}%`;
        }, size);
        await settle(page);
        await page.setViewportSize({ width, height: await fitHeight(page) });
        await settle(page);
        const problems = await inspect(page);
        problems.forEach((problem) => {
          const finding = `${slug} ${width} ${size}% ${theme}: ${problem}`;
          findings.push(finding);
          console.log(`finding: ${finding}`);
        });
        if (shots) {
          await page.screenshot({
            path: path.join(shots, `${slug}-${width}-${size}-${theme}.png`),
          });
        }
        /* eslint-enable no-await-in-loop */
      }
    }
  }
  await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '';
  });
};

const captureDesktop = async (page, group, name) => {
  if (!shots) return;
  const slug = `${group}-${name
    .toLowerCase()
    .replace(/&/g, '')
    .replace(/[^a-z0-9]+/g, '-')}`;
  // eslint-disable-next-line no-restricted-syntax
  for (const theme of THEMES) {
    /* eslint-disable no-await-in-loop */
    await page.emulateMedia({ colorScheme: theme });
    await settle(page);
    await page.screenshot({ path: path.join(shots, `desktop-${slug}-1280-${theme}.png`) });
    /* eslint-enable no-await-in-loop */
  }
};

const USER_PAGES = [
  'General',
  'Messages',
  'Media & Uploads',
  'Account',
  'Search',
  'Notifications',
  'Emojis & Stickers',
  'Devices',
  'Developer Tools',
  'About',
];
const ROOM_PAGES = [
  'General',
  'Members',
  'Permissions',
  'Emojis & Stickers',
  'Search Index',
  'Developer Tools',
];
const SPACE_PAGES = ['General', 'Members', 'Permissions', 'Emojis & Stickers', 'Developer Tools'];

try {
  if (shots) await mkdir(shots, { recursive: true });
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, { displayname: MY_NAME });
  await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
    displayname: FRIEND_NAME,
  });
  // A second session of the account, with a long name.
  const other = await device(homeserver, accounts[0]);
  await other.put(`/devices/${encodeURIComponent(other.deviceId)}`, { display_name: DEVICE_NAME });
  await me.setAccountData('m.ignored_user_list', { ignored_users: { '@spammer:example.org': {} } });
  const picture = await me.upload(png(64, [40, 120, 200]));
  const pack = {
    pack: { display_name: PACK_NAME, avatar_url: picture },
    images: { partyhorn: { url: picture, body: 'party horn with streamers' } },
  };
  await me.setAccountData('im.ponies.user_emotes', pack);
  const room = await me.createRoom({
    name: ROOM_NAME,
    topic:
      'Agenda, minutes and follow-up items for the committee that coordinates quarterly planning across every department.',
    preset: 'private_chat',
    invite: [friend.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await friend.join(room);
  await me.setState(room, 'im.ponies.room_emotes', 'celebrations', pack);
  const space = await me.createRoom({
    name: SPACE_NAME,
    topic: 'Book swaps, reading circles and volunteer schedules for every branch in the region.',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    invite: [friend.userId],
  });
  await friend.join(space);
  await me.setState(space, 'm.space.child', room, { via: [me.server] });
  await me.setState(space, 'im.ponies.room_emotes', 'celebrations', pack);

  const context = await browser.newContext({
    viewport: { width: WIDTHS[0], height: HEIGHT },
    hasTouch: true,
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await keepLinkPreviewsOff(page);
  // The dev server's query devtools button is not part of the app.
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '.tsqd-parent-container { display: none !important; }';
      document.head.append(style);
    });
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem('settings', JSON.stringify({ ...stored, developerTools: true }));
  });
  await page.reload();
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await button('Login').click();
  await page.getByTestId('account-tab').waitFor(PATIENCE);
  // This session gets a long name too.
  const mine = await eventually(async () => {
    const { devices } = await me.get('/devices');
    return devices.find(
      (d) => ![me.deviceId, other.deviceId, friend.deviceId].includes(d.device_id)
    );
  }, PATIENCE);
  await me.put(`/devices/${encodeURIComponent(mine.device_id)}`, {
    display_name: `${DEVICE_NAME} (this browser)`,
  });
  // The prompt to verify this session would cover the pages; it is answered
  // later, from Devices.
  const later = page.getByRole('button', { name: /Later|Not now|Skip/ });
  if (
    await later
      .first()
      .isVisible()
      .catch(() => false)
  )
    await later.first().click();

  /** Opens one page from a settings menu, looks at it and goes back to the menu. */
  const visit = async (group, name, ready) => {
    if (only && !`${group}-${name}`.toLowerCase().includes(only)) return;
    await button(name).first().click(PATIENCE);
    await ready();
    await settle(page);
    await sweep(page, group, name);
    await page.goBack();
    await button(name).first().waitFor(PATIENCE);
    await settle(page);
  };
  const heading = (text) => async () => {
    // Attached, not visible: a squeezed title may have no width at all.
    await page
      .getByText(text, { exact: true })
      .last()
      .waitFor({ state: 'attached', ...PATIENCE });
    await wait(500);
  };
  const userReady = {
    General: heading('24-Hour Time Format'),
    Messages: heading('Message Layout'),
    'Media & Uploads': async () => {
      // Quality and the categories show while compression is on.
      await heading('Compress images on upload')();
      // Before this sweep the title was squeezed to nothing: it need not be visible.
      const quality = page.getByText('Quality', { exact: true });
      if ((await quality.count()) === 0) {
        await page
          .getByText('Compress images on upload', { exact: true })
          .filter({ visible: true })
          .locator('xpath=../..')
          .getByRole('switch')
          .click();
      }
      await quality.first().waitFor({ state: 'attached', ...PATIENCE });
    },
    Account: heading(me.userId),
    Search: async () => wait(1500),
    Notifications: heading('All Messages'),
    'Emojis & Stickers': heading(PACK_NAME),
    Devices: heading(DEVICE_NAME),
    'Developer Tools': heading('Enable Developer Tools'),
    About: async () => page.getByRole('link', { name: 'Cinny', exact: true }).waitFor(PATIENCE),
  };

  // Settings.
  await page.getByTestId('account-tab').click();
  await button('General').first().waitFor(PATIENCE);
  // eslint-disable-next-line no-restricted-syntax
  for (const name of USER_PAGES) {
    // eslint-disable-next-line no-await-in-loop
    await visit('settings', name, userReady[name]);
  }
  await page.goBack();

  // The room's settings.
  const roomReady = {
    General: heading('Room Access'),
    Members: async () =>
      page
        .getByTestId('members-drawer')
        .locator(`[data-user-id="${friend.userId}"]`)
        .last()
        .waitFor(PATIENCE),
    Permissions: heading('Default Power'),
    'Emojis & Stickers': heading(PACK_NAME),
    'Search Index': async () => wait(1500),
    'Developer Tools': async () => wait(1500),
  };
  await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
  await page.getByTestId('room-title').getByText(ROOM_NAME).waitFor(PATIENCE);
  await button('More options').click(PATIENCE);
  await button('Room Settings').click(PATIENCE);
  // eslint-disable-next-line no-restricted-syntax
  for (const name of ROOM_PAGES) {
    // eslint-disable-next-line no-await-in-loop
    await visit('room', name, roomReady[name]);
  }

  // The space's settings.
  const spaceReady = { ...roomReady, General: heading('Space Access') };
  await page.goto(`${base}/#/${encodeURIComponent(space)}/`);
  await page.getByText(SPACE_NAME, { exact: true }).first().waitFor(PATIENCE);
  await button('Space options').click(PATIENCE);
  await button('Space Settings').click(PATIENCE);
  // eslint-disable-next-line no-restricted-syntax
  for (const name of SPACE_PAGES) {
    // eslint-disable-next-line no-await-in-loop
    await visit('space', name, spaceReady[name]);
  }

  // The same pages at desktop width, captured to compare.
  if (desktop && shots) {
    await page.setViewportSize({ width: 1280, height: HEIGHT });
    const pages = [
      {
        group: 'settings',
        names: USER_PAGES,
        ready: userReady,
        open: async () => {
          await page.goto(`${base}/#/home/`);
          await page.getByTestId('account-tab').click(PATIENCE);
        },
      },
      {
        group: 'room',
        names: ROOM_PAGES,
        ready: roomReady,
        open: async () => {
          await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
          await page.getByTestId('room-title').getByText(ROOM_NAME).waitFor(PATIENCE);
          await button('More options').click(PATIENCE);
          await button('Room Settings').click(PATIENCE);
        },
      },
      {
        group: 'space',
        names: SPACE_PAGES,
        ready: spaceReady,
        open: async () => {
          await page.goto(`${base}/#/${encodeURIComponent(space)}/`);
          await page.getByText(SPACE_NAME, { exact: true }).first().waitFor(PATIENCE);
          await button('Space options').click(PATIENCE);
          await button('Space Settings').click(PATIENCE);
        },
      },
    ];
    /* eslint-disable no-await-in-loop, no-restricted-syntax */
    for (const { group, names, ready, open } of pages) {
      // Close what the last group left open.
      await page.goto(`${base}/#/home/`);
      await page.reload();
      await page.getByTestId('account-tab').waitFor(PATIENCE);
      await wait(2000);
      if ((await page.locator('#portalContainer [role="dialog"]').count()) > 0) {
        console.log('desktop: a dialog was open after the reload; closing it');
        await page.keyboard.press('Escape');
      }
      await open();
      const wanted = names.filter(
        (name) => !only || `${group}-${name}`.toLowerCase().includes(only)
      );
      for (const name of wanted) {
        await page
          .locator('#portalContainer')
          .getByRole('button', { name, exact: true })
          .first()
          .click(PATIENCE);
        await ready[name]();
        await settle(page);
        await captureDesktop(page, group, name);
        // The member list opens over the page; start again without it.
        if (name === 'Members') {
          await page.goto(`${base}/#/home/`);
          await page.reload();
          await page.getByTestId('account-tab').waitFor(PATIENCE);
          await wait(2000);
          await open();
        }
      }
    }
    /* eslint-enable no-await-in-loop, no-restricted-syntax */
  }

  if (!reportOnly) assert.deepEqual(findings, [], 'layout problems at phone width');
  assert.deepEqual(errors, []);
  console.log(
    `phone settings: ${
      USER_PAGES.length + ROOM_PAGES.length + SPACE_PAGES.length
    } pages at phone width, ${findings.length} findings`
  );
} finally {
  await browser.close();
}
