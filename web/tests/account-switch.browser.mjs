// Samples every animation frame around account switches in one tab, against
// a test homeserver: two or three accounts signed in together, switched to
// a space at its last room, to Home, to a room, at the same address, many
// times in a row, and back with the browser's Back. No frame may show the
// loading screen, lose the rail or the content, or show one account's
// address or rooms under another. Messages and read receipts go out as the
// account on the screen. Pass `--measure` to print the frames without
// asserting them.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { answerConfig } from './support/clientConfig.mjs';
import { device, goOnUnverified, keepLinkPreviewsOff, png, say } from './support/homeserver.mjs';
import { logOut } from './support/openSettings.mjs';

// Options also come from `tmp/account-switch.<PORT>.json` or else
// `tmp/account-switch.json` (in `web/`), for runners that pass no environment
// of their own: { "accounts", "widths", "measure", "pictureAccounts", "screenshots" }.
// pictureAccounts can select one { homeserver, user, password } per server for
// the picture checks. The rest of the suite uses one server for its shared room.
const optionsFile = (name) =>
  readFile(new URL(`../tmp/${name}`, import.meta.url), 'utf8').then((text) => JSON.parse(text));
const options = await optionsFile(`account-switch.${process.env.PORT}.json`)
  .catch(() => optionsFile('account-switch.json'))
  .catch(() => ({}));
const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const allAccounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const count = Number(process.env.ACCOUNT_SWITCH_ACCOUNTS ?? options.accounts ?? 3);
if (!homeserver || allAccounts.length < count) {
  console.log(`skipped: DIRAC_TEST_HOMESERVER and ${count} DIRAC_TEST_ACCOUNTS are not set`);
  process.exit(0);
}
const accounts = allAccounts.slice(0, count);
// Writes in the shared room as someone who is signed in nowhere in the page.
const outsiderAccount = allAccounts[count];
if (!outsiderAccount) {
  console.log(`skipped: ${count + 1} DIRAC_TEST_ACCOUNTS are needed (one writes from outside)`);
  process.exit(0);
}
const widths = String(process.env.ACCOUNT_SWITCH_WIDTHS ?? options.widths ?? '1280,390')
  .split(',')
  .map(Number);
const measure = process.argv.includes('--measure') || !!options.measure;
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const PATIENCE = { timeout: 60_000 };
const people = ['Avery', 'Morgan', 'Robin'];

const dismissVerification = async (page) => {
  await goOnUnverified(page);
  const done = page
    .getByTestId('recovery-dialog')
    .filter({ hasText: 'Device Verified' })
    .getByRole('button', { name: 'Done', exact: true });
  await page.addLocatorHandler(done, async () => {
    await done.click({ timeout: 10_000 }).catch(async (error) => {
      if (await done.isVisible()) throw error;
    });
  });
};

/** Runs `check` until it stops throwing, or throws its last failure. */
const until = async (check, { timeout } = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
};

/**
 * Signs a further account in with Add Account, from the rail's tile, over
 * the open account's page; the new account opens at its Home.
 */
const addAccount = async (page, { user, password, homeserver: server }) => {
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  const username = dialog.locator('input[name="usernameInput"]');
  await username.waitFor(PATIENCE);
  if (server && server !== homeserver) {
    const oldInput = await username.elementHandle(PATIENCE);
    await dialog.locator('button[aria-pressed]').first().click(PATIENCE);
    await page.locator(`[data-server="${server}"]`).click(PATIENCE);
    await page.waitForFunction(
      (picked) =>
        new URLSearchParams(location.hash.split('?')[1]).get('addAccountServer') === picked,
      server,
      PATIENCE
    );
    await page.waitForFunction((input) => !input.isConnected, oldInput, PATIENCE);
    await oldInput.dispose();
  }
  // The dialog can rebuild the form while looking up the selected server.
  // Enter both fixture values and submit on the same form.
  await username.evaluate(
    (input, values) => {
      const userInput = /** @type {HTMLInputElement} */ (input);
      const form = userInput.form;
      const passwordInput = /** @type {HTMLInputElement} */ (
        form.elements.namedItem('passwordInput')
      );
      userInput.value = values.user;
      passwordInput.value = values.password;
      form.requestSubmit();
    },
    { user, password },
    PATIENCE
  );
  await dialog.waitFor({ state: 'detached', ...PATIENCE }).catch(async (error) => {
    console.error(`Add Account stayed open: ${await dialog.innerText()}`);
    throw error;
  });
  // The dialog closes a moment before the new account shows: a click on the
  // rail meanwhile is undone when it does.
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    PATIENCE
  );
};

const errors = [];
const consoleLines = [];

const fillLogin = async (page, user, password, server = homeserver) => {
  const expected = `${base}/#/login/${encodeURIComponent(server)}/`;
  await page.waitForURL((url) => `${url.href}/`.startsWith(expected), PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

/** Rooms for each account, each named after its owner so no two look alike. */
const seed = async () => {
  const devices = [];
  for (const [index, account] of accounts.entries()) {
    const me = await device(homeserver, account);
    const who = people[index];
    const space = await me.createRoom({
      name: `${who}'s Studio`,
      creation_content: { type: 'm.space' },
    });
    const lounge = await me.createRoom({ name: `${who}'s Lounge` });
    const garden = await me.createRoom({ name: `${who}'s Garden` });
    for (const child of [lounge, garden]) {
      await me.setState(space, 'm.space.child', child, { via: [me.server] });
      await me.setState(child, 'm.space.parent', space, { via: [me.server], canonical: true });
    }
    // The second account has many spaces, so that the rail scrolls.
    const clubs = [];
    if (index === 1) {
      for (let extra = 1; extra <= 5; extra += 1) {
        clubs.push(
          await me.createRoom({
            name: `${who}'s Club ${extra}`,
            creation_content: { type: 'm.space' },
          })
        );
      }
      // Two of them in a folder, in the order the account saved.
      await me.setAccountData('in.cinny.spaces', {
        sidebar: [space, { id: 'folder-clubs', name: 'Clubs', content: clubs.slice(0, 2) }],
      });
    }
    const notes = await me.createRoom({ name: `${who}'s Notes` });
    await me.send(lounge, `${who} says hello in the lounge`);
    await me.send(garden, `${who} waters the garden`);
    await me.send(notes, `${who} keeps notes`);
    const pictures = await seedRailPictures(me, space, index);
    devices.push({ me, who, space, lounge, garden, notes, clubs, pictures });
  }
  // One room every account is in, at the same address in each.
  const [first, ...others] = devices;
  const hall = await first.me.createRoom({ name: 'Shared Hall', preset: 'public_chat' });
  for (const other of others) await other.me.join(hall);
  const outsider = await device(homeserver, outsiderAccount);
  await outsider.join(hall);
  await first.me.send(hall, 'welcome to the hall');
  return { devices, hall, outsider };
};

const titlesOf = (entry) => [
  `${entry.who}'s Lounge`,
  `${entry.who}'s Garden`,
  `${entry.who}'s Notes`,
  `${entry.who}'s Studio`,
];

/**
 * Runs a switch in the page and samples every frame from just before it
 * until 300 ms after it settled. `run` is evaluated in the page and returns
 * the switch's outcome.
 */
const sampleSwitch = async (page, run, arg) => {
  return page.evaluate(
    async ({ source, input }) => {
      const frames = [];
      const began = performance.now();
      const visible = (selector) =>
        [...document.querySelectorAll(selector)].some((element) => {
          if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
            return false;
          }
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.right > 0 &&
            rect.left < innerWidth &&
            rect.bottom > 0 &&
            rect.top < innerHeight
          );
        });
      const take = () => {
        const layout = document.querySelector('[data-testid="client-layout"]');
        const rail = document.querySelector('[data-testid="client-rail"]');
        const content = rail?.nextElementSibling ?? layout?.lastElementChild;
        const shownTitle = [...document.querySelectorAll('[data-testid="room-title"]')].find(
          (element) => element.checkVisibility()
        );
        frames.push({
          t: Math.round(performance.now() - began),
          account: document.documentElement.dataset.account ?? null,
          url: document.documentElement.dataset.path ?? null,
          // What the address bar says (the router keeps the path in the
          // fragment), and whether the page can be used in this frame.
          bar: decodeURIComponent(location.hash.replace(/^#/, '')),
          usable: !document.querySelector('[data-testid="client-layout"]')?.closest('[inert]'),
          loading:
            !!document.querySelector('[data-testid="splash-brand"]') ||
            !!document.querySelector('[data-testid="client-restarting"]'),
          layout: !!layout,
          rail: visible('[data-testid="client-rail"] button'),
          content: (content?.textContent?.trim().length ?? 0) > 0,
          nav: visible('[data-room-id], [data-testid="space-room-list"]'),
          title: shownTitle?.textContent?.trim() ?? null,
          timeline: visible(
            '[data-message-id], [data-item-id], [data-room-intro], [data-timeline-loading], [data-testid="timeline-handoff"]:not(:empty)'
          ),
          groups: document.querySelectorAll('[data-testid="account-group"]').length,
          // On a phone: where the page has slid, the room list beside the
          // rail open or covered.
          panel: (() => {
            const page = document.querySelector('[data-testid="client-content"]');
            if (!page?.parentElement) return null;
            const x = new DOMMatrixReadOnly(getComputedStyle(page).transform).m41;
            if (x <= 0.5) return 'closed';
            return x >= page.parentElement.clientWidth - 57 ? 'open' : 'moving';
          })(),
          ...(() => {
            const box = document.querySelector('[data-testid="rail-scroll"]');
            return box
              ? {
                  railTop: Math.round(box.scrollTop),
                  keptTop: box.dataset.keptTop ?? null,
                  railMax: Math.round(box.scrollHeight - box.clientHeight),
                }
              : { railTop: null, railMax: null };
          })(),
        });
      };
      let settledAt;
      const sampling = new Promise((resolve) => {
        const next = () => {
          take();
          if (settledAt !== undefined && performance.now() - settledAt > 300) resolve();
          else requestAnimationFrame(next);
        };
        next();
      });
      // eslint-disable-next-line no-new-func
      const action = new Function('input', `return (${source})(input);`);
      const outcome = await action(input);
      settledAt = performance.now();
      await sampling;
      return { outcome, frames };
    },
    { source: run.toString(), input: arg }
  );
};

const switchIn = (input) => window.diracSwitchAccount(input.account, input.destination);

const compress = (frames) =>
  frames.filter((frame, index) => {
    if (!index) return true;
    const same = (one) => JSON.stringify({ ...one, t: 0 });
    return same(frame) !== same(frames[index - 1]);
  });

/**
 * @typedef {object} FrameRules
 * @property {string} from
 * @property {string} to
 * @property {string | undefined} fromUrl
 * @property {string | undefined} toUrl
 * @property {(userId: string | null) => string[]} foreign
 * @property {boolean} rail
 * @property {string} [ownTitle]
 */

/**
 * Checks the frames of a switch from `from` to `to`: never the loading
 * screen, the frame and content always there, the old account only at its
 * old address and the new one only at its new address, never back, and no
 * title of another account's rooms.
 */
/** @param {string} label @param {any[]} frames @param {FrameRules} rules */
const checkFrames = (label, frames, { from, to, fromUrl, toUrl, foreign, rail, ownTitle }) => {
  const problems = [];
  const toSeen = frames.findIndex((frame) => frame.account === to);
  frames.forEach((frame, index) => {
    const note = (what) => problems.push(`${what} at ${frame.t} ms`);
    if (frame.loading) note('loading screen');
    if (!frame.layout) note('no client frame');
    if (rail && !frame.rail) note('no rail');
    if (!frame.content) note('blank content');
    if (frame.account !== from && frame.account !== to) note(`account ${frame.account}`);
    if (toSeen >= 0 && index > toSeen && frame.account !== to) note('back to the old account');
    if (frame.account === from && from !== to && frame.url !== fromUrl) {
      note(`old account at ${frame.url}`);
    }
    if (frame.account === to && toUrl && frame.url !== toUrl) note(`new account at ${frame.url}`);
    // The address bar never names the other account's address while the
    // account on screen can be used.
    const same = (x, y) =>
      (x ?? '').replace(/\/+$/, '') === decodeURIComponent(y ?? '').replace(/\/+$/, '');
    if (frame.usable && frame.url && !same(frame.bar.split('?')[0], frame.url.split('?')[0])) {
      note(
        `${frame.account === from ? 'old' : 'new'} account usable at ${
          frame.url
        } while the address is ${frame.bar}`
      );
    }
    if (frame.title && foreign(frame.account).includes(frame.title)) {
      note(`${frame.account} shows "${frame.title}"`);
    }
    if (frame.groups !== frames[0].groups) note(`${frame.groups} account groups`);
    // The rail stays where it was, unless its content leaves no room to.
    const kept =
      frames[0].railTop === null ? null : Math.min(frames[0].railTop, frame.railMax ?? 0);
    if (frame.railTop !== kept) note(`rail scrolled to ${frame.railTop} of ${frame.railMax}`);
    if (ownTitle && frame.account === to && index > toSeen && frame.title !== ownTitle) {
      if (frame.title !== null || !frame.timeline) note(`title ${frame.title}`);
    }
  });
  // On a phone the panel moves once at most: it opens or it closes, and a
  // switch between two lists keeps it open.
  const ends = frames
    .map((frame) => frame.panel)
    .filter((panel) => panel === 'open' || panel === 'closed')
    .filter((panel, at, all) => !at || panel !== all[at - 1]);
  if (ends.length > 2) problems.push(`the panel went ${ends.join(' > ')}`);
  console.log(
    `${label}: ${frames.length} frames; ${problems.length} problems; ${JSON.stringify(
      compress(frames)
    )}`
  );
  if (!measure) assert.deepEqual(problems, [], label);
  assert.ok(toSeen >= 0 || from === to, `${label}: the account switched to never showed`);
};

const shownAccount = (page) => page.evaluate(() => document.documentElement.dataset.account);

const sampleRailPictures = (page, input) =>
  page.evaluate(async ({ clicks, expected, capture, background }) => {
    const rail = '[data-testid="rail-scroll"]';
    const group = '[data-testid="account-group"]';
    const home = ':is([data-testid="home-tab"], [data-testid="account-home"])';
    const keyOf = (tile) =>
      JSON.stringify([tile.closest(group).dataset.account, tile.dataset.id ?? 'home']);
    const imageVisible = (image) => {
      if (!image.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
      const { top, bottom, left, right, width, height } = image.getBoundingClientRect();
      const clip = image.closest(rail).getBoundingClientRect();
      return (
        width > 0 &&
        height > 0 &&
        top < Math.min(clip.bottom, innerHeight) &&
        bottom > Math.max(clip.top, 0) &&
        left < Math.min(clip.right, innerWidth) &&
        right > Math.max(clip.left, 0)
      );
    };
    const painted = () => {
      const pictures = new Map();
      document
        .querySelectorAll(`${rail} ${group} :is(${home}, button[data-id])`)
        .forEach((tile) => {
          const images = [...tile.querySelectorAll('img')].filter(imageVisible);
          const ready = images.filter((image) => image.complete && image.naturalWidth > 0);
          if (ready.length) pictures.set(keyOf(tile), ready.length);
        });
      return pictures;
    };
    const before = painted();
    if (before.size < expected)
      throw new Error(`Only ${before.size} of ${expected} pictures painted`);
    const add = document.querySelector('[data-testid="add-account-tab"]');
    const addIcon = add.querySelector('svg');
    const frames = [];
    let finished;
    let captured = false;
    const began = performance.now();
    const sampling = new Promise((resolve) => {
      const next = () => {
        const now = painted();
        const missing = [...before]
          .filter(([key, size]) => (now.get(key) ?? 0) < size)
          .map(([key]) => key);
        const addTile = document.querySelector('[data-testid="add-account-tab"] svg');
        const addMissing = !addTile?.checkVisibility() || addTile.innerHTML !== addIcon.innerHTML;
        if (missing.length && capture && !captured) {
          captured = true;
          Reflect.get(window, 'captureRailPictureFlash')();
        }
        frames.push({ t: Math.round(performance.now() - began), missing, addMissing });
        if (finished !== undefined && performance.now() - finished >= 1000) resolve();
        else requestAnimationFrame(next);
      };
      next();
    });
    if (background) {
      await Reflect.get(window, 'renameBackgroundSpace')();
      const deadline = performance.now() + 10_000;
      await new Promise((resolve, reject) => {
        const next = () => {
          if (
            document.querySelector(
              `button[data-id="${CSS.escape(background.space)}"][aria-label="${CSS.escape(
                background.name
              )}"]`
            )
          )
            resolve();
          else if (performance.now() > deadline) reject(new Error('Background space did not sync'));
          else requestAnimationFrame(next);
        };
        requestAnimationFrame(next);
      });
    }
    for (const { account, tile } of clicks) {
      const selector = tile === 'home' ? home : `button[data-id="${CSS.escape(tile)}"]`;
      const target = document.querySelector(
        `${group}[data-account="${CSS.escape(account)}"] ${selector}`
      );
      if (!target) throw new Error('Switch tile missing');
      target.click();
      const deadline = performance.now() + 10_000;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve, reject) => {
        const next = () => {
          if (document.documentElement.dataset.account === account) resolve();
          else if (performance.now() > deadline) reject(new Error('Account did not switch'));
          else requestAnimationFrame(next);
        };
        requestAnimationFrame(next);
      });
    }
    finished = performance.now();
    await sampling;
    return { frames, pictures: before.size, captured };
  }, input);

const seedRailPictures = async (me, space, index) => {
  const profile = await me.upload(png(96, [60, 130 + index * 30, 190]));
  const spacePicture = await me.upload(png(96, [180, 90 + index * 40, 100]));
  await me.setAvatar(profile);
  await me.setState(space, 'm.room.avatar', '', { url: spacePicture });
  return {
    me,
    account: me.userId,
    space,
    mediaIds: [profile, spacePicture].map((mxc) => mxc.split('/').at(-1)),
  };
};

const checkRailPictures = async (page, entries, checkBackground = false) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    const trace = { requests: [], revoked: [], attachedRevocations: [] };
    Reflect.set(window, 'railPictureTrace', trace);
    const originalFetch = window.fetch;
    window.fetch = (...args) => {
      const input = args[0];
      const { pathname, searchParams } = new URL(
        input instanceof Request ? input.url : input,
        location.href
      );
      // In the size of the rail: the page of a space shows its picture larger.
      if (pathname.includes('/media/thumbnail/') && searchParams.get('width') === '64') {
        trace.requests.push(pathname);
      }
      return originalFetch(...args);
    };
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => {
      trace.revoked.push(url);
      if ([...document.images].some((image) => image.src === url)) {
        trace.attachedRevocations.push(url);
      }
      revoke(url);
    };
  });
  // Reload with empty decoded and persistent avatar caches, while retaining
  // the Matrix sign-ins. Wait for the first pictures before looking for a flash.
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('dirac-avatar-media');
        request.onsuccess = () => resolve(undefined);
        request.onerror = () => reject(request.error);
      })
  );
  await page.reload();
  const [a, b] = entries;
  const expected = entries.length * 2;
  for (const { account, space } of entries) {
    const group = page.locator(`[data-testid="account-group"][data-account="${account}"]`);
    for (const tile of [
      group.locator(':is([data-testid="home-tab"], [data-testid="account-home"])'),
      group.locator(`button[data-id="${space}"]`),
    ]) {
      await tile.locator('img[data-image-loaded="true"]').waitFor(PATIENCE);
    }
  }
  const cold = (await shownAccount(page)) === a.account ? b : a;
  const warm = cold === a ? b : a;
  let screenshot;
  let phase;
  if (options.screenshots) {
    await page.exposeBinding('captureRailPictureFlash', () => {
      screenshot = page
        .screenshot({
          path: `${options.screenshots}/${browserName}-${entries.length}-${phase}.png`,
          timeout: 5000,
        })
        .catch((error) => console.error(`Flash screenshot: ${error.message}`));
    });
  }
  const trace = () => page.evaluate(() => Reflect.get(window, 'railPictureTrace'));
  const initial = await trace();
  assert.ok(initial.requests.length > 0, 'the rail asked for its pictures');
  const problems = [];
  const scenarios = [
    ['first-after-reload', [{ account: cold.account, tile: 'home' }]],
    ['other-account-space', [{ account: warm.account, tile: warm.space }]],
    [
      'rapid-switches',
      [
        { account: cold.account, tile: 'home' },
        { account: warm.account, tile: warm.space },
        { account: cold.account, tile: 'home' },
      ],
    ],
  ];
  const background = { space: warm.space, name: 'After-school Workshop' };
  if (checkBackground) {
    await page.exposeBinding('renameBackgroundSpace', () =>
      warm.me.setState(warm.space, 'm.room.name', '', { name: background.name })
    );
    scenarios.push(['background-sync', []]);
  }
  for (const [label, clicks] of scenarios) {
    phase = label;
    const { frames, pictures, captured } = await sampleRailPictures(page, {
      clicks,
      expected,
      capture: !!options.screenshots,
      background: label === 'background-sync' ? background : undefined,
    });
    if (captured) await screenshot;
    const bad = frames.filter((frame) => frame.missing.length || frame.addMissing);
    console.log(
      `rail pictures ${label}: ${bad.length}/${frames.length} problem frames across ${pictures} pictures`
    );
    if (bad.length) problems.push({ label, frames: bad.length, first: bad[0] });
  }
  if (!measure) assert.deepEqual(problems, [], 'Rail pictures remain painted through every switch');
  const requests = (await trace()).requests.slice(initial.requests.length);
  const mediaIds = new Set(entries.flatMap(({ mediaIds }) => mediaIds));
  assert.deepEqual(
    requests.filter((path) => mediaIds.has(decodeURIComponent(path.split('/').at(-1)))),
    [],
    'No loaded rail picture is fetched again'
  );
  return { trace, active: cold.account };
};

const checkRailPictureRelease = async (page, { trace, active }) => {
  const group = page.locator(`[data-testid="account-group"][data-account="${active}"]`);
  const urls = await group.locator('img').evaluateAll((images) => images.map((image) => image.src));
  assert.ok(urls.length >= 2 && urls.every((url) => url.startsWith('blob:')));
  await logOut(page, PATIENCE);
  await group.waitFor({ state: 'detached', ...PATIENCE });
  await until(async () => {
    const { revoked, attachedRevocations } = await trace();
    assert.ok(
      urls.every((url) => revoked.includes(url)),
      'The signed-out account releases its URLs'
    );
    assert.deepEqual(attachedRevocations, [], 'Displayed pictures never point at revoked URLs');
  });
  console.log(`sign-out released ${urls.length} rail URLs without revoking a displayed image`);
};

const checkRoomPictureReuse = async (page, entries, returnTo) => {
  const warm = new Map();
  for (const { account, room, roomName } of entries) {
    const outcome = await page.evaluate(switchIn, {
      account,
      destination: { kind: 'room', roomId: room },
    });
    assert.equal(outcome.status, 'opened');
    const photo = 'img[data-image-loaded="true"]';
    const pictures = [
      page.locator(`[data-room-id="${room}"] ${photo}`).first(),
      page
        .locator(`[data-testid="room-title"]`, { hasText: roomName })
        .locator('xpath=../..')
        .locator(photo),
      page.locator(`[data-testid="members-drawer"] [data-user-id="${account}"] ${photo}`),
    ];
    if (!(await page.getByTestId('members-drawer').isVisible())) {
      await page.getByRole('button', { name: 'Members', exact: true }).click(PATIENCE);
    }
    const urls = await Promise.all(
      pictures.map(async (picture) => {
        await picture.waitFor(PATIENCE);
        return picture.getAttribute('src');
      })
    );
    warm.set(account, { pictures, urls, room });
  }
  // The account-scoped views remount on each visit. All three picture uses
  // must still resolve to the already loaded object URLs when they return.
  const visit = async (account) => {
    const { pictures, urls, room } = warm.get(account);
    const outcome = await page.evaluate(switchIn, {
      account,
      destination: { kind: 'room', roomId: room },
    });
    assert.equal(outcome.status, 'opened');
    const actual = await Promise.all(
      pictures.map(async (picture) => {
        await picture.waitFor(PATIENCE);
        return picture.getAttribute('src');
      })
    );
    assert.deepEqual(
      actual,
      urls,
      'Room list, room header, and member pictures reuse their loaded URLs'
    );
  };
  for (const { account } of entries.filter((entry) => entry.account !== returnTo))
    await visit(account);
  await visit(returnTo);
  console.log(`room list, header, and member pictures reused on ${entries.length} homeservers`);
};

const runCrossHomeserverPictures = async (browser, pictureAccounts) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await answerConfig(context, {
    defaultHomeserver: 0,
    homeserverList: pictureAccounts.map((account) => account.homeserver),
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  });
  try {
    const page = await context.newPage();
    await dismissVerification(page);
    const entries = [];
    for (const [index, account] of pictureAccounts.entries()) {
      const me = await device(account.homeserver, account);
      const space = await me.createRoom({
        name: `${people[index]}'s Workshop`,
        creation_content: { type: 'm.space' },
      });
      const pictures = await seedRailPictures(me, space, index);
      const roomName = `${people[index]}'s Reading Room`;
      // The room list shows photos for direct chats. Use a self chat so
      // this fixture only needs one account on each homeserver.
      const room = await me.createRoom({ name: roomName, is_direct: true });
      await me.setAccountData('m.direct', { [me.userId]: [room] });
      await me.setState(room, 'm.room.avatar', '', {
        url: await me.upload(png(96, [105, 163, 98 + index * 40])),
      });
      entries.push({ ...pictures, room, roomName });
    }
    const [first, ...others] = pictureAccounts;
    await page.goto(`${base}/#/login/${encodeURIComponent(first.homeserver)}/`);
    await fillLogin(page, first.user, first.password, first.homeserver);
    await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
    for (const account of others) await addAccount(page, account);
    const result = await checkRailPictures(page, entries, true);
    await checkRoomPictureReuse(page, entries, result.active);
    await checkRailPictureRelease(page, result);
  } finally {
    await context.close();
  }
};

const run = async (context, page) => {
  const { devices, hall, outsider } = await seed();
  const byUser = new Map(devices.map((entry) => [entry.me.userId, entry]));
  const allTitles = devices.flatMap(titlesOf);
  const foreign = (userId) => {
    const own = byUser.get(userId);
    return own ? allTitles.filter((title) => !titlesOf(own).includes(title)) : [];
  };

  // The first account signs in on the login page, the others with Add Account.
  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await fillLogin(page, accounts[0].user, accounts[0].password);
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  for (const account of accounts.slice(1)) await addAccount(page, account);
  await checkRailPictures(
    page,
    devices.map(({ pictures }) => pictures)
  );
  // Read receipts go out only from the window that has the focus.
  await page.bringToFront();
  await page.waitForFunction(() => document.hasFocus(), null, PATIENCE);
  await page.waitForFunction(() => typeof window.diracSwitchAccount === 'function');

  const open = async (entry, destination) => {
    const outcome = await page.evaluate(switchIn, { account: entry.me.userId, destination });
    assert.equal(outcome.status, 'opened', JSON.stringify(outcome));
    await page.waitForFunction(
      (userId) => document.documentElement.dataset.account === userId,
      entry.me.userId
    );
    return outcome;
  };
  const titleShows = (title) =>
    page.locator('[data-testid="room-title"]', { hasText: title }).first().waitFor(PATIENCE);

  // Each account has been to its lounge, then to its garden: the garden is
  // the last room of its space. Every account's rooms are synced first.
  for (const entry of devices) {
    await until(async () => {
      const outcome = await page.evaluate(switchIn, {
        account: entry.me.userId,
        destination: { kind: 'room', roomId: entry.lounge },
      });
      assert.equal(outcome.status, 'opened');
    });
    await titleShows(`${entry.who}'s Lounge`);
    await open(entry, { kind: 'room', roomId: entry.garden });
    await titleShows(`${entry.who}'s Garden`);
    await page.getByText(`${entry.who} waters the garden`).first().waitFor(PATIENCE);
  }

  // Another account on the rail, as the first account is open: its picture
  // counts its direct chats, Home rooms and invites; its folder opens and
  // closes in place; Mark as Read from its menu reads as that account only.
  {
    const [a, b] = devices;
    await page.setViewportSize({ width: widths[0], height: 900 });
    await open(a, { kind: 'room', roomId: a.lounge });
    const other = `[data-testid="account-group"][data-account="${b.me.userId}"]`;
    const picture = page.locator(`${other} [data-testid="account-home"]`);
    const badge = picture.getByTestId('unread-badge');
    const count = async () =>
      (await badge.count()) === 0 ? 0 : Number(await badge.getAttribute('data-count'));
    // What Home already counts: the shared room's first message.
    await page.waitForTimeout(2000);
    const base = await count();
    const chat = await outsider.createRoom({
      is_direct: true,
      invite: [b.me.userId],
      preset: 'trusted_private_chat',
    });
    await b.me.join(chat);
    const direct = (await b.me.getAccountData('m.direct').catch(() => ({}))) ?? {};
    await b.me.setAccountData('m.direct', { ...direct, [outsider.userId]: [chat] });
    await outsider.send(chat, 'one for the second account');
    await outsider.send(chat, 'and another');
    await until(async () => assert.equal(await count(), base + 2));
    const invite = await outsider.createRoom({ name: 'Invitation', invite: [b.me.userId] });
    await until(async () => assert.equal(await count(), base + 3));
    assert.equal(await badge.getAttribute('data-highlight'), 'true');

    const folder = page.locator(`${other} [data-folder-id="folder-clubs"]`);
    const club = page.locator(`${other} button[data-id="${b.clubs[0]}"]`);
    await folder.first().waitFor(PATIENCE);
    assert.equal(await club.count(), 0, 'a closed folder shows its spaces in small');
    await folder.first().click();
    await club.waitFor(PATIENCE);
    await page.locator(`${other} [aria-label="Close folder"]`).click();
    await club.waitFor({ state: 'detached', ...PATIENCE });

    await picture.click({ button: 'right' });
    const markRead = page.getByRole('button', { name: 'Mark as Read', exact: true });
    await markRead.click();
    await markRead.waitFor({ state: 'detached', ...PATIENCE });
    // Home is read for the second account; the invite still counts.
    await until(async () => assert.equal(await count(), 1));
    assert.equal(await shownAccount(page), a.me.userId);
    await outsider.post(`/rooms/${encodeURIComponent(invite)}/leave`, {}).catch(() => undefined);

    // Mark Everything as Read reads the rooms of its spaces too, as that
    // account, and the first account stays open.
    const workbench = await outsider.createRoom({ name: 'Workbench', invite: [b.me.userId] });
    await b.me.join(workbench);
    await b.me.setState(b.space, 'm.space.child', workbench, { via: [b.me.server] });
    await outsider.sendEvent(workbench, 'm.room.message', {
      msgtype: 'm.text',
      body: `${b.me.userId}: one in a space of the second account`,
      'm.mentions': { user_ids: [b.me.userId] },
    });
    const spaceTile = page.locator(`${other} button[data-id="${b.space}"]`);
    const spaceBadge = spaceTile.getByTestId('unread-badge');
    await spaceBadge.waitFor(PATIENCE);
    await until(async () => assert.equal(await spaceBadge.getAttribute('data-highlight'), 'true'));
    // With a mention, the space stays on its collapsed account. Read, it
    // slides out and does not come back while the read is on its way; a new
    // mention brings it back, while the account stays collapsed.
    const otherToggle = page.locator(`${other} [data-testid="account-toggle"]`);
    const spaceShown = () =>
      spaceTile.evaluate((element) => !element.closest('[inert]') && element.offsetHeight > 0);
    await otherToggle.click();
    await page
      .locator(`${other} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await page.waitForTimeout(400);
    assert.ok(await spaceShown(), 'the space with a mention went with the collapsed group');
    await picture.click({ button: 'right' });
    await page.getByTestId('mark-everything-read').click();
    await spaceBadge.waitFor({ state: 'detached', ...PATIENCE });
    const samples = await spaceTile.evaluate(async (element) => {
      const shown = () => !element.closest('[inert]') && element.offsetHeight > 0;
      const seen = [];
      for (let i = 0; i < 60; i += 1) {
        seen.push(shown());
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return {
        seen,
        sliding: element.closest('[data-shown]')?.getAttribute('data-animate'),
      };
    });
    const gone = samples.seen.indexOf(false);
    assert.ok(gone >= 0, 'the read space stayed on the collapsed group');
    assert.ok(
      !samples.seen.slice(gone).includes(true),
      `the read space came back: ${samples.seen}`
    );
    assert.equal(samples.sliding, 'true', 'the read space did not slide out');
    await outsider.sendEvent(workbench, 'm.room.message', {
      msgtype: 'm.text',
      body: `${b.me.userId}: and one more`,
      'm.mentions': { user_ids: [b.me.userId] },
    });
    await until(async () => assert.ok(await spaceShown(), 'a new mention did not bring it back'));
    await otherToggle.click();
    await page
      .locator(`${other} [data-testid="account-toggle"][aria-expanded="true"]`)
      .waitFor(PATIENCE);
    await picture.click({ button: 'right' });
    await page.getByTestId('mark-everything-read').click();
    await spaceBadge.waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await shownAccount(page), a.me.userId);
    await b.me.setState(b.space, 'm.space.child', workbench, {});
    await b.me.post(`/rooms/${encodeURIComponent(workbench)}/leave`, {}).catch(() => undefined);
    console.log(
      "a space with a mention stays collapsed, slides out once read and back with a new one; Mark Everything as Read reads another account's space rooms"
    );
  }

  for (const width of widths) {
    const phone = width < 750;
    await page.setViewportSize({ width, height: phone ? 844 : 900 });
    const label = (what) => `${width}px ${accounts.length} accounts: ${what}`;
    const [a, b, c] = devices;
    await open(a, { kind: 'room', roomId: a.lounge });
    await titleShows(`${a.who}'s Lounge`);

    // To another account's space: it opens at the room last open there
    // (on a phone, the space's room list).
    let fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    let sampled = await sampleSwitch(page, switchIn, {
      account: b.me.userId,
      destination: { kind: 'space', spaceId: b.space },
    });
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    let toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    if (!phone)
      assert.match(decodeURIComponent(toUrl), new RegExp(b.garden.replace(/[$.]/g, '\\$&')));
    checkFrames(label('room to a space of another account'), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: phone ? undefined : `${b.who}'s Garden`,
    });

    // To the Home of a third account (or back to the first).
    const third = c ?? a;
    fromUrl = toUrl;
    sampled = await sampleSwitch(page, switchIn, {
      account: third.me.userId,
      destination: { kind: 'home' },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    checkFrames(label('space to Home of another account'), sampled.frames, {
      from: b.me.userId,
      to: third.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: true,
    });

    // To a room of another account, as a notification opens it.
    const fourth = third === a ? b : a;
    fromUrl = toUrl;
    sampled = await sampleSwitch(page, switchIn, {
      account: fourth.me.userId,
      destination: { kind: 'room', roomId: fourth.notes },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    checkFrames(label('Home to a room of another account'), sampled.frames, {
      from: third.me.userId,
      to: fourth.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: `${fourth.who}'s Notes`,
    });

    // At the same address: the room both accounts are in. It shows as the
    // other account, as a step of its own that Back undoes.
    await open(a, { kind: 'room', roomId: hall });
    await titleShows('Shared Hall');
    const historyLength = await page.evaluate(() => history.length);
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await sampleSwitch(page, switchIn, {
      account: b.me.userId,
      destination: { kind: 'room', roomId: hall },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    assert.equal(toUrl, fromUrl);
    assert.equal(await page.evaluate(() => history.length), historyLength + 1);
    checkFrames(label('same address, other account'), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: 'Shared Hall',
    });

    // A message written here goes out as the account on the screen, and
    // its draft stays with it.
    const composer = page.locator('[data-editable-name="RoomInput"]');
    const asB = `from ${b.who} at ${width}px`;
    await say(page, asB);
    await until(async () => {
      const latest = await outsider.latest(hall, 30);
      const sent = latest.find((event) => event.content?.body === asB);
      assert.ok(sent, 'the message reached the room');
      assert.equal(sent.sender, b.me.userId);
    });
    await composer.click();
    await page.keyboard.type(`draft of ${b.who}`);

    // Back returns to the first account at the same room; its composer has
    // no draft of the other account, and what it sends is its own. Later than
    // the page keeps what only the account on the screen had open (3 s).
    await page.waitForTimeout(4_000);
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await sampleSwitch(
      page,
      () =>
        new Promise((resolve) => {
          window.history.back();
          setTimeout(resolve, 800);
        }),
      undefined
    );
    checkFrames(label('Back to the other account'), sampled.frames, {
      from: b.me.userId,
      to: a.me.userId,
      fromUrl,
      toUrl: fromUrl,
      foreign,
      rail: !phone,
      ownTitle: 'Shared Hall',
    });
    await titleShows('Shared Hall');
    assert.ok(!(await composer.innerText()).includes(`draft of ${b.who}`));
    const asA = `from ${a.who} at ${width}px`;
    await say(page, asA);
    await until(async () => {
      const latest = await outsider.latest(hall, 30);
      const sent = latest.find((event) => event.content?.body === asA);
      assert.ok(sent, 'the message reached the room');
      assert.equal(sent.sender, a.me.userId);
    });
    // Forward goes back to the other account, with its draft.
    await page.goForward();
    await page.waitForFunction(
      (userId) => document.documentElement.dataset.account === userId,
      b.me.userId
    );
    await until(async () => assert.ok((await composer.innerText()).includes(`draft of ${b.who}`)));
    await composer.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');

    // Mark as Read acts for the account on the screen: a message arrives in
    // the hall while the first account looks at its own notes; marked read
    // from the second account's room list, the hall is read there and still
    // unread for the first account.
    await open(a, { kind: 'room', roomId: a.notes });
    await titleShows(`${a.who}'s Notes`);
    await outsider.send(hall, `ping at ${width}px`);
    const hallRow = page.locator(`[data-room-id="${hall}"]`).first();
    const unreadIn = async (entry) => {
      await open(entry, { kind: 'home' });
      await hallRow.waitFor(PATIENCE);
      return hallRow.getAttribute('data-highlight');
    };
    await until(async () => assert.equal(await unreadIn(a), 'true'));
    await until(async () => assert.equal(await unreadIn(b), 'true'));
    await hallRow.click({ button: 'right' });
    const markRead = page.getByRole('button', { name: 'Mark as Read', exact: true });
    await markRead.click();
    await markRead.waitFor({ state: 'detached', ...PATIENCE });
    await until(async () => assert.equal(await hallRow.getAttribute('data-highlight'), 'false'));
    // The first account's backend has had time to hear of a read too.
    await page.waitForTimeout(2000);
    assert.equal(await unreadIn(a), 'true', 'the first account did not read the hall');
    await until(async () => assert.equal(await unreadIn(b), 'false'));

    // Many switches in a row: the last one wins, and no frame shows an
    // account that was only passed through.
    if (c) {
      await open(a, { kind: 'room', roomId: a.lounge });
      await titleShows(`${a.who}'s Lounge`);
      fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
      sampled = await sampleSwitch(
        page,
        async (input) => {
          const first = window.diracSwitchAccount(input.b, { kind: 'space', spaceId: input.space });
          const second = window.diracSwitchAccount(input.c, { kind: 'home' });
          return { first: await first, second: await second };
        },
        { b: b.me.userId, c: c.me.userId, space: b.space }
      );
      assert.equal(sampled.outcome.first.status, 'superseded');
      assert.equal(sampled.outcome.second.status, 'opened');
      toUrl = await page.evaluate(() => document.documentElement.dataset.path);
      checkFrames(label('two switches at once'), sampled.frames, {
        from: a.me.userId,
        to: c.me.userId,
        fromUrl,
        toUrl,
        foreign,
        rail: true,
      });
      assert.equal(await shownAccount(page), c.me.userId);
    }

    // The rail itself: another account's space and another account's
    // avatar switch in one click each, the rail scrolled to its end stays
    // there, and a group collapses to its avatar and opens again.
    const group = (entry) => `[data-testid="account-group"][data-account="${entry.me.userId}"]`;
    const railClick = (selector) =>
      sampleSwitch(
        page,
        (target) =>
          new Promise((resolve) => {
            const before = document.documentElement.dataset.account;
            const element = document.querySelector(target);
            if (!element) {
              resolve({ status: 'missing' });
              return;
            }
            element.click();
            const began = performance.now();
            const wait = () => {
              const now = document.documentElement.dataset.account;
              if (now !== before)
                setTimeout(() => resolve({ status: 'opened', account: now }), 400);
              else if (performance.now() - began > 10_000) resolve({ status: 'timeout' });
              else requestAnimationFrame(wait);
            };
            wait();
          }),
        selector
      );
    await open(a, phone ? { kind: 'home' } : { kind: 'room', roomId: a.lounge });
    await page.locator(group(b)).waitFor(PATIENCE);
    // As far down as the rail scrolls, as a turn of the user's wheel does.
    await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="rail-scroll"]');
      if (!rail) return;
      rail.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000 }));
      rail.scrollTop = rail.scrollHeight;
    });
    await page.waitForFunction(() => {
      const rail = document.querySelector('[data-testid="rail-scroll"]');
      return !rail || rail.scrollHeight - rail.clientHeight < 1 || rail.scrollTop > 0;
    });
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await railClick(`${group(b)} button[data-id="${b.space}"]`);
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    if (!phone) await titleShows(`${b.who}'s Garden`);
    checkFrames(label("rail: another account's space"), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: true,
      ownTitle: phone ? undefined : `${b.who}'s Garden`,
    });
    fromUrl = toUrl;
    sampled = await railClick(`${group(a)} [data-testid="account-home"]`);
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    assert.match(toUrl, /^\/home\//);
    checkFrames(label("rail: another account's avatar"), sampled.frames, {
      from: b.me.userId,
      to: a.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone || toUrl === '/home/',
    });
    const toggle = page.locator(`${group(b)} [data-testid="account-toggle"]`);
    await toggle.click();
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    // Its spaces slide shut and can no longer be reached.
    await page.waitForFunction(
      (selector) => {
        const shut = document.querySelector(`${selector} [inert]`);
        return !!shut && shut.getBoundingClientRect().height < 1;
      },
      group(b),
      PATIENCE
    );
    await toggle.click();
    await page.locator(`${group(b)} button[data-id="${b.space}"]`).waitFor(PATIENCE);

    // Pinned, the space stays on the collapsed group, the same tile, while
    // the rest of it (its "+") slides shut; so after a reload and with the
    // account open; unpinned, it goes with the rest.
    const tile = page.locator(`${group(b)} button[data-id="${b.space}"]`);
    const pinEntry = (name) => page.getByRole('button', { name, exact: true });
    const shownTile = () =>
      tile.evaluate((element) => !element.closest('[inert]') && element.offsetHeight > 0);
    await tile.click({ button: 'right' });
    await pinEntry('Pin').click(PATIENCE);
    await pinEntry('Pin').waitFor({ state: 'detached', ...PATIENCE });
    await tile.evaluate((element) => {
      element.dataset.sameTile = 'yes';
    });
    await toggle.click();
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await page.waitForTimeout(400);
    assert.ok(await shownTile(), 'the pinned space went with the collapsed group');
    assert.equal(await tile.getAttribute('data-same-tile'), 'yes', 'the pinned tile was remounted');
    assert.equal(
      await page
        .locator(`${group(b)} [data-testid="create-tab"], ${group(b)} [aria-label="Add"]`)
        .evaluateAll(
          (elements) => elements.filter((element) => !element.closest('[inert]')).length
        ),
      0,
      'the add button stayed on the collapsed group'
    );
    await page.reload();
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await tile.waitFor(PATIENCE);
    assert.ok(await shownTile(), 'the pin was lost on reload');
    await until(() => open(b, { kind: 'home' }));
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await tile.waitFor(PATIENCE);
    assert.ok(await shownTile(), 'the pin was lost with the account open');
    await until(() => open(a, { kind: 'home' }));
    await tile.waitFor(PATIENCE);
    assert.ok(await shownTile(), 'the pin was lost switching back');
    // It is the account's: another device of it sees the pin, and what that
    // device pins and unpins shows here.
    const PINS = 'chat.dirac.pinned_spaces';
    const accountPins = async () => (await b.me.getAccountData(PINS)).room_ids;
    await until(async () => assert.deepEqual(await accountPins(), [b.space]));
    await b.me.setAccountData(PINS, { room_ids: [] });
    await until(async () =>
      assert.equal(await shownTile(), false, 'unpinned elsewhere, it stayed')
    );
    await b.me.setAccountData(PINS, { room_ids: [b.space] });
    await until(async () => assert.ok(await shownTile(), 'pinned elsewhere, it did not show'));
    await tile.click({ button: 'right' });
    await pinEntry('Unpin').click(PATIENCE);
    await page.waitForFunction(
      (selector) => {
        const shut = document.querySelector(`${selector} [inert]`);
        return !!shut && shut.getBoundingClientRect().height < 1;
      },
      group(b),
      PATIENCE
    );
    assert.equal(await shownTile(), false, 'the unpinned space stayed on the collapsed group');
    await until(async () => assert.deepEqual(await accountPins(), []));
    await toggle.click();
    await tile.waitFor(PATIENCE);
    assert.ok(await shownTile());
    console.log(
      'pinned space: stays collapsed, after a reload and a switch, on every device; unpinned, goes'
    );

    // The space that is open stays on its collapsed account, the same tile
    // with its selected mark, also after a reload; it goes once Home is
    // open, comes back when a link opens it, and pinned as well it is there
    // once.
    const selectedMark = () =>
      tile.evaluate(
        (element) =>
          !!(
            element.closest('[data-selected="true"]') ||
            element.querySelector('[data-selected="true"]')
          )
      );
    const visibleTiles = () =>
      page
        .locator(`${group(b)} button[data-id="${b.space}"]`)
        .evaluateAll(
          (elements) =>
            elements.filter((element) => !element.closest('[inert]') && element.offsetHeight > 0)
              .length
        );
    await until(() => open(b, { kind: 'space', spaceId: b.space }));
    await tile.evaluate((element) => {
      element.dataset.sameTile = 'open';
    });
    await toggle.click();
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await page.waitForTimeout(400);
    assert.ok(await shownTile(), 'the open space went with the collapsed group');
    assert.equal(await tile.getAttribute('data-same-tile'), 'open', 'the open tile was remounted');
    assert.ok(await selectedMark(), 'the open space lost its selected mark');
    await page.reload();
    await page
      .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
      .waitFor(PATIENCE);
    await tile.waitFor(PATIENCE);
    await until(async () => assert.ok(await shownTile(), 'the open space went after a reload'));
    assert.ok(await selectedMark(), 'the open space lost its selected mark after a reload');
    await until(() => open(b, { kind: 'home' }));
    await until(async () => assert.equal(await shownTile(), false, 'the space stayed, not open'));
    await page.evaluate((spaceId) => {
      window.location.hash = `#/${encodeURIComponent(spaceId)}/`;
    }, b.space);
    await until(async () => assert.ok(await shownTile(), 'a link to the space did not show it'));
    assert.equal(
      await page
        .locator(`${group(b)} [data-testid="account-toggle"][aria-expanded="false"]`)
        .count(),
      1
    );
    await tile.click({ button: 'right' });
    await pinEntry('Pin').click(PATIENCE);
    await pinEntry('Pin').waitFor({ state: 'detached', ...PATIENCE });
    await page.waitForTimeout(400);
    assert.equal(await visibleTiles(), 1, 'the pinned open space shows more than once');
    await tile.click({ button: 'right' });
    await pinEntry('Unpin').click(PATIENCE);
    await pinEntry('Unpin').waitFor({ state: 'detached', ...PATIENCE });
    assert.ok(await shownTile(), 'the open space went when it was unpinned');
    await until(() => open(b, { kind: 'home' }));
    await until(async () => assert.equal(await shownTile(), false, 'the space stayed, not open'));
    await toggle.click();
    await tile.waitFor(PATIENCE);
    await until(() => open(a, { kind: 'home' }));
    console.log(
      'open space: stays collapsed with its mark and after a reload, goes at Home, a link brings it back, pinned it shows once'
    );

    // A space the account is not in opens its Home; an account not on this
    // device is refused and nothing changes.
    const before = await shownAccount(page);
    const refused = await page.evaluate(switchIn, {
      account: '@nobody:example.org',
      destination: { kind: 'home' },
    });
    assert.equal(refused.status, 'failed');
    assert.equal(refused.reason, 'unknown');
    assert.equal(await shownAccount(page), before);
    const gone = await page.evaluate(switchIn, {
      account: a.me.userId,
      destination: { kind: 'space', spaceId: b.space },
    });
    assert.equal(gone.status, 'opened');
    assert.match(gone.path, /^\/home\/$/);
  }
  if (devices.length === 3) {
    const [a, b, c] = devices;
    const ids = devices.map(({ me }) => me.userId);
    const group = (entry) =>
      page.locator(`[data-testid="account-group"][data-account="${entry.me.userId}"]`);
    const expectOrder = (tab, expected) =>
      tab.waitForFunction(
        (order) =>
          JSON.stringify(
            [...document.querySelectorAll('[data-testid="account-group"]')].map(
              (element) => element.dataset.account
            )
          ) === JSON.stringify(order),
        expected,
        PATIENCE
      );
    await page.setViewportSize({ width: 1280, height: 900 });
    await until(() => open(b, { kind: 'home' }));
    await expectOrder(page, ids);

    const studio = group(b).locator(`button[data-id="${b.space}"]`);
    const club = group(b).locator(`button[data-id="${b.clubs[2]}"]`);
    const spaceIds = () =>
      group(b)
        .locator('button[data-id]')
        .evaluateAll((buttons) => buttons.map((button) => button.dataset.id));
    const firstOrder = await spaceIds();
    await club.dragTo(studio, { targetPosition: { x: 16, y: 1 } });
    await until(async () => assert.equal((await spaceIds())[0], b.clubs[2]));
    const moved = await spaceIds();
    assert.notDeepEqual(moved, firstOrder);
    await club.dragTo(group(a).locator(`button[data-id="${a.space}"]`));
    assert.deepEqual(await spaceIds(), moved);
    assert.equal(await group(a).locator(`button[data-id="${b.clubs[2]}"]`).count(), 0);
    await expectOrder(page, ids);
    console.log('CASE space drag stays within its account: pass');

    const second = await context.newPage();
    await second.goto(page.url());
    await expectOrder(second, ids);
    await page.bringToFront();
    const handle = group(c).getByTestId('account-home');
    const beforeFirst = page.getByTestId('account-drop-gap').first();
    // Keep both ends visible before pressing the mouse. Dragging to an
    // initially clipped locator can scroll the rail during the native drag.
    await page.setViewportSize({ width: 1280, height: 1100 });
    await beforeFirst.scrollIntoViewIfNeeded();
    const captures = process.env.ROOM_TEST_SCREENSHOT;
    const theme = async (colorScheme) => {
      await page.emulateMedia({ colorScheme });
      await page.locator(`html.${colorScheme}-theme`).waitFor(PATIENCE);
    };
    if (captures) {
      await theme('dark');
      await page.screenshot({ path: `${captures}/rail-before.png` });
    }
    const source = await handle.boundingBox();
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    const moveToGap = async (gap) => {
      const box = await gap.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 20 });
      await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
      await gap.locator('xpath=self::*[@data-drop-above="true"]').waitFor(PATIENCE);
    };
    if (captures) {
      await moveToGap(page.getByTestId('account-drop-gap').nth(1));
      await page.screenshot({ path: `${captures}/drop-dark.png` });
      await theme('light');
      await page.screenshot({ path: `${captures}/drop-light.png` });
    }
    await moveToGap(beforeFirst);
    await page.mouse.up();
    const reordered = [ids[2], ids[0], ids[1]];
    await expectOrder(page, reordered);
    await expectOrder(second, reordered);
    if (captures) {
      await theme('dark');
      await page.screenshot({ path: `${captures}/rail-after.png` });
    }
    await second.close();
    await page.reload();
    await expectOrder(page, reordered);
    await group(c).getByTestId('account-home').click();
    await page.waitForFunction(
      (id) =>
        document.documentElement.dataset.account === id &&
        /^\/home\//.test(document.documentElement.dataset.path ?? ''),
      c.me.userId,
      PATIENCE
    );
    console.log('CASE account drag persists and follows across tabs: pass');
  }
  assert.deepEqual(errors, []);
};

const browser = await launchBackendBrowser(browserName);
try {
  if (options.pictureAccounts) {
    await runCrossHomeserverPictures(browser, options.pictureAccounts);
  } else {
    const context = await browser.newContext({ viewport: { width: widths[0], height: 900 } });
    const config = {
      defaultHomeserver: 0,
      homeserverList: [homeserver],
      allowCustomHomeservers: false,
      hashRouter: { enabled: true, basename: '/' },
    };
    await answerConfig(context, config);
    const page = await context.newPage();
    await dismissVerification(page);
    await keepLinkPreviewsOff(page);
    page.on('pageerror', (error) => {
      // WebKit can also emit its resource diagnostics as page errors. The
      // picture checks already require these thumbnails to load and paint.
      if (
        browserName === 'webkit' &&
        /\/_matrix\/client\/v1\/media\/thumbnail\/.* due to access control checks\.$/.test(
          error.message
        )
      )
        return;
      errors.push(error.message);
    });
    page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
    try {
      await run(context, page);
    } catch (error) {
      console.error(['URL', page.url()].join(': '));
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      console.error(['PAGE', text.slice(0, 1500)].join(': '));
      console.error(['ERRORS', JSON.stringify(errors)].join(': '));
      console.error(['CONSOLE', ...consoleLines.slice(-15)].join(' | '));
      throw error;
    }
    console.log(JSON.stringify({ browser: browserName, accounts: accounts.length, widths }));
    await context.close();
  }
} finally {
  await browser.close();
}
