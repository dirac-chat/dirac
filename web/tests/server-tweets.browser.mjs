// A link to a post on X in a browser tab of a Dirac server shows the same card
// as in the desktop window: the post's text as written (emoji and curly
// quotes), its picture and its video, all through the server, while the
// browser contacts nothing but the server. FxTwitter and the hosts of its
// media are a local stand-in: an HTTPS server with a certificate of a test
// authority, reached through the proxy the server is set to use
// (DIRAC_SERVER_PROXY), which hands those three hosts to the stand-in and
// refuses everything else, and the server trusts the test authority
// (SSL_CERT_FILE). The posts, names and pictures are invented.
//
// Needs DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and
// openssl on the PATH. The proxy checks names the server is asked about
// against public addresses first, so the machine must resolve the three
// hosts' names (any answer will do: nothing is sent to them).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
const VIDEO_BYTES = Buffer.from('0123456789abcdef'.repeat(64));

// A test authority, and a certificate of it for the three hosts.
const folder = await mkdtemp(join(tmpdir(), 'dirac-tweets-suite-'));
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

const picture = png(64, [220, 140, 60]);
const tweet = (id, text, media) => ({
  code: 200,
  message: 'OK',
  tweet: {
    id,
    text,
    author: {
      name: 'Garden Kettle',
      screen_name: 'gardenkettle',
      avatar_url: 'https://pbs.twimg.com/profile_images/1/face_normal.png',
    },
    replies: 3,
    retweets: 1,
    likes: 12,
    created_timestamp: 1765000000,
    media,
  },
});
const answers = {
  '/gardenkettle/status/4242': tweet('4242', TEXT, {
    photos: [
      { type: 'photo', url: 'https://pbs.twimg.com/media/garden.png', width: 64, height: 64 },
    ],
  }),
  '/gardenkettle/status/4343': tweet('4343', VIDEO_TEXT, {
    videos: [
      {
        type: 'video',
        format: 'video/mp4',
        url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/kettle.mp4',
        thumbnail_url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/still.png',
        width: 64,
        height: 64,
      },
    ],
  }),
};

/** @type {{ host: string, path: string, range?: string }[]} */
const asked = [];
const standIn = https.createServer(
  { key: await readFile(at('host.key')), cert: await readFile(at('host.pem')) },
  (incoming, outgoing) => {
    const host = (incoming.headers.host ?? '').replace(/:443$/, '');
    const path = (incoming.url ?? '/').split('?')[0];
    asked.push({ host, path, range: incoming.headers.range });
    if (host === 'api.fxtwitter.com') {
      const lang = path.replace(/\/[a-z]{2}(-[a-z0-9]+)?$/i, '');
      const answer = answers[path] ?? answers[lang];
      outgoing.writeHead(answer ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' });
      outgoing.end(JSON.stringify(answer ?? { code: 404 }));
      return;
    }
    if (host === 'pbs.twimg.com') {
      outgoing.writeHead(200, { 'content-type': 'image/png', 'content-length': picture.length });
      outgoing.end(picture);
      return;
    }
    if (host === 'video.twimg.com') {
      const range = /^bytes=(\d+)-(\d*)$/.exec(incoming.headers.range ?? '');
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(
          range[2] ? Number(range[2]) : VIDEO_BYTES.length - 1,
          VIDEO_BYTES.length - 1
        );
        outgoing.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes ${start}-${end}/${VIDEO_BYTES.length}`,
          'content-length': end - start + 1,
        });
        outgoing.end(VIDEO_BYTES.subarray(start, end + 1));
        return;
      }
      outgoing.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': VIDEO_BYTES.length,
      });
      outgoing.end(VIDEO_BYTES);
      return;
    }
    outgoing.writeHead(404).end();
  }
);
standIn.listen(0, '127.0.0.1');
await once(standIn, 'listening');
const standInPort = /** @type {import('node:net').AddressInfo} */ (standIn.address()).port;

// The server's proxy: the three hosts go to the stand-in, nothing else passes.
/** @type {string[]} */
const proxied = [];
// The homeserver, on loopback over plain http, is passed on as asked.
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
await server.start();
const own = new URL(server.base);
const recorder = await trafficRecorder();
const browser = await chromium.launch({ headless: true, args: recorder.browserArgs });
let failed = false;
try {
  const page = await browser.newPage();
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  // The account's own server, which the server may also ask through its proxy.
  const serverName = (await me.get('/account/whoami')).user_id.split(':')[1];
  await signInToServer(page, server.base);
  await page.goto(`${server.base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);

  const room = await me.createRoom({ name: 'Tweets in a tab', preset: 'public_chat' });
  await friend.join(room);
  await friend.send(room, 'look: https://x.com/gardenkettle/status/4242');
  await friend.send(room, 'and: https://x.com/gardenkettle/status/4343');
  await page.goto(`${server.base}/#/home/`);
  await page
    .locator(`[data-room-id="${room}"]`)
    .getByText('Tweets in a tab', { exact: true })
    .click(PATIENCE);
  const timeline = page.getByTestId('timeline');

  // The text as written, never as a homeserver's preview may garble it.
  await timeline.getByText(TEXT, { exact: false }).first().waitFor(PATIENCE);
  await timeline.getByText(VIDEO_TEXT, { exact: false }).first().waitFor(PATIENCE);
  const shown = await timeline.innerText();
  assert.ok(shown.includes(TEXT), 'the post reads as written');

  // Its picture, shown from what the server fetched.
  await eventually(
    () => asked.some((a) => a.host === 'pbs.twimg.com' && a.path === '/media/garden.png'),
    PATIENCE
  );
  await eventually(
    () =>
      page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="timeline"] img')].some(
          (img) =>
            img.complete &&
            img.naturalWidth === 64 &&
            (img.src.includes('/_dirac/tweets/media') || img.src.startsWith('blob:'))
        )
      ),
    PATIENCE
  );

  // The video: the player's source is the server's copy, which answers parts.
  const videoUrl = await eventually(
    () =>
      page.evaluate(
        () =>
          [...document.querySelectorAll('[data-testid="timeline"] video')]
            .map((video) => video.getAttribute('src') ?? '')
            .find((src) => src.includes('/_dirac/tweets/media') && src.includes('kettle.mp4')) ??
          null
      ),
    PATIENCE
  );
  const part = await page.evaluate(async (url) => {
    const reply = await fetch(url, { headers: { range: 'bytes=16-31' } });
    return {
      status: reply.status,
      type: reply.headers.get('content-type'),
      body: await reply.text(),
    };
  }, videoUrl);
  assert.deepEqual(part, {
    status: 206,
    type: 'video/mp4',
    body: VIDEO_BYTES.subarray(16, 32).toString(),
  });
  assert.ok(
    asked.some((a) => a.host === 'video.twimg.com' && a.range === 'bytes=16-31'),
    'the range went on to the video host'
  );
  await eventually(
    () => asked.some((a) => a.host === 'pbs.twimg.com' && a.path.includes('ext_tw_video_thumb')),
    PATIENCE
  );

  // The server asks for nothing but tweets and their media at those hosts,
  // and builds FxTwitter's address itself.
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
  assert.deepEqual(
    [...new Set(proxied.map((target) => target.split(':')[0]))].filter(
      (host) => !HOSTS.includes(host) && host !== serverName
    ),
    [],
    'the server went through its proxy to the three hosts and the homeserver only'
  );

  // Signed out, nothing.
  const anonymous = await fetch(`${server.base}/_dirac/tweets/api/gardenkettle/status/4242`);
  assert.equal(anonymous.status, 401);

  // The browser contacted its own server only.
  const foreign = recorder.seen.filter((entry) => entry.target !== `${own.hostname}:${own.port}`);
  assert.deepEqual(foreign, [], 'the browser contacted only its own server');
  console.log('server-tweets: ok');
} catch (error) {
  failed = true;
  console.error(error);
  console.error(server.tail());
} finally {
  await browser.close();
  await server.stop();
  recorder.close();
  standIn.close();
  proxy.close();
}
process.exit(failed ? 1 : 0);
