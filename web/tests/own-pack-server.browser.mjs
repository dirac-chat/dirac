// Copies emojis and a sticker of somebody else into the user's own pack in the
// real app against a real homeserver: a still one, an animated one and a
// sticker land on the user's homeserver and in the pack, what another device
// put into it stays, and a second device knows them as the user's own. It
// needs what the `app` suite needs; see the README.
//
// With OWN_PACK_OTHER_HOMESERVER and OWN_PACK_OTHER_ACCOUNTS (as the ones of
// the suites), the pictures are on that homeserver instead, which has to
// federate with the first.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { encodePng } from './support/png.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const otherHomeserver = process.env.OWN_PACK_OTHER_HOMESERVER;
const otherAccounts = JSON.parse(process.env.OWN_PACK_OTHER_ACCOUNTS ?? '[]');

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
const OWN_PACK = 'im.ponies.user_emotes';
const COPIED_FROM = 'chat.dirac.copied_from';
const animation = await readFile(new URL('./fixtures/pack-media/animation.gif', import.meta.url));
const drawing = (color) =>
  encodePng(96, 96, (x, y) => ((x - 48) ** 2 + (y - 48) ** 2 < 1600 ? color : [255, 255, 255]));

/** How many frames a GIF or a WebP has. */
const framesOf = (bytes) => {
  let frames = 0;
  if (bytes.toString('latin1', 0, 4) === 'RIFF') {
    for (let at = 12; at + 8 <= bytes.length; ) {
      if (bytes.toString('latin1', at, at + 4) === 'ANMF') frames += 1;
      const size = bytes.readUInt32LE(at + 4);
      at += 8 + size + (size % 2);
    }
    return frames;
  }
  assert.equal(bytes.toString('latin1', 0, 3), 'GIF', 'a GIF or a WebP');
  // Each frame here has a graphic control block of its own.
  for (let at = 0; at < bytes.length - 3; at += 1) {
    if (bytes[at] === 0x21 && bytes[at + 1] === 0xf9 && bytes[at + 2] === 4) frames += 1;
  }
  return frames;
};

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

/** Signs the app in on a device of its own. */
const signIn = async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const artist = otherHomeserver ? await device(otherHomeserver, otherAccounts[0]) : friend;
  assert.equal(artist.server === me.server, !otherHomeserver, 'whose homeserver it is');

  const theirs = {
    wave: await artist.upload(drawing([90, 160, 40])),
    parrot: await artist.upload(animation, 'image/gif'),
    bird: await artist.upload(drawing([30, 90, 200])),
  };
  const cat = { url: await me.upload(drawing([200, 90, 40])), body: 'A cat', 'org.example.n': 1 };
  await me.setAccountData('m.direct', {});
  await me.setAccountData(OWN_PACK, { pack: { display_name: 'Mine' }, images: { cat }, other: 2 });

  const name = `Aviary ${Date.now()}`;
  const aviary = await friend.createRoom({ name, preset: 'public_chat' });
  await me.join(aviary);
  const emoji = (one) => `<img data-mx-emoticon src="${theirs[one]}" alt=":${one}:" height="32">`;
  await friend.sendEvent(aviary, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Look at these :wave: :parrot:',
    format: 'org.matrix.custom.html',
    formatted_body: `Look at these ${emoji('wave')} ${emoji('parrot')}`,
  });
  await friend.sendEvent(aviary, 'm.sticker', {
    body: 'A small bird',
    url: theirs.bird,
    info: { w: 96, h: 96, mimetype: 'image/png' },
  });
  const pack = () => me.getAccountData(OWN_PACK);

  const openRoom = async () => {
    await page
      .locator(`[data-room-id="${aviary}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await page.getByText('Look at these').first().waitFor(PATIENCE);
  };
  const button = (label) => page.getByRole('button', { name: label, exact: true });
  const openEmojis = async () => {
    await page.getByText('Look at these').first().click({ button: 'right' });
    await button('View emojis').click(PATIENCE);
    await button('Close emojis').waitFor(PATIENCE);
  };
  /** Adds the first picture of the view that is not in the pack, and waits until it says so. */
  const add = async (label, count) => {
    await button('Add to your pack').first().click(PATIENCE);
    assert.equal(
      await page.getByRole('textbox', { name: 'Name in your pack' }).inputValue(PATIENCE),
      label
    );
    await page.locator('form').getByRole('button', { name: 'Add', exact: true }).click(PATIENCE);
    await page
      .getByText('Saved to your pack', { exact: true })
      .nth(count - 1)
      .waitFor(PATIENCE);
  };

  await signIn();
  await openRoom();
  await openEmojis();
  // Another device puts one in at the same moment.
  const dog = { url: cat.url, body: 'A dog' };
  const before = await pack();
  await me.setAccountData(OWN_PACK, { ...before, images: { ...before.images, dog } });
  await add('wave', 1);
  await add('parrot', 2);
  await page.keyboard.press('Escape');
  await button('Close emojis').waitFor({ state: 'detached', ...PATIENCE });

  const sticker = page.locator('img[alt="A small bird"]').first();
  await sticker.click({ button: 'right', ...PATIENCE });
  await button('Add to your pack').click(PATIENCE);
  await page.locator('form').getByRole('button', { name: 'Add', exact: true }).click(PATIENCE);
  await page.getByText('Saved to your pack', { exact: true }).waitFor(PATIENCE);

  const kept = await pack();
  const { wave, parrot, 'A-small-bird': bird, ...others } = kept.images;
  assert.deepEqual({ ...kept, images: others }, { ...before, images: { cat, dog } });
  assert.deepEqual(
    [wave.usage, parrot.usage, bird.usage],
    [['emoticon'], ['emoticon'], ['sticker']]
  );
  const copies = [];
  for (const [copy, original] of [
    [wave, theirs.wave],
    [parrot, theirs.parrot],
    [bird, theirs.bird],
  ]) {
    assert.equal(copy[COPIED_FROM], original);
    const [server, mediaId] = copy.url.slice('mxc://'.length).split('/');
    assert.equal(server, me.server, 'on the own homeserver');
    assert.notEqual(copy.url, original, 'a copy');
    // eslint-disable-next-line no-await-in-loop
    copies.push(await me.downloadBytes(server, mediaId));
    assert.equal(copies.at(-1).length, copy.info.size, 'all of it');
  }
  assert.equal(framesOf(copies[1]), framesOf(animation), 'every frame of the animation');

  // A second device, which has only what the homeserver tells it.
  await page.context().close();
  await signIn();
  await openRoom();
  await openEmojis();
  await page.getByText('Saved to your pack', { exact: true }).nth(1).waitFor(PATIENCE);
  assert.equal(await button('Add to your pack').count(), 0);
  await page.keyboard.press('Escape');
  await button('Close emojis').waitFor({ state: 'detached', ...PATIENCE });
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type(':parro', { delay: 60 });
  const suggested = page.locator('img[alt="parrot"]').first();
  await suggested.waitFor(PATIENCE);
  await eventually(() => suggested.evaluate((image) => image.naturalWidth > 0));

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      copied: ['still', 'animated', 'sticker'],
      from: otherHomeserver ? 'another homeserver' : 'the own homeserver',
      secondDevice: true,
    })
  );
} finally {
  await browser.close();
}
