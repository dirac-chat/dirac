// The update tile on the rail, on real production builds swapped the way a
// deployment swaps them (see web-update.browser.mjs): it appears when a newer
// build is deployed (naming its version only when that differs from the one
// running, and otherwise when the build was made), turns amber when the loaded build's files are gone or
// one failed to load, shows a spinner while it reloads, and a click reloads
// every tab into the new build keeping what the user had open, typed,
// attached, was editing and was reading; a tab uploading a file too large
// for the send queue reloads once the upload is done. In light and dark, on a desktop
// window and a phone. `WEB_UPDATE_SHOTS=<dir>` saves a capture of each state.
// Needs two Matrix test accounts; starts its own static server and builds.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';
import { device, eventually, keepLinkPreviewsOff, png } from './support/homeserver.mjs';
import { uploadGate } from './support/uploadGate.mjs';

const { mergeAssets } = await import(
  new URL('../../scripts/web-asset-history.mjs', import.meta.url).href
);

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  throw new Error('Set DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS');
}
// Beside the suite runner's own port when it gives one.
// The app reaches the homeserver through a gate that can hold an upload
// under way, and that says the homeserver takes files over 100 MiB.
const gate = await uploadGate(homeserver, { uploadLimit: 200 * 1024 * 1024 });
const port = Number(
  process.env.WEB_UPDATE_TEST_PORT ?? (process.env.PORT ? Number(process.env.PORT) + 1 : 8109)
);
const shots = process.env.WEB_UPDATE_SHOTS;
const base = `http://127.0.0.1:${port}`;
const PATIENCE = { timeout: 45_000 };
const versions = ['2.0.0-alpha.4', '2.0.0-alpha.5'];

const root = await mkdtemp(join(tmpdir(), 'dirac-web-update-tile-'));
const a = join(root, 'a');
const b = join(root, 'b');
const rawB = join(root, 'b-without-retention');
const sameA = join(root, 'a-rebuilt');
// A build whose tabs speak another protocol to the backend workers.
const c = join(root, 'c-other-protocol');
const serving = join(root, 'live');
const next = join(root, 'next');
const buildFixture = fileURLToPath(new URL('./support/web-update-build.mjs', import.meta.url));
/** @type {Awaited<ReturnType<typeof serveDist>> | undefined} */
let stop;
/** @type {import('playwright-core').Browser | undefined} */
let browser;

async function showBuild(dir) {
  await symlink(dir, next);
  await rename(next, serving);
}

const prepare = (page) =>
  page.addLocatorHandler(page.getByTestId('verify-later'), async (button) => {
    await button.click();
  });
const signIn = async (page, account) => {
  await page.goto(`${base}/#/login/${encodeURIComponent(gate.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);
};
const snapshot = (page) => page.evaluate(() => /** @type {any} */ (window).diracUpdateProbe);
const recheck = (pages) =>
  Promise.all(pages.map((page) => page.evaluate(() => window.dispatchEvent(new Event('focus')))));
const tile = (page) => page.getByTestId('update-tab');
const tileState = (page, state) =>
  page.locator(`[data-testid="update-tab"][data-state="${state}"]`).waitFor(PATIENCE);
const shot = async (page, name, settle = 900) => {
  if (!shots) return;
  // Let the tile's colors, the tooltip's fade and a phone's slide settle.
  await page.waitForTimeout(settle);
  const later = page.getByTestId('verify-later');
  if (await later.isVisible()) {
    // The suite's handler for it may answer first.
    await later.click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(settle);
  }
  await page.screenshot({ path: join(shots, `${name}.png`) });
};
const tooltip = async (page, text) => {
  const shown = page.locator('#portalContainer').getByText(text).last();
  // From off the tile: a click on it closes its tooltip until the pointer
  // comes back. A prompt answered in between (verify-later) moves the
  // pointer away too, so the hover is tried again.
  await eventually(async () => {
    await page.mouse.move(640, 400);
    await tile(page).hover();
    return shown.waitFor({ timeout: 3000 }).then(
      () => true,
      () => false
    );
  }, PATIENCE);
};
const unhover = (page) => page.mouse.move(640, 400);
/**
 * Marks the page, to tell a reloaded one from it, and records the states the
 * tile goes through in the tab's session storage, which the reload keeps.
 */
const mark = (page) =>
  page.evaluate(() => {
    Object.assign(window, { diracOldLoad: true });
    window.sessionStorage.setItem('test.tileStates', '');
    const note = () => {
      const state = document
        .querySelector('[data-testid="update-tab"]')
        ?.getAttribute('data-state');
      const seen = window.sessionStorage.getItem('test.tileStates') ?? '';
      if (state && !seen.endsWith(state)) {
        window.sessionStorage.setItem('test.tileStates', `${seen} ${state}`.trim());
      }
    };
    note();
    new MutationObserver(note).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-state'],
    });
  });
const tileStates = (page) =>
  page.evaluate(() => window.sessionStorage.getItem('test.tileStates')?.split(' '));
const reloadedIntoB = (page) =>
  page.waitForFunction(
    () =>
      !(/** @type {any} */ (window).diracOldLoad) &&
      /** @type {any} */ (window).diracUpdateProbe === null,
    undefined,
    PATIENCE
  );
/** The last warnings and errors of a tab's console, for `evidence`. */
const heard = new WeakMap();
const listen = (page) => {
  const lines = [];
  heard.set(page, lines);
  const note = (line) => {
    lines.push(`${new Date().toISOString().slice(11, 23)} ${line.slice(0, 300)}`);
    if (lines.length > 40) lines.shift();
  };
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) note(message.text());
  });
  page.on('pageerror', (error) => note(`uncaught ${error.message}`));
};
/**
 * What two tabs on different builds stand at, for a hand-over that went
 * wrong: which page still has the keyboard and what it shows, which worker
 * holds or waits for which lock, and what the homeserver has not answered.
 */
const evidence = async (tabs) => {
  const shown = await Promise.all(
    Object.entries(tabs).map(async ([name, page]) => [
      name,
      await page
        .evaluate(() => ({
          composer: document.querySelector('[data-editable-name="RoomInput"]')?.textContent,
          focus: document.activeElement?.outerHTML.slice(0, 120),
          dialog: document.querySelector('[role="dialog"]')?.textContent?.slice(0, 120),
          page: document.body.innerText.slice(-1500),
        }))
        .catch((error) => `no answer: ${error.message}`),
      heard.get(page),
    ])
  );
  const locks = await Object.values(tabs)[0]
    .evaluate(async () => {
      const { held, pending } = await navigator.locks.query();
      const named = (list) =>
        list
          ?.filter(({ name }) => name?.startsWith('dirac-'))
          .map(({ name, mode, clientId }) => `${name} ${mode} ${clientId}`);
      return { held: named(held), pending: named(pending) };
    })
    .catch((error) => `no answer: ${error.message}`);
  const requests = [...gate.open].map(({ at, what }) => `${Date.now() - at} ms ${what}`);
  return JSON.stringify({ shown, locks, requests }, null, 1);
};
/** Notes which parts of the page go away or are made anew from here on (`changedParts`). */
const watchParts = (page) =>
  page.evaluate(() => {
    const parts = {
      composer: '[data-editable-name="RoomInput"]',
      timeline: '[data-testid="timeline"]',
      rail: '[data-testid="home-tab"]',
    };
    const changed = new Set();
    const were = Object.entries(parts).map(([name, query]) => ({
      name,
      query,
      element: document.querySelector(query),
    }));
    const look = () => {
      were.forEach(({ name, query, element }) => {
        if (!element || document.querySelector(query) !== element) changed.add(name);
      });
      if (document.querySelector('[data-testid="client-restarting"]')) changed.add('covered');
    };
    look();
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true });
    Object.assign(window, { diracChangedParts: changed });
  });
const changedParts = (page) =>
  page.evaluate(() => [.../** @type {any} */ (window).diracChangedParts]);
/**
 * Asks for the lock a tab holds while it has a message or an upload in hand
 * (`updateHold.ts`), as one sent at this moment would: it is granted once the
 * older hub, which waits for it already, has had it and stopped.
 */
const holdInHand = (page) =>
  page.evaluate(() => {
    const ask = () =>
      navigator.locks
        .request(
          'dirac-sends-in-hand',
          { mode: 'shared' },
          () => /** @type {any} */ (window).diracInHand
        )
        .catch(() => ask());
    Object.assign(window, {
      diracInHand: new Promise((resolve) => {
        Object.assign(window, { diracLetGo: resolve });
      }),
    });
    ask();
  });
/** The first message reaching into the timeline's view, and how far below its top. */
const topMessage = (page) =>
  page.getByTestId('timeline').evaluate((scroll) => {
    const top = scroll.getBoundingClientRect().top;
    const row = [...scroll.querySelectorAll('[data-message-id]')].find(
      (element) => element.getBoundingClientRect().bottom > top
    );
    return (
      row && {
        id: row.getAttribute('data-message-id'),
        offset: row.getBoundingClientRect().top - top,
      }
    );
  });

try {
  for (const [dir, version, protocol] of [
    [a, versions[0]],
    [b, versions[1]],
    [c, '2.0.0-alpha.6', '9046'],
  ]) {
    execFileSync(process.execPath, [buildFixture, dir, version, ...(protocol ? [protocol] : [])], {
      stdio: 'inherit',
    });
  }
  await cp(b, rawB, { recursive: true });
  const bFiles = new Set(await readdir(join(b, 'assets')));
  const lazyA = (await readdir(join(a, 'assets'))).find((file) => /^EmojiBoard-.*\.js$/.test(file));
  assert.ok(lazyA && !bFiles.has(lazyA), 'A and B must have different emoji picker chunks');
  await showBuild(a);
  stop = await serveDist(serving, port);
  await mergeAssets({ dir: a, origin: base, target: 'staging' });
  await mergeAssets({ dir: b, origin: base, target: 'staging' });
  await mergeAssets({ dir: c, origin: base, target: 'staging' });
  // A later build of A's version, as staging deploys from master: the same
  // files, made 20 minutes before the check, still serving A's.
  await cp(a, sameA, { recursive: true });
  const aBuild = JSON.parse(await readFile(join(a, 'web-build.json'), 'utf8'));
  const rebuiltAt = Date.now() - 20 * 60_000 - 20_000;
  await writeFile(
    join(sameA, 'web-build.json'),
    JSON.stringify({ ...aBuild, builtAt: rebuiltAt, retained: [aBuild.builtAt] })
  );
  if (shots) await mkdir(shots, { recursive: true });

  const [me, second] = await Promise.all(
    accounts.slice(0, 2).map((account) => device(homeserver, account))
  );
  browser = await chromium.launch();

  for (const scheme of /** @type {const} */ (['light', 'dark'])) {
    await showBuild(a);
    const harbor = await me.createRoom({ name: 'Harbor Log', preset: 'public_chat' });
    const railway = await me.createRoom({ name: 'Railway Journal', preset: 'public_chat' });
    await second.join(harbor);
    const notes = [];
    for (let index = 1; index <= 40; index += 1) {
      notes.push(await me.send(harbor, `Harbor note ${index}: the tide and the boats`));
    }
    const asked = notes[11];
    const train = await me.send(railway, 'Train at seven');

    const config = (context) =>
      context.route(`${base}/config.json`, (route) =>
        route.fulfill({
          json: {
            defaultHomeserver: 0,
            homeserverList: [gate.url],
            allowCustomHomeservers: false,
            hashRouter: { enabled: true, basename: '/' },
          },
        })
      );
    const desktop = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: scheme,
    });
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: scheme,
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
    });
    await config(desktop);
    await config(phone);

    const page = await desktop.newPage();
    await prepare(page);
    await keepLinkPreviewsOff(page);
    await signIn(page, accounts[0]);
    const peer = await desktop.newPage();
    await prepare(peer);
    await peer.goto(base);
    await peer.getByTestId('home-tab').waitFor(PATIENCE);
    const hand = await phone.newPage();
    await prepare(hand);
    await keepLinkPreviewsOff(hand);
    await signIn(hand, accounts[1]);
    const all = [page, peer, hand];
    for (const each of all) {
      await each.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
    }

    // The desktop tab reads older messages, answers one and attaches a file.
    await page.bringToFront();
    await page.locator(`[data-room-id="${harbor}"]`).first().click();
    const timeline = page.getByTestId('timeline');
    const askedRow = timeline.locator(`[data-message-id="${asked}"]`);
    await eventually(async () => {
      await timeline.evaluate((scroll) => scroll.scrollBy(0, -400));
      return (await askedRow.count()) > 0 && (await askedRow.isVisible());
    }, PATIENCE);
    await askedRow.scrollIntoViewIfNeeded();
    await timeline.evaluate((scroll) => scroll.scrollBy(0, 120));
    await askedRow.hover();
    await askedRow.getByRole('button', { name: 'Reply', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click();
    await page.keyboard.type('Half a sentence');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles({ name: 'tide-chart.png', mimeType: 'image/png', buffer: png(48, [40, 120, 200]) });
    await page.getByTestId('upload-board').getByText('tide-chart.png').waitFor(PATIENCE);
    await page.waitForTimeout(500);
    const reading = await topMessage(page);
    assert.ok(reading?.id && reading.id !== notes.at(-1), 'the desktop tab reads older messages');

    // The second tab edits a message.
    await peer.bringToFront();
    await peer.locator(`[data-room-id="${railway}"]`).first().click();
    const trainRow = peer.getByTestId('timeline').locator(`[data-message-id="${train}"]`);
    await trainRow.hover(PATIENCE);
    await trainRow.getByRole('button', { name: 'Edit message' }).click();
    const inline = peer.locator('[data-slate-editor]:not([data-editable-name])');
    await inline.waitFor(PATIENCE);
    await inline.click();
    await peer.keyboard.press('End');
    await peer.keyboard.type(' sharp');

    // The phone has a draft in the room, then goes back to the list.
    await hand.locator(`[data-room-id="${harbor}"]`).first().tap();
    await hand.locator('[data-editable-name="RoomInput"]').tap();
    await hand.keyboard.type('From the pier');
    await hand.getByRole('button', { name: 'Back', exact: true }).first().tap();
    await hand.getByTestId('home-tab').waitFor(PATIENCE);

    for (const each of all) assert.equal(await tile(each).count(), 0, 'no tile before an update');
    await page.bringToFront();
    await shot(page, `desktop-${scheme}-0-before`);
    await shot(hand, `phone-${scheme}-0-before`);

    // A build of the same version is deployed: the tile says when it was
    // made, not the version this tab already runs.
    await showBuild(sameA);
    await recheck(all);
    for (const each of all) await tileState(each, 'available');
    assert.deepEqual(await snapshot(page), {
      version: versions[0],
      builtAt: rebuiltAt,
      assetsAvailable: true,
      reloadRequired: false,
    });
    await tooltip(page, 'Update Ready');
    await page
      .locator('#portalContainer')
      .getByText(/^Built 2\d minutes ago · Click to reload$/)
      .waitFor(PATIENCE);
    assert.equal(
      await page.locator('#portalContainer').getByText(versions[0]).count(),
      0,
      'the tooltip names the version already running'
    );
    assert.match(
      (await tile(page).getAttribute('aria-label')) ?? '',
      /^Update Ready\. Built 2\d minutes ago · Click to reload$/
    );
    await shot(page, `desktop-${scheme}-1-same-version-tooltip`);
    await unhover(page);

    // A new version is deployed; this one's files are still served.
    await showBuild(b);
    await recheck(all);
    for (const each of all) await tileState(each, 'available');
    assert.deepEqual(await snapshot(page), {
      version: versions[1],
      builtAt: JSON.parse(await readFile(join(b, 'web-build.json'), 'utf8')).builtAt,
      assetsAvailable: true,
      reloadRequired: false,
    });
    await shot(page, `desktop-${scheme}-1-available`);
    await tooltip(page, 'Update Ready');
    await page.getByText(`Dirac ${versions[1]} · Click to reload`).waitFor(PATIENCE);
    await shot(page, `desktop-${scheme}-2-new-version-tooltip`);
    await unhover(page);
    await shot(hand, `phone-${scheme}-1-available`);
    // Inside a room a phone shows no rail, and no tile.
    await hand.locator(`[data-room-id="${harbor}"]`).first().tap();
    await hand.getByTestId('timeline').waitFor(PATIENCE);
    // The list is a drawer that slides away: the tile is out of sight.
    await eventually(
      () =>
        tile(hand).evaluate((element) => {
          const box = element.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          return (
            x < 0 || x > window.innerWidth || !element.contains(document.elementFromPoint(x, y))
          );
        }),
      PATIENCE
    );
    await shot(hand, `phone-${scheme}-2-room-no-tile`);
    await hand.getByRole('button', { name: 'Back', exact: true }).first().tap();
    await tileState(hand, 'available');

    // The deployment after it no longer serves this build's files.
    await showBuild(rawB);
    await recheck(all);
    for (const each of all) await tileState(each, 'urgent');
    await shot(page, `desktop-${scheme}-3-stale`);
    await tooltip(page, 'Reload to Update');
    await page
      .getByText(
        /^Dirac 2\.0\.0-alpha\.5 is out\. Reload soon: parts of the version open here may stop loading\.$/
      )
      .waitFor(PATIENCE);
    await shot(page, `desktop-${scheme}-4-stale-tooltip`);
    await unhover(page);
    await shot(hand, `phone-${scheme}-3-stale`);

    // The emoji picker, which this build had not loaded yet, fails to load in
    // the second tab; every tab of the build hears it.
    await peer.getByRole('button', { name: 'Emoji', exact: true }).last().click(PATIENCE);
    await eventually(async () => (await snapshot(page))?.reloadRequired === true, PATIENCE);
    await tooltip(page, 'Reload to Update');
    await page.getByText(/Part of Dirac failed to load/).waitFor(PATIENCE);
    await shot(page, `desktop-${scheme}-5-failed-tooltip`);
    await unhover(page);

    // The second tab is uploading a file too large for the send queue to
    // keep across a reload (over 100 MiB): the homeserver's gate holds it.
    gate.mode = 'hold';
    const bigFile = join(root, 'timetable-scan.bin');
    await writeFile(bigFile, randomBytes(101 * 1024 * 1024));
    await peer.bringToFront();
    const peerChooser = peer.waitForEvent('filechooser');
    await peer.getByRole('button', { name: 'Attach' }).click();
    await (await peerChooser).setFiles(bigFile);
    await peer.getByText('timetable-scan.bin').first().waitFor(PATIENCE);
    await peer.locator('[data-editable-name="RoomInput"]').click();
    await peer.keyboard.type('Timetable scan');
    await peer.keyboard.press('Enter');
    await eventually(() => gate.holding === 1, PATIENCE);

    // The click: every tab waits for the upload before any reloads, as the
    // first tab on the new build takes over the backend they share.
    await showBuild(b);
    await mark(page);
    await mark(peer);
    await page.bringToFront();
    await tile(page).click();
    await tileState(page, 'waiting');
    await tileState(peer, 'waiting');
    await tooltip(page, 'Updating');
    await page.getByText(/to finish sending before reloading/).waitFor(PATIENCE);
    await shot(page, `desktop-${scheme}-6-waiting-for-upload`);
    await unhover(page);
    for (const each of [page, peer]) {
      assert.equal(await each.evaluate(() => /** @type {any} */ (window).diracOldLoad), true);
    }
    gate.release('stand-in');
    await reloadedIntoB(page);
    await reloadedIntoB(peer);
    assert.deepEqual(await tileStates(page), ['urgent', 'reloading', 'waiting']);
    await eventually(
      async () =>
        (
          await me.latest(railway, 20)
        ).some(
          (event) =>
            event.content?.body === 'Timetable scan' ||
            event.content?.filename === 'timetable-scan.bin'
        ),
      PATIENCE
    );

    // The room, the answer, the text, the file and the reading position.
    await page.bringToFront();
    const after = page.locator('[data-editable-name="RoomInput"]');
    await after.getByText('Half a sentence').waitFor(PATIENCE);
    await page.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
    assert.equal(
      await page.evaluate(() =>
        document
          .querySelector('[aria-label="Cancel reply"]')
          ?.closest('div')
          ?.textContent?.includes('Harbor note 12')
      ),
      true,
      'the answer is to the same message'
    );
    await page.getByTestId('upload-board').getByText('tide-chart.png').waitFor(PATIENCE);
    assert.ok(page.url().includes(encodeURIComponent(harbor)) || page.url().includes(harbor));
    await eventually(async () => {
      const now = await topMessage(page);
      return now?.id === reading.id && Math.abs(now.offset - reading.offset) <= 4;
    }, PATIENCE).catch(async () => {
      throw new Error(
        `reading ${JSON.stringify(reading)} came back as ${JSON.stringify(await topMessage(page))}`
      );
    });
    await page.getByTestId('upload-board').getByText('tide-chart.png').waitFor(PATIENCE);
    await shot(page, `desktop-${scheme}-7-after`);
    assert.equal(await tile(page).count(), 0, 'no tile on the new build');

    // The edit in the other tab is open again with what was typed.
    const reopened = peer.locator('[data-slate-editor]:not([data-editable-name])');
    await reopened.getByText('Train at seven sharp').waitFor(PATIENCE);

    // The phone, a tab of another browser, reloads on its own tap.
    assert.equal(await tile(hand).count(), 1, 'the phone was not told to reload');
    await recheck([hand]);
    await tileState(hand, 'available');
    await mark(hand);
    await tile(hand).tap();
    await reloadedIntoB(hand);
    assert.deepEqual(await tileStates(hand), ['available', 'reloading']);
    await hand.getByTestId('home-tab').waitFor(PATIENCE);
    assert.equal(await tile(hand).count(), 0);
    await shot(hand, `phone-${scheme}-4-after`);
    await hand.locator(`[data-room-id="${harbor}"]`).first().tap();
    await hand
      .locator('[data-editable-name="RoomInput"]')
      .getByText('From the pier')
      .waitFor(PATIENCE);
    await shot(hand, `phone-${scheme}-5-draft-kept`);

    // A tab left on the old build after another tab loaded the new one by
    // itself (a new tab, a reload by hand) moves to the new build's backend
    // and goes on: nothing on it is replaced, it still sends, and it
    // reloads only when the user chooses, keeping what was typed.
    await showBuild(a);
    const elsewhere = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: scheme,
    });
    await config(elsewhere);
    const left = await elsewhere.newPage();
    listen(left);
    await prepare(left);
    await signIn(left, accounts[0]);
    await left.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
    await left.locator(`[data-room-id="${railway}"]`).first().click();
    await left.locator('[data-editable-name="RoomInput"]').click();
    await left.keyboard.type('Kept through the move');
    // An upload under way in the older tab is not cut off: the newer tab
    // waits until it is through, and says why.
    gate.mode = 'hold';
    await left.locator(`[data-room-id="${harbor}"]`).first().click();
    const leftChooser = left.waitForEvent('filechooser');
    await left.getByRole('button', { name: 'Attach' }).click();
    await (await leftChooser).setFiles(bigFile);
    await left.getByText('timetable-scan.bin').first().waitFor(PATIENCE);
    await left.locator('[data-editable-name="RoomInput"]').click();
    await left.keyboard.type('Second timetable scan');
    await left.keyboard.press('Enter');
    await eventually(() => gate.holding === 1, PATIENCE);
    await showBuild(b);
    const opened = await elsewhere.newPage();
    listen(opened);
    await prepare(opened);
    await opened.goto(base);
    await opened
      .getByTestId('backend-start-wait')
      .getByText(
        /This tab will finish loading when the other tab finishes sending messages and files/
      )
      .waitFor(PATIENCE);
    await shot(opened, `desktop-${scheme}-8-newer-tab-waits-for-upload`);
    // The older tab moves while its user writes, and has something in hand
    // again by then, which waits for the newer backend: that one starts all
    // the same, and nothing on the older tab goes away or is made anew.
    await left.bringToFront();
    await watchParts(left);
    await holdInHand(left);
    const across = `Written across the move, ${scheme}`;
    await left.locator('[data-editable-name="RoomInput"]').click();
    const writing = left.keyboard.type(across, { delay: 100 });
    gate.release('stand-in');
    await opened
      .getByTestId('home-tab')
      .waitFor(PATIENCE)
      .catch(async () => {
        throw new Error(`the newer tab did not start: ${await evidence({ left, opened })}`);
      });
    await writing;
    assert.deepEqual(await changedParts(left), [], 'parts of the older tab that went away');
    assert.equal(
      await left.evaluate(() => document.activeElement?.getAttribute('data-editable-name')),
      'RoomInput',
      'the older tab keeps the keyboard'
    );
    await left.keyboard.press('Enter');
    await eventually(
      async () => (await me.latest(harbor, 20)).some((event) => event.content?.body === across),
      PATIENCE
    ).catch(async () => {
      throw new Error(`"${across}" is not on the homeserver: ${await evidence({ left, opened })}`);
    });
    await left.getByTestId('timeline').getByText(across).waitFor(PATIENCE);
    await left.evaluate(() => /** @type {any} */ (window).diracLetGo());
    await eventually(
      async () =>
        (
          await me.latest(harbor, 20)
        ).some(
          (event) =>
            event.content?.body === 'Second timetable scan' ||
            event.content?.filename === 'timetable-scan.bin'
        ),
      PATIENCE
    );
    await left.bringToFront();
    await recheck([left]);
    await tileState(left, 'available');
    const afterMove = `Sent from the older tab, ${scheme}`;
    await left.locator(`[data-room-id="${harbor}"]`).first().click();
    await left.locator('[data-editable-name="RoomInput"]').click();
    await left.keyboard.type(afterMove);
    await left.keyboard.press('Enter');
    await eventually(
      async () => (await me.latest(harbor)).some((event) => event.content?.body === afterMove),
      PATIENCE
    ).catch(async () => {
      throw new Error(
        `"${afterMove}" is not on the homeserver: ${await evidence({ left, opened })}`
      );
    });
    await left.getByTestId('timeline').getByText(afterMove).waitFor(PATIENCE);
    const bodies = (await me.latest(harbor, 20)).map((event) => event.content?.body);
    [`Written across the move, ${scheme}`, 'Second timetable scan', afterMove].forEach((body) =>
      assert.equal(bodies.filter((one) => one === body).length, 1, `"${body}" is sent once`)
    );
    await left.locator(`[data-room-id="${railway}"]`).first().click();
    await left
      .locator('[data-editable-name="RoomInput"]')
      .getByText('Kept through the move')
      .waitFor(PATIENCE);
    assert.equal(await left.getByTestId('backend-load-error').count(), 0);
    assert.equal(await left.getByTestId('backend-frozen-notice').count(), 0);
    await shot(left, `desktop-${scheme}-8-older-tab-goes-on`);
    await mark(left);
    await tile(left).click();
    await reloadedIntoB(left);
    await left
      .locator('[data-editable-name="RoomInput"]')
      .getByText('Kept through the move')
      .waitFor(PATIENCE);
    await elsewhere.close();

    // A build that speaks another protocol to the backend cannot take the
    // older tab on: the older tab keeps its backend and goes on, and the
    // new tab waits, offering to update the older one, which keeps what
    // was typed in it.
    await showBuild(a);
    const apart = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: scheme,
    });
    await config(apart);
    const older = await apart.newPage();
    await prepare(older);
    await signIn(older, accounts[0]);
    await older.waitForFunction(() => /** @type {any} */ (window).diracUpdateProbe === null);
    await older.locator(`[data-room-id="${railway}"]`).first().click();
    await older.locator('[data-editable-name="RoomInput"]').click();
    await older.keyboard.type('Kept for the other protocol');
    await showBuild(c);
    const newer = await apart.newPage();
    await prepare(newer);
    await newer.goto(base);
    const wait = newer.getByTestId('backend-start-wait');
    await wait.getByText(/An older version of Dirac is open in another tab/).waitFor(PATIENCE);
    await shot(newer, `desktop-${scheme}-9-newer-tab-waits`);
    await older.bringToFront();
    await recheck([older]);
    await tileState(older, 'available');
    const meanwhile = `Sent while a newer tab waits, ${scheme}`;
    await older.locator(`[data-room-id="${harbor}"]`).first().click();
    await older.locator('[data-editable-name="RoomInput"]').click();
    await older.keyboard.type(meanwhile);
    await older.keyboard.press('Enter');
    await eventually(
      async () => (await me.latest(harbor)).some((event) => event.content?.body === meanwhile),
      PATIENCE
    );
    await older.locator(`[data-room-id="${railway}"]`).first().click();
    await mark(older);
    await newer.bringToFront();
    await newer.getByRole('button', { name: 'Update the Other Tab' }).click();
    await older.waitForFunction(
      () => !(/** @type {any} */ (window).diracOldLoad),
      undefined,
      PATIENCE
    );
    await newer.getByTestId('home-tab').waitFor(PATIENCE);
    await older.getByTestId('home-tab').waitFor(PATIENCE);
    await older
      .locator('[data-editable-name="RoomInput"]')
      .getByText('Kept for the other protocol')
      .waitFor(PATIENCE);
    await apart.close();

    await desktop.close();
    await phone.close();
    // The next round's lists show only its own rooms.
    for (const roomId of [harbor, railway]) {
      await me.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {});
      await second.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {}).catch(() => undefined);
    }
  }
  console.log(
    'web update tile: same-version and new-version builds, stale, failed, reloading, an older tab going on beside a newer one (same and other protocol); every tab reloads keeping drafts, reply, files, edit and position; phone; light and dark'
  );
} finally {
  await browser?.close();
  await stop?.();
  gate.close();
  await rm(root, { recursive: true, force: true });
}
