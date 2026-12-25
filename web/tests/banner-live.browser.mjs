// A banner that moves, in the real app against a real homeserver: someone
// else's, which is more than a small picture, and one's own, cut while it
// moves. A gate in front of the homeserver counts what is transferred of the
// media. It needs what the `app` suite needs, and two accounts, on a
// homeserver that keeps more of a profile than name and picture.

import assert from 'node:assert/strict';
import http from 'node:http';
import { Transform } from 'node:stream';
import { chromium, firefox, webkit } from 'playwright-core';
import { drawnPicture } from './support/drawnPicture.mjs';
import { device, eventually } from './support/homeserver.mjs';
import { movingGif } from './support/movingPictures.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const PATIENCE = { timeout: 60_000 };
const BANNER = 'chat.commet.profile_banner';
const RED = [230, 30, 30];
const BLUE = [30, 40, 230];

/** The bytes the gate lets through in a millisecond. */
const PACE = 4096;
/** Every answer for a piece of media: what was asked for, and how much came. */
const media = [];
const { hostname, port } = new URL(homeserver);
const gate = http.createServer((request, response) => {
  // It would name the homeserver itself, and the media would go past here.
  if (request.url.startsWith('/.well-known/')) {
    response.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end('{}');
    return;
  }
  const asked = http.request(
    { hostname, port, path: request.url, method: request.method, headers: request.headers },
    (answer) => {
      if (request.method === 'POST' && request.url.endsWith('/login')) {
        const parts = [];
        answer.on('data', (part) => parts.push(part));
        answer.on('end', () => {
          const { well_known: past, ...login } = JSON.parse(Buffer.concat(parts).toString());
          const { 'content-length': length, 'transfer-encoding': way, ...headers } = answer.headers;
          response.writeHead(answer.statusCode, headers).end(JSON.stringify(login));
        });
        return;
      }
      response.writeHead(answer.statusCode, answer.headers);
      const { pathname, searchParams } = new URL(request.url, homeserver);
      if (request.method === 'GET' && pathname.includes('/v1/media/') && answer.statusCode < 300) {
        const moving = searchParams.get('animated') === 'true' ? 'moving' : 'still';
        const one = {
          id: pathname.split('/').at(-1),
          kind: pathname.includes('/download/') ? 'file' : moving,
          bytes: 0,
          ended: false,
        };
        if (pathname.includes('/download/') || searchParams.get('method') === 'scale') {
          media.push(one);
        }
        response.on('close', () => {
          one.ended = true;
        });
        // At a connection's pace: between two programs on one machine all of a
        // file is on its way before either can end it.
        const paced = new Transform({
          transform(part, _, next) {
            one.bytes += part.length;
            setTimeout(() => next(null, part), part.length / PACE);
          },
        });
        answer.pipe(paced).pipe(response);
      } else answer.pipe(response);
      // What the app gives up is not fetched on.
      response.on('close', () => answer.destroy());
    }
  );
  asked.on('error', () => response.destroy());
  request.pipe(asked);
});
await new Promise((done) => {
  gate.listen(0, '127.0.0.1', () => done(undefined));
});
const gateAddress = /** @type {import('node:net').AddressInfo} */ (gate.address());
const through = `http://127.0.0.1:${gateAddress.port}`;
const ofMedia = (mxc) => media.filter(({ id }) => id === mxc.split('/').at(-1));
const told = (mxc) => ofMedia(mxc).map(({ kind, bytes }) => `${kind} ${bytes}`);

const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const errors = [];
const result = { browser: browserName };

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const hall = await me.createRoom({
    name: 'Banner hall',
    preset: 'private_chat',
    invite: [friend.userId],
  });
  await friend.join(hall);
  await me.send(hall, 'and at mine');
  await friend.send(hall, 'look at my banner');
  const profile = (person) => `/profile/${encodeURIComponent(person.userId)}/${BANNER}`;
  const wears = (mxc) => friend.put(profile(friend), { [BANNER]: mxc });
  // As wide as Dirac makes them, and more than a small picture may be.
  const size = { width: 1500, height: 500, colors: [RED, BLUE], ms: 300 };
  const heavy = movingGif({ ...size, padding: 3 * 1024 * 1024 });
  const tooHeavy = movingGif({ ...size, padding: 11 * 1024 * 1024 });
  let seed = 7;
  const noise = () => {
    seed = (seed * 16807) % 2147483647;
    return seed % 50;
  };
  const photo = drawnPicture(1500, 500, () => [205 + noise(), noise(), noise()]);

  await page.goto(`${base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const timeline = page.getByTestId('timeline');
  const card = page.getByTestId('user-profile');
  const banner = card.getByTestId('profile-banner');
  const enter = async () => {
    await page.locator(`[data-room-id="${hall}"]`).getByText('Banner hall').click(PATIENCE);
    await timeline.getByText('look at my banner').waitFor(PATIENCE);
  };
  const open = async (person) => {
    await timeline
      .locator(`button[data-user-id="${person.userId}"]`)
      .filter({ has: page.locator('svg, img') })
      .first()
      .click();
    await card.waitFor(PATIENCE);
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached', ...PATIENCE });
  };
  /** The colors that the banner has in the time it needs to come round. */
  const colors = async () => {
    const seen = new Set();
    const until = Date.now() + 2000;
    while (Date.now() < until) {
      const box = await card.boundingBox();
      const clip = { x: Math.round(box.x + 40), y: Math.round(box.y + 8), width: 1, height: 1 };
      const shot = await page.screenshot({ clip });
      const [red, , blue] = await page.evaluate(async (bytes) => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
        const context = new OffscreenCanvas(1, 1).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      }, Array.from(shot));
      seen.add(red > blue ? 'red' : 'blue');
    }
    return [...seen].sort();
  };
  const drawn = () => card.locator('[data-testid="profile-banner"][data-drawn="true"]');
  const moves = async () => {
    await card.locator('[data-testid="profile-banner"][data-moves="true"]').waitFor(PATIENCE);
    assert.deepEqual(await colors(), ['blue', 'red']);
  };
  /** `any`: a homeserver's still picture may be of another frame than the first. */
  const standsStill = async (any = false) => {
    await drawn().waitFor(PATIENCE);
    const seen = await colors();
    assert.ok(seen.length === 1 && (any || seen[0] === 'red'), `it shows ${seen}`);
    assert.equal(await banner.getAttribute('data-moves'), 'false');
  };
  /** Opens the app anew, which asks for the profile again. */
  const anew = async () => {
    await page.reload();
    await enter();
  };

  const moving = await friend.upload(heavy, 'image/gif');
  await wears(moving);
  await enter();
  await open(friend);
  await moves();
  result.moving = told(moving);
  assert.ok(result.moving.length > 0, 'what is loaded goes through the gate');
  await close();
  await open(friend);
  await moves();
  assert.equal(ofMedia(moving).length, result.moving.length, 'the second opening loads nothing');
  await close();

  const still = await friend.upload(photo);
  await wears(still);
  await anew();
  await open(friend);
  await standsStill();
  await eventually(() => ofMedia(still).length >= 2, PATIENCE);
  await page.waitForTimeout(500);
  result.still = told(still);
  await close();
  await anew();
  await open(friend);
  await standsStill();
  const looks = ofMedia(still).filter(({ kind }) => kind === 'file');
  assert.equal(looks.length, 1, 'its file is looked into once');
  await close();

  const large = await friend.upload(tooHeavy, 'image/gif').catch((error) => {
    // A homeserver may take no file of that size.
    result.large = `not taken: ${error.message.slice(0, 80)}`;
  });
  if (large) {
    await wears(large);
    await anew();
    await open(friend);
    await drawn().waitFor(PATIENCE);
    await eventually(() => ofMedia(large).every(({ ended }) => ended), PATIENCE);
    // A homeserver that made a small moving picture of it needs no limit.
    if (ofMedia(large)[0].bytes < 4 * 1024 * 1024) await moves();
    else await standsStill();
    result.large = told(large);
    await close();
    // With less motion it stands still as well, and little of it is loaded.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const calm = await friend.upload(tooHeavy, 'image/gif');
    await wears(calm);
    await anew();
    await open(friend);
    await standsStill(true);
    result.lessMotion = told(calm);
    assert.ok(ofMedia(calm).every(({ bytes }) => bytes < 6 * 1024 * 1024));
    await close();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }

  // One's own, higher than a banner is: its upper end is cut out.
  await open(me);
  const chooser = page.waitForEvent('filechooser');
  await card.getByRole('button', { name: /^(Add|Change) banner$/ }).click(PATIENCE);
  const buffer = movingGif({ ...size, width: 900, height: 600 });
  await (await chooser).setFiles({ name: 'garden.gif', mimeType: 'image/gif', buffer });
  const box = page.getByTestId('banner-box');
  await box.getByTestId('banner-stage').press('ArrowUp');
  await box.getByRole('button', { name: 'Save', exact: true }).click(PATIENCE);
  await box.waitFor({ state: 'detached', ...PATIENCE });
  await moves();
  const own = (await me.get(`/profile/${encodeURIComponent(me.userId)}`))[BANNER];
  assert.deepEqual(told(own), [], 'what was uploaded is not loaded back');
  await close();
  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [through],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(`URL: ${page.url()}\nPAGE: ${text.slice(0, 1500)}`);
    console.error(`ERRORS: ${JSON.stringify(errors)}\nMEDIA: ${JSON.stringify(media)}`);
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(JSON.stringify(result));
  await context.close();
} finally {
  await browser.close();
  gate.closeAllConnections();
  gate.close();
}
