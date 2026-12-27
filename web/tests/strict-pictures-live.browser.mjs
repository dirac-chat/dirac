// "Never, even for profiles" (Settings > Media) in the real app against a real
// homeserver: a gate in front of it lists every request for media, and there
// is none but for what is pressed. It needs what the `app` suite needs, and
// two accounts, on a homeserver that keeps more of a profile than name and
// picture.

import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright-core';
import { drawnPicture } from './support/drawnPicture.mjs';
import { device, eventually } from './support/homeserver.mjs';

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
const PACK = 'im.ponies.room_emotes';

/** The media that was asked for, by the last part of its address. */
const media = [];
const { hostname, port } = new URL(homeserver);
const gate = http.createServer((request, response) => {
  // It would name the homeserver itself, and the media would go past here.
  if (request.url.startsWith('/.well-known/')) {
    response.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end('{}');
    return;
  }
  const { pathname } = new URL(request.url, homeserver);
  if (request.method === 'GET' && /\/media\/.*(download|thumbnail)\//.test(pathname)) {
    media.push(pathname.split('/').at(-1));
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
      answer.pipe(response);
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

const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const errors = [];
const names = new Map();
/** The pictures asked for since the last call, by what they are of. */
const news = () => [...new Set(media.splice(0).map((id) => names.get(id) ?? id))].sort();

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  let hue = 0;
  /** A picture of its own color, known by `name` when it is asked for. */
  const picture = async (person, name) => {
    hue += 29;
    const mxc = await person.upload(drawnPicture(64, 64, () => [hue % 256, 90, 200 - hue / 2]));
    names.set(mxc.split('/').at(-1), name);
    return mxc;
  };
  await me.setAvatar(await picture(me, 'my face'));
  await friend.setAvatar(await picture(friend, 'their face'));
  await friend.put(`/profile/${encodeURIComponent(friend.userId)}/${BANNER}`, {
    [BANNER]: await picture(friend, 'their banner'),
  });
  const hall = await me.createRoom({
    name: 'Quiet hall',
    preset: 'private_chat',
    invite: [friend.userId],
  });
  await friend.join(hall);
  await me.setState(hall, 'm.room.avatar', '', { url: await picture(me, 'the room') });
  const [tea, bird] = [await picture(me, 'tea'), await picture(me, 'bird')];
  await me.setState(hall, PACK, 'small', {
    pack: { display_name: 'Small things' },
    images: { tea: { url: tea, usage: ['emoticon'] }, bird: { url: bird, usage: ['sticker'] } },
  });
  await me.setState(hall, 'in.cinny.room.power_level_tags', '', {
    50: { name: 'Warden', icon: { key: await picture(me, 'the role') } },
  });
  // Not one's own level: in newer rooms who made one stands above all levels.
  const levels = await me.get(`/rooms/${encodeURIComponent(hall)}/state/m.room.power_levels`);
  await me.setState(hall, 'm.room.power_levels', '', {
    ...levels,
    users: { ...levels.users, [friend.userId]: 50 },
  });
  const chat = await friend.createRoom({
    is_direct: true,
    preset: 'trusted_private_chat',
    invite: [me.userId],
  });
  const emoji = `<img data-mx-emoticon src="${tea}" alt=":tea:" title=":tea:" height="32">`;
  await me.sendEvent(hall, 'm.room.message', {
    msgtype: 'm.image',
    body: 'pond.png',
    url: await picture(me, 'the pond'),
    info: { w: 64, h: 64, mimetype: 'image/png' },
  });
  await friend.sendEvent(hall, 'm.sticker', {
    body: 'A bird',
    url: bird,
    info: { w: 64, h: 64, mimetype: 'image/png' },
  });
  const said = await friend.sendEvent(hall, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Time for :tea:',
    format: 'org.matrix.custom.html',
    formatted_body: `Time for ${emoji}`,
  });
  await me.sendEvent(hall, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: said, key: tea },
    'com.beeper.reaction.shortcode': ':tea:',
  });
  await friend.send(hall, 'the last word');

  await page.goto(`${base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const timeline = page.getByTestId('timeline');
  const card = page.getByTestId('user-profile');
  const quiet = async (where) => {
    // What comes a moment later counts as well.
    await page.waitForTimeout(1500);
    assert.deepEqual(news(), [], where);
  };
  const openCard = async () => {
    await timeline.locator(`button[data-user-id="${friend.userId}"]`).first().click();
    await card.waitFor(PATIENCE);
  };

  await page.locator(`[data-room-id="${hall}"]`).getByText('Quiet hall').click(PATIENCE);
  await timeline.getByText('the last word').waitFor(PATIENCE);
  await quiet('the room');

  await openCard();
  await quiet('the card');
  await card.getByRole('button', { name: 'Show pictures' }).first().click();
  await card.getByTestId('profile-banner').waitFor(PATIENCE);
  await eventually(() => new Set(media).size >= 2, PATIENCE);
  await page.waitForTimeout(500);
  assert.deepEqual(news(), ['their banner', 'their face']);
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached', ...PATIENCE });

  await timeline
    .getByRole('button', { name: 'Show the :tea: emoji everywhere until you close Dirac' })
    .click(PATIENCE);
  await timeline.locator(`img[data-mxc="${tea}"]`).first().waitFor(PATIENCE);
  await page.waitForTimeout(500);
  assert.deepEqual(news(), ['tea']);

  // A person's chat, an invitation, somebody's new picture and a new message.
  await page.goto(`${base}/#/home/invites/`);
  await page.locator(`[data-invite="${chat}"]`).waitFor(PATIENCE);
  await quiet('the invitations');
  await page.goto(`${base}/#/home/${encodeURIComponent(hall)}`);
  await timeline.getByText('the last word').waitFor(PATIENCE);
  await friend.setAvatar(await picture(friend, 'their new face'));
  await friend.send(hall, 'with another face');
  await timeline.getByText('with another face').waitFor(PATIENCE);
  await quiet('what came meanwhile');

  // After a reload the emoji waits again, whatever this device kept.
  await page.reload();
  await timeline.getByText('with another face').waitFor(PATIENCE);
  await timeline
    .getByRole('button', { name: 'Show the :tea: emoji everywhere until you close Dirac' })
    .waitFor(PATIENCE);
  await quiet('the next start');

  // Turned to "Always" the same room asks for all of it: the gate sees it.
  await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem('settings'));
    delete kept.mediaAutoLoadProfiles;
    localStorage.setItem('settings', JSON.stringify({ ...kept, mediaAutoLoad: 'always' }));
  });
  await page.reload();
  await timeline.getByText('with another face').waitFor(PATIENCE);
  await eventually(() => {
    const asked = new Set(media.map((id) => names.get(id)));
    return ['their new face', 'the pond', 'the role'].every((name) => asked.has(name));
  }, PATIENCE);
  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    if (localStorage.getItem('settings')) return;
    localStorage.setItem(
      'settings',
      JSON.stringify({
        mediaAutoLoad: 'never',
        mediaAutoLoadProfiles: false,
        mediaAutoLoadDecided: true,
      })
    );
  });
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
    console.error(`ERRORS: ${JSON.stringify(errors)}\nMEDIA: ${JSON.stringify(news())}`);
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(`PASS in ${browserName} no picture was asked for but what was pressed`);
  await context.close();
} finally {
  await browser.close();
  gate.closeAllConnections();
  gate.close();
}
