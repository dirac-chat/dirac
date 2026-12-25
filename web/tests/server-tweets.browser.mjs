// A link to a post on X in a browser tab of a Dirac server shows the same card
// as in the desktop window, all through the server, while the browser
// contacts nothing but the server: the post's text as written (emoji and
// curly quotes), its own photo, a video that plays, a post that only quotes
// another with a GIF, and a profile. A post FxTwitter has nothing for falls
// back to the homeserver's preview; a link that looks like a picture, with
// media held back, asks nothing until View; another site, or another port of
// this machine (which a browser sends the cookie to), gets nothing from
// either route.
//
// FxTwitter and the hosts of its media are a local stand-in: an HTTPS server
// with a certificate of a test authority, reached through the proxy the
// server is set to use (DIRAC_SERVER_PROXY), which hands those hosts to the
// stand-in, passes the homeserver on loopback on and refuses everything else.
// The server trusts the test authority (SSL_CERT_FILE). The posts, names and
// pictures are invented.
//
// Needs DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and
// openssl on the PATH. Through a proxy the server still checks the hosts'
// names against public addresses itself, so the machine must resolve
// api.fxtwitter.com, pbs.twimg.com and video.twimg.com to public addresses
// (nothing is sent to them).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import { device, eventually, png } from './support/homeserver.mjs';
import { trafficRecorder } from './support/trafficRecorder.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
if (!homeserver || accounts.length < 2 || !binary) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const port = Number(process.env.SERVER_TEST_PORT ?? 8099);
const PATIENCE = { timeout: 60_000 };

const HOSTS = ['api.fxtwitter.com', 'pbs.twimg.com', 'video.twimg.com'];
const TEXT = 'Tea at four ☕️ “fresh scones” and ‘plum jam’ 🍓';
const VIDEO_TEXT = 'The kettle sings 🎶';
const QUOTE_TEXT = 'A loop of steam, again and again';
const PROFILE_TEXT = 'Kettles, gardens and the odd scone.';
// A one-second, silent VP8 video with two blue frames (as in the
// message-details suite).
const VIDEO = Buffer.from(
  `GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAHpEU2bdLpNu4tT
q4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEMTbuMU6uEHFO7a1OsggHT7AEA
AAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZm
V0GETGF2ZkSJiECPQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSI
gQCGhVZfVlA4g4EBI+ODhB3NZQDgibCBELqBEJqBAhJUw2fQc3PNY8CLY8WIAAAAAAAAAAFnyJhF
o4dFTkNPREVSRIeLTGF2YyBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAw
MAAfQ7Z17eeBAKO9gQAAgLACAJ0BKhAAEAAARwiFhYiZhIgCAgJ1qgP4Agz9+wD+/00S//xKp/Eq
n8Sqf/Eqn/0Yfww/hh/eEKOpgQH0ALEBAAUQrAAYADA/9AwA7wD+8mav/XAfnAfnAfzLeB4fh4fh
ugAcU7trkbuPs4EAt4r3gQHxggFh8IED`,
  'base64'
);
// Each picture its own size: the post's photo, the avatar, the video's still.
const PHOTO = png(120, [220, 140, 60]);
const AVATAR = png(64, [60, 140, 220]);
const STILL = png(96, [140, 220, 60]);
// A long video, made by the run (TWEETS_LONG_VIDEO, a WebM of many
// megabytes): paused past the server's limit for a reader that stops, then
// played. Without it, that step is left out and said so.
const LONG_VIDEO = process.env.TWEETS_LONG_VIDEO
  ? await readFile(process.env.TWEETS_LONG_VIDEO)
  : null;

/** Everything made for the run, removed at its end whatever happened. */
const folder = await mkdtemp(join(tmpdir(), 'dirac-tweets-suite-'));
/** @type {(() => Promise<unknown> | unknown)[]} */
const cleanups = [() => rm(folder, { recursive: true, force: true })];
let failed = false;
try {
  // A test authority, and a certificate of it for the three hosts.
  const at = (name) => join(folder, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' });
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '2',
    '-subj',
    '/CN=Dirac suite authority',
    '-keyout',
    at('ca.key'),
    '-out',
    at('ca.pem'),
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign'
  );
  openssl(
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=api.fxtwitter.com',
    '-keyout',
    at('host.key'),
    '-out',
    at('host.csr')
  );
  await writeFile(
    at('host.ext'),
    `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}\nextendedKeyUsage=serverAuth\n`
  );
  openssl(
    'x509',
    '-req',
    '-in',
    at('host.csr'),
    '-CA',
    at('ca.pem'),
    '-CAkey',
    at('ca.key'),
    '-CAcreateserial',
    '-days',
    '2',
    '-extfile',
    at('host.ext'),
    '-out',
    at('host.pem')
  );

  const author = {
    name: 'Garden Kettle',
    screen_name: 'gardenkettle',
    avatar_url: 'https://pbs.twimg.com/profile_images/1/face_normal.png',
  };
  const tweet = (id, fields) => ({
    code: 200,
    message: 'OK',
    tweet: {
      id,
      author,
      replies: 3,
      retweets: 1,
      likes: 12,
      created_timestamp: 1765000000,
      ...fields,
    },
  });
  const answers = {
    '/gardenkettle': {
      code: 200,
      user: { ...author, description: PROFILE_TEXT, followers: 7, following: 3 },
    },
    '/gardenkettle/status/4242': tweet('4242', {
      text: TEXT,
      media: {
        photos: [
          { type: 'photo', url: 'https://pbs.twimg.com/media/garden.png', width: 120, height: 120 },
        ],
      },
    }),
    '/gardenkettle/status/4343': tweet('4343', {
      text: VIDEO_TEXT,
      media: {
        videos: [
          {
            type: 'video',
            format: 'video/webm',
            url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/kettle.webm',
            thumbnail_url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/still.png',
            width: 96,
            height: 96,
          },
        ],
      },
    }),
    // Nothing of its own but a quoted post with a GIF.
    '/gardenkettle/status/4444': tweet('4444', {
      text: '',
      quote: {
        id: '4400',
        text: QUOTE_TEXT,
        author,
        media: {
          videos: [
            {
              type: 'gif',
              format: 'video/webm',
              url: 'https://video.twimg.com/tweet_video/steam.webm',
              thumbnail_url: 'https://pbs.twimg.com/tweet_video_thumb/steam.png',
              width: 96,
              height: 96,
            },
          ],
        },
      },
    }),
    '/gardenkettle/status/4646': tweet('4646', { text: 'Held back until asked' }),
    '/gardenkettle/status/4848': tweet('4848', {
      text: 'The long boil',
      media: {
        videos: [
          {
            type: 'video',
            format: 'video/webm',
            url: 'https://video.twimg.com/ext_tw_video/2/pu/vid/long.webm',
            thumbnail_url: 'https://pbs.twimg.com/ext_tw_video_thumb/2/pu/img/still.png',
          },
        ],
      },
    }),
  };

  /** @type {{ host: string, path: string, range?: string }[]} */
  const asked = [];
  /** @type {{ start: number, cut: boolean }[]} */
  const longAnswers = [];
  const askedFor = (host, part) => asked.some((a) => a.host === host && a.path.includes(part));
  const standIn = https.createServer(
    { key: await readFile(at('host.key')), cert: await readFile(at('host.pem')) },
    (incoming, outgoing) => {
      const host = (incoming.headers.host ?? '').replace(/:443$/, '');
      const path = (incoming.url ?? '/').split('?')[0];
      asked.push({ host, path, range: incoming.headers.range });
      if (host === 'api.fxtwitter.com') {
        const answer = answers[path] ?? answers[path.replace(/\/[a-z]{2}(-[a-z0-9]+)?$/i, '')];
        outgoing.writeHead(answer ? 200 : 404, {
          'content-type': 'application/json; charset=utf-8',
        });
        outgoing.end(JSON.stringify(answer ?? { code: 404, message: 'NOT_FOUND' }));
        return;
      }
      if (host === 'pbs.twimg.com') {
        let body = STILL;
        if (path.includes('/media/')) body = PHOTO;
        if (path.includes('profile_images')) body = AVATAR;
        outgoing.writeHead(200, { 'content-type': 'image/png', 'content-length': body.length });
        outgoing.end(body);
        return;
      }
      if (host === 'video.twimg.com' && path.endsWith('/long.webm') && LONG_VIDEO) {
        const range = /^bytes=(\d+)-(\d*)$/.exec(incoming.headers.range ?? '');
        const start = range ? Number(range[1]) : 0;
        const end = Math.min(
          range?.[2] ? Number(range[2]) : LONG_VIDEO.length - 1,
          LONG_VIDEO.length - 1
        );
        const entry = { start, cut: false };
        longAnswers.push(entry);
        outgoing.on('close', () => {
          if (!outgoing.writableFinished) entry.cut = true;
        });
        outgoing.writeHead(range ? 206 : 200, {
          'content-type': 'video/webm',
          'content-length': end - start + 1,
          ...(range ? { 'content-range': `bytes ${start}-${end}/${LONG_VIDEO.length}` } : {}),
        });
        outgoing.end(LONG_VIDEO.subarray(start, end + 1));
        return;
      }
      if (host === 'video.twimg.com') {
        const range = /^bytes=(\d+)-(\d*)$/.exec(incoming.headers.range ?? '');
        if (range && Number(range[1]) >= VIDEO.length) {
          outgoing.writeHead(416, { 'content-range': `bytes */${VIDEO.length}` }).end();
          return;
        }
        if (range) {
          const start = Number(range[1]);
          const end = Math.min(range[2] ? Number(range[2]) : VIDEO.length - 1, VIDEO.length - 1);
          outgoing.writeHead(206, {
            'content-type': 'video/webm',
            'content-range': `bytes ${start}-${end}/${VIDEO.length}`,
            'content-length': end - start + 1,
          });
          outgoing.end(VIDEO.subarray(start, end + 1));
          return;
        }
        outgoing.writeHead(200, { 'content-type': 'video/webm', 'content-length': VIDEO.length });
        outgoing.end(VIDEO);
        return;
      }
      outgoing.writeHead(404).end();
    }
  );
  standIn.listen(0, '127.0.0.1');
  await once(standIn, 'listening');
  cleanups.push(() => standIn.close());
  const standInPort = /** @type {import('node:net').AddressInfo} */ (standIn.address()).port;

  // The server's proxy: the three hosts go to the stand-in, the homeserver on
  // loopback is passed on (its link previews recorded), nothing else passes.
  /** @type {string[]} */
  const proxied = [];
  /** @type {string[]} */
  const previews = [];
  const proxy = http.createServer((incoming, outgoing) => {
    let target;
    try {
      target = new URL(incoming.url ?? '');
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    if (target.hostname !== '127.0.0.1' || target.protocol !== 'http:') {
      proxied.push(target.host);
      outgoing.writeHead(502).end();
      return;
    }
    if (target.pathname.endsWith('/preview_url'))
      previews.push(target.searchParams.get('url') ?? '');
    const headers = { ...incoming.headers };
    delete headers['proxy-connection'];
    const passed = http.request(target, { method: incoming.method, headers }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(outgoing);
    });
    passed.on('error', () => outgoing.destroy());
    incoming.pipe(passed);
  });
  proxy.on('connect', (request, socket, head) => {
    const target = request.url ?? '';
    proxied.push(target);
    const [host, targetPort] = target.split(':');
    if (!HOSTS.includes(host) || targetPort !== '443') {
      socket.end('HTTP/1.1 502 Refused by the test\r\n\r\n');
      return;
    }
    const onward = net.connect(standInPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      onward.write(head);
      onward.pipe(socket);
      socket.pipe(onward);
    });
    onward.on('error', () => socket.destroy());
    socket.on('error', () => onward.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanups.push(() => proxy.close());

  // Another site's page, on another port of this machine: the same site to a
  // browser, which sends the server's cookie with its requests.
  const other = http.createServer((_, outgoing) => {
    outgoing
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><title>other</title>');
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  cleanups.push(() => other.close());
  const otherBase = `http://127.0.0.1:${
    /** @type {import('node:net').AddressInfo} */ (other.address()).port
  }`;

  const server = await diracServer({
    binary,
    web,
    port,
    env: {
      DIRAC_SERVER_PROXY: `http://127.0.0.1:${
        /** @type {import('node:net').AddressInfo} */ (proxy.address()).port
      }`,
      DIRAC_SERVER_CALLS: 'off',
      SSL_CERT_FILE: at('ca.pem'),
    },
  });
  cleanups.push(() => server.remove());
  await server.start();
  const own = new URL(server.base);
  const recorder = await trafficRecorder();
  cleanups.push(() => recorder.close());
  const browser = await chromium.launch({ headless: true, args: recorder.browserArgs });
  cleanups.push(() => browser.close());
  try {
    const page = await browser.newPage();
    const me = await device(homeserver, accounts[0]);
    const friend = await device(homeserver, accounts[1]);
    const serverName = (await me.get('/account/whoami')).user_id.split(':')[1];
    await signInToServer(page, server.base);
    await page.goto(`${server.base}/#/login/${encodeURIComponent(homeserver)}/`);
    await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
    await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForURL(/#\/home\//, PATIENCE);

    const room = await me.createRoom({ name: 'Tweets in a tab', preset: 'public_chat' });
    await friend.join(room);
    await friend.send(room, 'look: https://x.com/gardenkettle/status/4242');
    await friend.send(room, 'and: https://x.com/gardenkettle/status/4343');
    await friend.send(room, 'quoted: https://x.com/gardenkettle/status/4444');
    await friend.send(room, 'who: https://x.com/gardenkettle');
    await friend.send(room, 'gone: https://x.com/gardenkettle/status/4545');
    const openRoom = async () => {
      await page.goto(`${server.base}/#/home/`);
      await page
        .locator(`[data-room-id="${room}"]`)
        .getByText('Tweets in a tab', { exact: true })
        .click(PATIENCE);
    };
    await openRoom();
    const timeline = page.getByTestId('timeline');
    const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });

    // The text as written, never as a homeserver's preview may garble it.
    await timeline.getByText(TEXT, { exact: false }).first().waitFor(PATIENCE);
    assert.ok((await timeline.innerText()).includes(TEXT), 'the post reads as written');
    assert.ok(!previews.some((u) => u.includes('4242')), 'no homeserver preview for a found post');

    // The post's own photo, by its size: not the avatar, not a still.
    const photoShown = () =>
      message('look:').evaluate((item) =>
        [...item.querySelectorAll('img')].some(
          (img) => img.complete && img.naturalWidth === 120 && img.naturalHeight === 120
        )
      );
    await eventually(photoShown, PATIENCE);
    assert.ok(askedFor('pbs.twimg.com', '/media/garden.png'));

    // The video: from the server, with its still, and it plays.
    const video = message('and:').locator('video');
    await video.first().waitFor(PATIENCE);
    const videoSrc = (await video.first().getAttribute('src')) ?? '';
    assert.ok(videoSrc.startsWith(`${server.base}/_dirac/tweets/media?`), videoSrc);
    await eventually(
      () =>
        video.first().evaluate(async (/** @type {any} */ element) => {
          if (!element.poster) return false;
          const image = new Image();
          image.src = element.poster;
          await image.decode();
          return image.naturalWidth === 96;
        }),
      PATIENCE
    );
    assert.equal(
      await video.first().evaluate((/** @type {any} */ element) => element.controls),
      true
    );
    await video.first().evaluate((/** @type {any} */ element) => element.play());
    await eventually(
      () => video.first().evaluate((/** @type {any} */ element) => element.currentTime > 0.1),
      PATIENCE
    );
    // Seeking past the end is answered as the video's host answers it.
    const past = await page.evaluate(async (url) => {
      const reply = await fetch(url, { headers: { range: 'bytes=999999-' } });
      return [reply.status, reply.headers.get('content-range')];
    }, videoSrc);
    assert.deepEqual(past, [416, `bytes */${VIDEO.length}`]);

    // A post that only quotes another: the quote and its GIF.
    await message('quoted:').getByText(QUOTE_TEXT).waitFor(PATIENCE);
    await message('quoted:').locator('video').first().waitFor(PATIENCE);
    // The GIF plays by itself, from the server, once in view (a browser
    // holds a muted video that is out of sight).
    await message('quoted:').locator('video').first().scrollIntoViewIfNeeded();
    await eventually(
      () =>
        message('quoted:')
          .locator('video')
          .first()
          .evaluate((/** @type {any} */ element) => element.currentTime > 0.1),
      PATIENCE
    );
    await eventually(() => askedFor('video.twimg.com', '/tweet_video/steam.webm'), PATIENCE);
    assert.ok(!previews.some((u) => u.includes('4444')), 'a quote is enough for a card');

    // A long video, paused past the server's limit for a reader that stops:
    // played again, it goes on by itself, by a new range, in the same player.
    if (LONG_VIDEO) {
      await friend.send(room, 'long: https://x.com/gardenkettle/status/4848');
      const long = message('long:').locator('video').first();
      await long.waitFor(PATIENCE);
      await long.evaluate((/** @type {any} */ element) => {
        element.setAttribute('data-kept', 'yes');
        Object.assign(element, { muted: true });
        return element.play().then(() => element.pause());
      });
      await eventually(() => longAnswers.length > 0, PATIENCE);
      await new Promise((done) => {
        setTimeout(done, 80_000);
      });
      const before = longAnswers.length;
      const stoppedAt = await long.evaluate((/** @type {any} */ element) => element.currentTime);
      await long.evaluate((/** @type {any} */ element) => element.play());
      await eventually(
        () =>
          long.evaluate(
            (/** @type {any} */ element, from) => element.currentTime > from + 1,
            stoppedAt
          ),
        PATIENCE
      );
      assert.equal(
        await long.evaluate((/** @type {any} */ element) => element.dataset.kept),
        'yes'
      );
      const cut = longAnswers.some((entry) => entry.cut);
      console.log(
        `long video: ${
          longAnswers.length
        } answers (${before} before playing on), cut short: ${cut}, starts ${longAnswers
          .map((e) => e.start)
          .join(',')}`
      );
      assert.ok(cut, 'the paused read was let go');
      assert.ok(
        longAnswers.slice(1).some((entry) => entry.start > 0),
        'it went on by a new range'
      );
    } else {
      console.log('long video: TWEETS_LONG_VIDEO not set, the paused-video step is left out');
    }

    // The profile.
    await message('who:').getByText(PROFILE_TEXT).waitFor(PATIENCE);

    // Nothing at FxTwitter: the homeserver's preview is asked instead.
    await eventually(() => previews.some((u) => u.includes('/gardenkettle/status/4545')), PATIENCE);

    // Media held back: a link that looks like a picture asks nothing until View.
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      settings.mediaAutoLoad = 'never';
      settings.mediaAutoLoadDecided = true;
      localStorage.setItem('settings', JSON.stringify(settings));
      return Promise.resolve(/** @type {any} */ (localStorage).flush?.());
    });
    await page.reload();
    await openRoom();
    await friend.send(room, 'gated: https://x.com/gardenkettle/status/4646?label=picture.png');
    const gated = message('gated:');
    const view = gated.getByRole('button', { name: /View image/ });
    await view.waitFor(PATIENCE);
    await new Promise((done) => {
      setTimeout(done, 3000);
    });
    assert.ok(!askedFor('api.fxtwitter.com', '4646'), 'nothing asked before View');
    await view.click();
    await eventually(() => askedFor('api.fxtwitter.com', '4646'), PATIENCE);

    // The server asks for nothing but tweets and their media at those hosts.
    const refused = await page.evaluate(async () =>
      Promise.all(
        [
          '/_dirac/tweets/api/gardenkettle/likes',
          '/_dirac/tweets/api/..%2f..%2fetc',
          `/_dirac/tweets/media?url=${encodeURIComponent('https://example.org/a.png')}`,
          `/_dirac/tweets/media?url=${encodeURIComponent('http://pbs.twimg.com/media/garden.png')}`,
        ].map((url) => fetch(url).then((reply) => reply.status))
      )
    );
    assert.ok(
      refused.every((status) => status >= 400),
      `refused: ${refused}`
    );

    // Another site, with the cookie the browser sends it: nothing, from
    // either route, by fetch or by a picture.
    const before = asked.length;
    // In the same browser, which holds the server's cookie.
    await page.goto(otherBase);
    const fromOther = await page.evaluate(async (base) => {
      const api = `${base}/_dirac/tweets/api/gardenkettle/status/4747`;
      const media = `${base}/_dirac/tweets/media?url=${encodeURIComponent(
        'https://pbs.twimg.com/media/other.png'
      )}`;
      const statuses = await Promise.all(
        [api, media].map((url) =>
          fetch(url, { credentials: 'include', mode: 'no-cors' }).then(
            (reply) => reply.type,
            () => 'error'
          )
        )
      );
      const image = new Image();
      image.src = media;
      const loaded = await image.decode().then(
        () => true,
        () => false
      );
      return { statuses, loaded };
    }, server.base);
    assert.equal(fromOther.loaded, false, 'another site cannot show the server picture');
    assert.ok(
      !asked.slice(before).some((a) => a.path.includes('4747') || a.path.includes('other.png')),
      `another site made the server ask: ${JSON.stringify(asked.slice(before))}`
    );

    assert.deepEqual(
      [...new Set(proxied.map((target) => target.split(':')[0]))].filter(
        (host) => !HOSTS.includes(host) && host !== serverName
      ),
      [],
      'the server went through its proxy to the three hosts and the homeserver only'
    );

    // Opened by the user alone (as Save Image As or Open Image in New Tab
    // ask, with no page behind them): the picture.
    const opened = await page.goto(
      `${server.base}/_dirac/tweets/media?url=${encodeURIComponent(
        'https://pbs.twimg.com/media/garden.png'
      )}`
    );
    assert.equal(opened?.status(), 200);
    assert.equal(opened?.headers()['content-type'], 'image/png');

    // Signed out, nothing.
    const anonymous = await fetch(`${server.base}/_dirac/tweets/api/gardenkettle/status/4242`);
    assert.equal(anonymous.status, 401);

    // The browser contacted its own server only (the other site's page aside).
    const foreign = recorder.seen.filter(
      (entry) =>
        entry.target !== `${own.hostname}:${own.port}` && entry.target !== new URL(otherBase).host
    );
    assert.deepEqual(foreign, [], 'the browser contacted only its own server');
    console.log('server-tweets: ok');
  } catch (error) {
    console.error(server.tail());
    throw error;
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await cleanups
    .reverse()
    .reduce(
      (/** @type {Promise<unknown>} */ done, cleanup) =>
        done.then(() => Promise.resolve().then(cleanup)).catch(() => undefined),
      Promise.resolve()
    );
}
process.exit(failed ? 1 : 0);
