// The videos of link previews play the same in every view of the client
// (`DIRAC_VIEW`: the web client, a browser tab of a Dirac server, a browser
// tab of the desktop app; support/views.mjs), as in the desktop app's
// window, and a preview never shows a player that cannot start:
//
// - a YouTube link shows the click-to-play card, with the homeserver's copy
//   of its picture (through the server, on a page that reaches the
//   homeserver only so); nothing asks YouTube before its play button is
//   pressed, and then the page frames YouTube's player from
//   www.youtube-nocookie.com, which the page's policy allows;
// - a page whose `og:video` is a video file shows the homeserver's copy of
//   its picture under a play button, and nothing asks the video's site (one
//   the sender chose) before the press; then it plays in the preview's player;
// - a page whose `og:video` is a page of a player of its own (`text/html`)
//   shows its picture and text, with no player;
// - a video file that cannot be fetched is asked for only at the press, and
//   then gives way to the card's picture.
//
// The homeserver's previews are a front's (the test homeservers fetch none),
// with pictures uploaded to the homeserver. The video's site is a local
// HTTPS stand-in the browser reaches through a recording proxy. No view's
// policy refuses anything (`securitypolicyviolation` in every frame), and a
// view that reaches the homeserver only through its server (page-policy.json)
// never contacts it.
// With PREVIEW_VIDEOS_YOUTUBE_ID (a real video's ID, never in this file) the
// proxy lets YouTube's hosts through and the suite waits for YouTube's player
// to play; without it, it checks that the frame was asked for.
// PREVIEW_VIDEOS_SCREENSHOTS names a folder for pictures of the cards before
// and after the YouTube click.
//
// Needs DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, openssl on the PATH
// and what the view needs (support/views.mjs). The page names and the video
// ID are invented.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { device, eventually, png } from './support/homeserver.mjs';
import { trafficRecorder } from './support/trafficRecorder.mjs';
import { missingFor, openView, reachesHomeserver, viewOfRun, watchPage } from './support/views.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const view = viewOfRun();
const missing = missingFor(view);
if (!homeserver || accounts.length < 2 || missing.length > 0) {
  console.log(
    `skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and ${
      missing.join(', ') || 'nothing else'
    } are not all set`
  );
  process.exit(0);
}
const liveId = process.env.PREVIEW_VIDEOS_YOUTUBE_ID ?? '';
const shots = process.env.PREVIEW_VIDEOS_SCREENSHOTS ?? '';
const PATIENCE = { timeout: 60_000 };

const VIDEO_ID = liveId || 'kEtTlE0tUnE';
const STAND_IN_HOSTS = ['videos.example.test', 'player.example.test'];
const YOUTUBE =
  /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com)$/;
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

/** Everything made for the run, removed at its end whatever happened. */
const folder = await mkdtemp(join(tmpdir(), 'dirac-preview-videos-'));
/** @type {(() => Promise<unknown> | unknown)[]} */
const cleanups = [() => rm(folder, { recursive: true, force: true })];
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => server.close());
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
};
let failed = false;
try {
  // A certificate for the stand-in's hosts; the browser is told to take it.
  const at = (name) => join(folder, name);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=videos.example.test',
      '-addext',
      `subjectAltName=${STAND_IN_HOSTS.map((h) => `DNS:${h}`).join(',')}`,
      '-keyout',
      at('host.key'),
      '-out',
      at('host.pem'),
    ],
    { stdio: 'pipe' }
  );

  /** What the stand-in was asked, by host and path. */
  const asked = [];
  const standIn = https.createServer(
    { key: await readFile(at('host.key')), cert: await readFile(at('host.pem')) },
    (incoming, outgoing) => {
      const host = (incoming.headers.host ?? '').replace(/:443$/, '');
      const path = (incoming.url ?? '/').split('?')[0];
      asked.push(`${host}${path}`);
      if (host === 'videos.example.test' && path === '/clip.webm') {
        const range = /^bytes=(\d+)-(\d*)$/.exec(incoming.headers.range ?? '');
        const start = range ? Number(range[1]) : 0;
        const end = Math.min(range?.[2] ? Number(range[2]) : VIDEO.length - 1, VIDEO.length - 1);
        outgoing.writeHead(range ? 206 : 200, {
          'content-type': 'video/webm',
          'accept-ranges': 'bytes',
          'content-length': end - start + 1,
          ...(range ? { 'content-range': `bytes ${start}-${end}/${VIDEO.length}` } : {}),
        });
        outgoing.end(VIDEO.subarray(start, end + 1));
        return;
      }
      if (host === 'player.example.test') {
        outgoing
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<!doctype html><title>a player</title>');
        return;
      }
      outgoing.writeHead(404).end();
    }
  );
  const standInPort = await listen(standIn);

  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const picture = await friend.upload(png(160, [200, 90, 40]));
  const still = await friend.upload(png(160, [40, 90, 200]));

  // The homeserver's previews of the pages, as a homeserver gives them.
  const previews = {
    [`https://youtu.be/${VIDEO_ID}`]: {
      'og:site_name': 'YouTube',
      'og:title': 'A kettle sings in the garden',
      'og:description': 'Steam, a whistle, and birds.',
      'og:image': still,
      'og:video': `https://www.youtube.com/embed/${VIDEO_ID}`,
      'og:video:type': 'text/html',
    },
    'https://pages.example.test/clip': {
      'og:title': 'Two blue frames',
      'og:description': 'A clip of a page.',
      'og:image': picture,
      'og:video': 'https://videos.example.test/clip.webm',
      'og:video:type': 'video/webm',
    },
    'https://pages.example.test/player': {
      'og:title': 'A page with a player of its own',
      'og:description': 'Its video is a page.',
      'og:image': picture,
      'og:video': 'https://player.example.test/embed/1',
      'og:video:type': 'text/html',
    },
    'https://pages.example.test/broken': {
      'og:title': 'A video that is gone',
      'og:description': 'Its file answers 404.',
      'og:image': picture,
      'og:video': 'https://videos.example.test/missing.webm',
      'og:video:type': 'video/webm',
    },
  };
  // The homeserver, behind a front that answers its link previews.
  let frontUrl = '';
  // A page of the web client asks it from its own origin, as it asks a
  // homeserver: what the front answers itself allows that, as Synapse does.
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type',
  };
  const front = http.createServer(async (incoming, outgoing) => {
    const path = incoming.url ?? '/';
    if (/\/preview_url(\?|$)/.test(path.split('?')[0])) {
      if (incoming.method === 'OPTIONS') {
        outgoing.writeHead(204, cors).end();
        return;
      }
      const named = new URL(path, 'http://front').searchParams.get('url') ?? '';
      const answer = previews[named];
      outgoing.writeHead(answer ? 200 : 404, { 'content-type': 'application/json', ...cors });
      outgoing.end(JSON.stringify(answer ?? { errcode: 'M_NOT_FOUND', error: 'no preview' }));
      return;
    }
    const target = new URL(path, homeserver);
    if (path.startsWith('/.well-known/matrix/client')) {
      const reply = await fetch(target).catch(() => undefined);
      if (reply?.ok) {
        const found = await reply.json();
        found['m.homeserver'] = { base_url: frontUrl };
        outgoing.writeHead(200, { 'content-type': 'application/json', ...cors });
        outgoing.end(JSON.stringify(found));
        return;
      }
    }
    const passed = http.request(
      target,
      { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
      (reply) => {
        outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(outgoing);
      }
    );
    passed.on('error', () => outgoing.destroy());
    incoming.pipe(passed);
  });
  frontUrl = `http://127.0.0.1:${await listen(front)}`;

  const recorder = await trafficRecorder({
    route: (host, hostPort) => {
      if (STAND_IN_HOSTS.includes(host) && hostPort === 443) return ['127.0.0.1', standInPort];
      if (liveId && YOUTUBE.test(host)) return [host, hostPort];
      return undefined;
    },
  });
  cleanups.push(() => recorder.close());
  const opened = await openView(view, {
    homeserver: frontUrl,
    account: accounts[0],
    proxy: recorder,
    browserArgs: ['--ignore-certificate-errors'],
  });
  cleanups.push(() => opened.close());
  const { page, context, base } = opened;
  /** What the page's policy refused, in any frame, and the console's errors. */
  const watched = await watchPage(context, page);
  try {
    const room = await me.createRoom({ name: 'Videos in a tab', preset: 'public_chat' });
    await friend.join(room);
    await page.goto(`${base}/#/home/`);
    await page
      .locator(`[data-room-id="${room}"]`)
      .getByText('Videos in a tab', { exact: true })
      .click(PATIENCE);
    const timeline = page.getByTestId('timeline');
    const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
    const toYouTube = () =>
      recorder.seen.filter((entry) => YOUTUBE.test(entry.target.split(':')[0]));

    // YouTube: the card, its picture through the server, and nothing asked
    // of YouTube before the play button.
    await friend.send(room, `yt: https://youtu.be/${VIDEO_ID}`);
    const youtube = message('yt:');
    const play = youtube.getByRole('button', { name: /^Play / });
    await play.waitFor(PATIENCE);
    await eventually(
      () =>
        play.evaluate((button) =>
          [...button.querySelectorAll('img')].some((img) => img.complete && img.naturalWidth > 0)
        ),
      PATIENCE
    );
    const thumbnail = await play.locator('img').first().getAttribute('src');
    if (!reachesHomeserver(view)) {
      assert.ok(
        thumbnail?.startsWith('blob:') || thumbnail?.startsWith(base),
        `the picture comes through the server: ${thumbnail}`
      );
    }
    await youtube.getByText('YouTube | ').first().waitFor(PATIENCE);
    await page.waitForTimeout(2000);
    assert.equal(await youtube.locator('iframe').count(), 0, 'no frame before the click');
    assert.deepEqual(toYouTube(), [], 'YouTube was asked before the click');
    if (shots) {
      await mkdir(shots, { recursive: true });
      await youtube.screenshot({ path: join(shots, 'youtube-before-click.png') });
    }
    await play.click();
    const frame = youtube.locator('iframe');
    await frame.waitFor(PATIENCE);
    const src = (await frame.getAttribute('src')) ?? '';
    assert.ok(
      src.startsWith(`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?`) &&
        src.includes('autoplay=1'),
      src
    );
    // YouTube's player needs the page's origin as its referrer (error 153).
    assert.equal(await frame.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
    await eventually(
      () => toYouTube().some((entry) => entry.target === 'www.youtube-nocookie.com:443'),
      PATIENCE
    );
    if (liveId) {
      // YouTube's own player, in its frame, plays.
      const player = await (await frame.elementHandle())?.contentFrame();
      assert.ok(player, 'the player frame');
      await eventually(
        async () =>
          (await player
            .evaluate(() => document.querySelector('video')?.currentTime ?? 0)
            .catch(() => 0)) > 0.5,
        { timeout: 90_000, every: 1000 }
      ).catch(async (error) => {
        // Its autoplay held back: the user's press on its own button.
        await player.locator('.ytp-large-play-button, button[aria-label^="Play"]').first().click();
        await eventually(
          async () =>
            (await player
              .evaluate(() => document.querySelector('video')?.currentTime ?? 0)
              .catch(() => 0)) > 0.5,
          { timeout: 60_000, every: 1000 }
        ).catch(() => {
          throw error;
        });
      });
      const playedTo = await player.evaluate(() => document.querySelector('video')?.currentTime);
      console.log(`youtube: the player plays, at ${playedTo} s`);
    }
    if (shots) {
      await page.waitForTimeout(liveId ? 3000 : 500);
      await youtube.screenshot({ path: join(shots, 'youtube-after-click.png') });
    }

    // A page's video file: nothing asks its site until the reader presses
    // play, then it plays in the preview's player.
    const videoHostAsked = () =>
      asked.some((a) => a.startsWith('videos.example.test')) ||
      recorder.seen.some((entry) => entry.target.split(':')[0] === 'videos.example.test');
    await friend.send(room, 'clip: https://pages.example.test/clip');
    const clipPlay = message('clip:').getByRole('button', { name: 'Play video' });
    await clipPlay.waitFor(PATIENCE);
    await eventually(
      () =>
        clipPlay.evaluate((button) =>
          [...button.querySelectorAll('img')].some((img) => img.complete && img.naturalWidth > 0)
        ),
      PATIENCE
    );
    await page.waitForTimeout(2000);
    assert.equal(await message('clip:').locator('iframe, video').count(), 0, 'no player yet');
    assert.ok(!videoHostAsked(), 'the video site was not asked before the press');
    console.log("clip: the homeserver's picture under the play button, its site not asked");
    if (shots)
      await message('clip:').screenshot({ path: join(shots, 'video-file-before-press.png') });
    await clipPlay.click();
    const clip = message('clip:').locator('iframe[title="Video player"]');
    await clip.waitFor(PATIENCE);
    const clipFrame = await (await clip.elementHandle())?.contentFrame();
    assert.ok(clipFrame, 'the clip player');
    await clipFrame.locator('video').waitFor(PATIENCE);
    await eventually(
      async () =>
        clipFrame.evaluate(() => (document.querySelector('video')?.currentTime ?? 0) > 0.1),
      PATIENCE
    ).catch(async () => {
      // A browser that would not start it by itself: the player's own button.
      await clipFrame.evaluate(() => document.querySelector('video')?.play());
      await eventually(
        async () =>
          clipFrame.evaluate(() => (document.querySelector('video')?.currentTime ?? 0) > 0.1),
        PATIENCE
      );
    });
    assert.ok(asked.includes('videos.example.test/clip.webm'), 'the video came from its site');
    if (shots) await message('clip:').screenshot({ path: join(shots, 'video-file-plays.png') });

    // A page whose video is a page of a player: its picture and text, no player.
    await friend.send(room, 'player: https://pages.example.test/player');
    const player = message('player:');
    await player.getByText('A page with a player of its own').waitFor(PATIENCE);
    await eventually(
      () =>
        player.evaluate((item) =>
          [...item.querySelectorAll('img')].some((img) => img.complete && img.naturalWidth > 0)
        ),
      PATIENCE
    );
    await page.waitForTimeout(1500);
    assert.equal(await player.locator('video, iframe').count(), 0, 'no player for a page');
    assert.ok(!asked.some((a) => a.startsWith('player.example.test')), 'the page was not asked');
    if (shots) await player.screenshot({ path: join(shots, 'html-video-no-player.png') });

    // A video file that cannot be fetched gives way to the picture.
    await friend.send(room, 'broken: https://pages.example.test/broken');
    const broken = message('broken:');
    await broken.getByText('A video that is gone').waitFor(PATIENCE);
    const brokenPlay = broken.getByRole('button', { name: 'Play video' });
    await brokenPlay.waitFor(PATIENCE);
    await page.waitForTimeout(1500);
    assert.ok(!asked.includes('videos.example.test/missing.webm'), 'not asked before the press');
    await brokenPlay.click();
    await eventually(() => asked.includes('videos.example.test/missing.webm'), PATIENCE);
    await eventually(
      async () =>
        (await broken.locator('iframe, video').count()) === 0 &&
        broken.evaluate((item) =>
          [...item.querySelectorAll('img')].some((img) => img.complete && img.naturalWidth > 0)
        ),
      PATIENCE
    );
    if (shots) await broken.screenshot({ path: join(shots, 'broken-video-picture.png') });

    if (watched.errors.length > 0) console.log(`console errors:\n${watched.errors.join('\n')}`);
    assert.deepEqual(watched.refused, [], 'the page refused nothing');
    // A view that reaches the homeserver through its server alone never
    // asked it.
    const homeservers = new Set(
      [homeserver, frontUrl].map((url) => {
        const u = new URL(url);
        return `${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`;
      })
    );
    if (!reachesHomeserver(view)) {
      assert.deepEqual(
        recorder.seen.filter((entry) => homeservers.has(entry.target)),
        [],
        'the browser asked the homeserver'
      );
    }
    console.log(
      `hosts the browser asked: ${[...new Set(recorder.seen.map((e) => e.target))].join(', ')}`
    );
    console.log(`preview-videos (${view}): ok`);
  } catch (error) {
    console.error(opened.tail());
    if (shots) await page.screenshot({ path: join(shots, 'failure.png'), fullPage: true });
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
