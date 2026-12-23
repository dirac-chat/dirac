// Drives the smaller parts of the room timeline in the real app against a
// real homeserver: the text of deleted messages this device kept, and the
// notes and marks around a message. Needs a homeserver and accounts; see the
// README.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png, say } from './support/homeserver.mjs';

/**
 * Home's notifications, from the Notifications row of Home's list. Home is
 * opened from the rail only when its list is not on screen: Home resumes
 * where it was, and opening a room there would read what the test wants
 * unread.
 */
const openHomeNotifications = async (tab) => {
  const row = tab.getByTestId('home-notifications');
  if (!(await row.isVisible())) await tab.getByTestId('home-tab').click();
  await row.click();
};

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
const done = {};
const pages = [];

const ogVideoLink = 'https://board.example.invalid/video';
const tweetVideoLink = 'https://x.com/fieldnotes/status/2501';
const previewMedia = 'https://media.example.invalid/preview.webm';
// Where fxTwitter's videos are: X's own host, not one a sender chose.
const tweetMedia = 'https://video.twimg.com/ext_tw_video/2501/pu/vid/preview.webm';
// The still images fxTwitter names for a post's video and for the GIF of the
// post it quotes; the GIF's is missing.
const tweetPoster = 'https://pictures.example.invalid/tweet-still.png';
const quotePoster = 'https://pictures.example.invalid/quote-still.png';
const ogVideo = {
  'og:title': 'Trail camera preview',
  'og:video:url': `${previewMedia}?player=og&quality=small`,
  'og:video:type': 'video/webm; codecs="vp8"',
};

// A one-second, silent VP8 video with two blue frames.
const videoBytes = Buffer.from(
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

// Playwright's WebKit on Linux says it is Safari on a Mac but reports a Linux
// platform, a mix no user's web view has: the editor then takes Control for
// its shortcuts but only the Mac's Command+Shift+Z to redo. It is given the
// user agent of WebKitGTK, the engine of the Linux app, which says Linux.
const webKitGtkUserAgent =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
const contextOptions =
  browserName === 'webkit' && process.platform === 'linux' ? { userAgent: webKitGtkUserAgent } : {};

/** The app in a browser of its own, logged in to an account. */
const newDevice = async (account, settings) => {
  const context = await browser.newContext(contextOptions);
  // While `window.holdRoomVia` is set, the page's requests for the servers
  // that can find a room wait in `window.heldRoomVia`, as at a backend that
  // is busy, until `window.releaseRoomVia()` lets them go. `window.previewAsks` lists
  // the links the page asked the homeserver to preview.
  await context.addInitScript(
    ({ videoLink, videoPreview }) => {
      if (window.top !== window) return;
      // Shared workers listen on a port, a tab's own worker on itself.
      [MessagePort, Worker].forEach(({ prototype }) => {
        const original = prototype.postMessage;
        // eslint-disable-next-line no-param-reassign
        prototype.postMessage = function postMessage(...args) {
          const [message] = args;
          if (
            message?.t === 'req' &&
            message.method === 'raw.request' &&
            String(message.params?.path).endsWith('/preview_url')
          ) {
            const link = message.params.query?.find(([key]) => key === 'url')?.[1];
            window.previewAsks = [...(window.previewAsks ?? []), link];
            if (link === videoLink) {
              const data = { t: 'res', id: message.id, ok: true, result: videoPreview };
              queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
              return undefined;
            }
          }
          if (window.holdRoomVia && message?.t === 'req' && message.method === 'room.via') {
            window.heldRoomVia = [...(window.heldRoomVia ?? []), () => original.apply(this, args)];
            return undefined;
          }
          return original.apply(this, args);
        };
      });
      window.releaseRoomVia = () => {
        const held = window.heldRoomVia ?? [];
        window.holdRoomVia = false;
        window.heldRoomVia = [];
        held.forEach((send) => send());
      };
    },
    { videoLink: ogVideoLink, videoPreview: ogVideo }
  );
  // Device-wide settings as the user left them, before the app first reads
  // them.
  if (settings)
    await context.addInitScript((stored) => {
      if (window.top === window && localStorage.getItem('settings') === null)
        localStorage.setItem('settings', stored);
    }, JSON.stringify(settings));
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
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

const openRoom = async (page, roomId, name) => {
  await page.getByTestId('home-tab').click(PATIENCE);
  // The room's row, not a group of search results from it.
  await page
    .locator(`[data-room-id="${roomId}"]:not([data-testid="search-result-group"])`)
    .getByText(name, { exact: true })
    .click(PATIENCE);
  await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
};

/** Deletes an event as its sender's other device would. */
const redact = (who, roomId, eventId, reason) =>
  who.put(
    `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(
      eventId
    )}/redact-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    reason ? { reason } : {}
  );

const checkReceivedDocuments = async (page, friend, roomId, message) => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><title>Vector fixture</title><rect width="48" height="48" fill="blue"/></svg>'
  );
  const svgType = 'image/svg+xml';
  const url = await friend.upload(svg, svgType);
  // A picture made of pixels shows, under the type its bytes have.
  const picture = png(48, [0, 0, 255]);
  const pictureUrl = await friend.upload(picture, 'image/jpeg');
  const imageName = 'pixel-preview.jpg';
  await friend.sendEvent(roomId, 'm.room.message', {
    msgtype: 'm.image',
    body: imageName,
    url: pictureUrl,
    info: {
      w: 48,
      h: 48,
      mimetype: 'image/jpeg',
      size: picture.length,
      thumbnail_url: pictureUrl,
    },
  });
  // It opens large when pressed, so it is a button.
  const inlineImage = page
    .getByTestId('timeline')
    .getByRole('button', { name: imageName, exact: true });
  await inlineImage.waitFor(PATIENCE);

  const assertRaster = async (image) => {
    await eventually(() => image.evaluate((img) => img.naturalWidth === 48), PATIENCE);
    const source = await image.evaluate((img) => img.currentSrc);
    assert.match(source, /^blob:/);
    const type = await page.evaluate(
      async (src) => (await fetch(src)).headers.get('content-type'),
      source
    );
    assert.equal(type, 'image/png');
    return source;
  };
  await assertRaster(inlineImage);
  await inlineImage.click();
  const viewerImage = page.locator(`img[alt="${imageName}"][draggable="false"]`).last();
  await viewerImage.waitFor(PATIENCE);
  const source = await assertRaster(viewerImage);
  // The browser's open-image action can only see the raster display URL. It
  // opens from the page (WebKit opens a blob URL for its own page only).
  const [tab] = await Promise.all([
    page.context().waitForEvent('page', PATIENCE),
    page.evaluate((src) => {
      window.open(src, '_blank');
    }, source),
  ]);
  try {
    await tab.waitForLoadState('load', PATIENCE);
    assert.equal(await tab.evaluate(() => document.contentType), 'image/png');
    await tab.locator('img').waitFor(PATIENCE);
  } finally {
    await tab.close();
  }

  const save = async (button, original) => {
    const [download] = await Promise.all([page.waitForEvent('download', PATIENCE), button.click()]);
    assert.deepEqual(await readFile(await download.path()), original);
  };
  const imageDownload = page.getByRole('button', { name: /^(Download image|Download)$/ });
  await save(imageDownload, picture);
  await page.keyboard.press('Escape');

  // An SVG sent as a picture is a file to download, also where it is named as
  // its own preview.
  const vectorName = 'vector-preview.svg';
  await friend.sendEvent(roomId, 'm.room.message', {
    msgtype: 'm.image',
    body: vectorName,
    url,
    info: { w: 48, h: 48, mimetype: svgType, size: svg.length, thumbnail_url: url },
  });
  const vector = message(vectorName);
  const vectorDownload = vector.getByRole('button', { name: /^Download / });
  await vectorDownload.waitFor(PATIENCE);
  assert.equal(await vector.locator(`img[alt="${vectorName}"]`).count(), 0);
  await save(vectorDownload, svg);

  const fileName = 'vector-attachment.svg';
  await friend.sendEvent(roomId, 'm.room.message', {
    msgtype: 'm.file',
    body: fileName,
    url,
    info: { mimetype: svgType, size: svg.length },
  });
  const svgFile = message(fileName);
  await svgFile.waitFor(PATIENCE);
  // Opened, it shows its source: text, and nothing of it drawn.
  await svgFile.getByRole('button', { name: 'Open File' }).click(PATIENCE);
  const svgSource = page.locator('pre').filter({ hasText: 'Vector fixture' });
  await svgSource.waitFor(PATIENCE);
  assert.equal(await svgSource.textContent(), svg.toString());
  assert.equal(await svgSource.locator('svg, img, object, iframe').count(), 0);
  await page.keyboard.press('Escape');
  await svgSource.waitFor({ state: 'detached', ...PATIENCE });
  await save(svgFile.getByRole('button', { name: /^Download / }), svg);

  const html = Buffer.from('<p>Plain text viewer fixture</p>');
  const htmlUrl = await friend.upload(html, 'text/html');
  const htmlName = 'text-preview.html';
  await friend.sendEvent(roomId, 'm.room.message', {
    msgtype: 'm.file',
    body: htmlName,
    url: htmlUrl,
    info: { mimetype: 'text/html', size: html.length },
  });
  const htmlFile = message(htmlName);
  await htmlFile.getByRole('button', { name: 'Open File' }).click(PATIENCE);
  const sourceText = page.locator('pre').filter({ hasText: 'Plain text viewer fixture' });
  await sourceText.waitFor(PATIENCE);
  assert.equal(await sourceText.textContent(), html.toString());
  await page.keyboard.press('Escape');
  await save(htmlFile.getByRole('button', { name: /^Download / }), html);
};

const checkPreviewPlayers = async (page, friend, roomId, message) => {
  const tweetVideoUrl = `${tweetMedia}?player=tweet`;
  const quoteVideoUrl = `${tweetMedia}?player=quote`;
  const mediaRequests = [];
  const posterRequests = [];
  await page.context().route('https://pictures.example.invalid/**', async (route) => {
    const request = route.request();
    const { referer } = await request.allHeaders();
    posterRequests.push({ url: request.url(), referer });
    if (request.url() !== tweetPoster) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: png(32, [20, 20, 30]) });
  });
  const serveVideo = async (route) => {
    const request = route.request();
    const { range, referer } = await request.allHeaders();
    mediaRequests.push({ url: request.url(), referer });
    const [, from, to] = range?.match(/^bytes=(\d+)-(\d*)$/) ?? [];
    const start = from ? Number(from) : 0;
    const end = to ? Math.min(Number(to), videoBytes.length - 1) : videoBytes.length - 1;
    const headers = { 'accept-ranges': 'bytes' };
    if (from) headers['content-range'] = `bytes ${start}-${end}/${videoBytes.length}`;
    await route.fulfill({
      status: from ? 206 : 200,
      contentType: 'video/webm',
      headers,
      body: videoBytes.subarray(start, end + 1),
    });
  };
  await page.context().route(`${previewMedia}?**`, serveVideo);
  await page.context().route(`${tweetMedia}?**`, serveVideo);
  await page.evaluate(
    ({ tweetUrl, quoteUrl, tweetStill, quoteStill }) => {
      const request = window.fetch.bind(window);
      const preview = {
        tweet: {
          text: 'Field notes video',
          media: {
            videos: [
              { url: tweetUrl, format: 'video/webm', type: 'video', thumbnail_url: tweetStill },
            ],
          },
          quote: {
            text: 'Field notes GIF',
            media: {
              videos: [
                { url: quoteUrl, format: 'video/webm', type: 'gif', thumbnail_url: quoteStill },
              ],
            },
          },
        },
      };
      window.fetch = (input, init) => {
        if (typeof input === 'string' && input.startsWith('https://api.fxtwitter.com/')) {
          return Promise.resolve(Response.json(preview));
        }
        return request(input, init);
      };
    },
    {
      tweetUrl: tweetVideoUrl,
      quoteUrl: quoteVideoUrl,
      tweetStill: tweetPoster,
      quoteStill: quotePoster,
    }
  );

  const checkFrame = async (frame, url, sandbox) => {
    await frame.waitFor(PATIENCE);
    assert.equal(await frame.getAttribute('sandbox'), sandbox);
    const player = frame.contentFrame();
    const video = player.locator('video');
    await video.waitFor(PATIENCE);
    assert.equal(await video.evaluate(() => window.origin), 'null');
    assert.equal(await player.locator('source').getAttribute('src'), url);
    // The player's own style applies: a black page that its video fills,
    // nothing to scroll. The page's policy refused it in the desktop and
    // Android apps once, and the video sat at its own size in a corner.
    const layout = await video.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const scroller = document.scrollingElement;
      return {
        background: getComputedStyle(document.body).backgroundColor,
        box: [box.left, box.top, box.right, box.bottom].map((n) => Math.round(n)),
        view: [window.innerWidth, window.innerHeight],
        wide: scroller ? scroller.scrollWidth > scroller.clientWidth : false,
      };
    });
    assert.equal(layout.background, 'rgb(0, 0, 0)', JSON.stringify(layout));
    // The view's size is whole pixels, the video's box need not be.
    assert.ok(
      layout.box.every((edge, i) => Math.abs(edge - [0, 0, ...layout.view][i]) <= 1),
      JSON.stringify(layout)
    );
    assert.equal(layout.wide, false, JSON.stringify(layout));
    return video;
  };
  /**
   * The still image the player shows before it plays, drawn in the player
   * under the video's own controls: nothing else lies over them.
   */
  const checkPoster = async (video, still) => {
    const poster = await video.getAttribute('poster');
    if (still instanceof RegExp) assert.match(poster ?? '', still);
    else assert.equal(poster, still);
    // The player's own policy lets it draw the picture.
    const size = await video.evaluate(async (element) => {
      const image = new Image();
      image.src = element.poster;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    });
    assert.ok(size[0] > 0 && size[1] > 0, `the still image ${poster} is not drawn`);
    assert.deepEqual(
      await video.evaluate((element) =>
        Array.from(document.body.children)
          .filter((child) => child !== element && child.localName !== 'script')
          .map((child) => child.outerHTML)
      ),
      []
    );
  };
  const checkPlayback = async (video) => {
    assert.equal(await video.evaluate((element) => element.controls), true);
    await video.evaluate((element) => element.play());
    await eventually(() => video.evaluate((element) => element.currentTime > 0.1), PATIENCE);
  };

  await friend.send(roomId, `See the trail camera ${ogVideoLink}`);
  // A video at a host the sender chose: nothing asks it before the reader
  // presses play, the card shows the homeserver's copy of the page's picture.
  const ogCard = message('See the trail camera');
  const ogPlay = ogCard.getByRole('button', { name: 'Play video' });
  await ogPlay.waitFor(PATIENCE);
  await eventually(
    () =>
      ogPlay.evaluate((button) =>
        [...button.querySelectorAll('img')].some(
          (img) => img.src.startsWith('data:image/png') && img.complete && img.naturalWidth > 0
        )
      ),
    PATIENCE
  );
  await page.waitForTimeout(1500);
  assert.equal(await ogCard.locator('iframe, video').count(), 0, 'no player before the press');
  assert.deepEqual(
    mediaRequests.filter(({ url }) => url.startsWith(previewMedia)),
    [],
    'the video host was asked before the press'
  );
  await ogPlay.click();
  const ogFrame = ogCard.locator('iframe[title="Video player"]');
  // The homeserver's copy of the page's picture, fetched by the page.
  const ogPlayer = await checkFrame(ogFrame, ogVideo['og:video:url'], 'allow-scripts');
  await checkPoster(ogPlayer, /^data:image\/png;base64,/);
  await checkPlayback(ogPlayer);

  await friend.send(roomId, `Watch field notes ${tweetVideoLink}`);
  const tweetFrames = message('Watch field notes').locator('iframe[title="Video player"]');
  // fxTwitter's still image of the post's video, fetched by the player.
  const tweetPlayer = await checkFrame(tweetFrames.nth(0), tweetVideoUrl, 'allow-scripts');
  await checkPoster(tweetPlayer, tweetPoster);
  await checkPlayback(tweetPlayer);

  const webKitGtk = await page.evaluate(() => {
    const ua = navigator.userAgent;
    return (
      /\bLinux\b/.test(ua) &&
      /\bAppleWebKit\//.test(ua) &&
      !/\b(Chrome|Chromium|Android)\b/.test(ua)
    );
  });
  const gifFrame = tweetFrames.nth(1);
  const gif = await checkFrame(gifFrame, quoteVideoUrl, 'allow-scripts');
  // Its still image is missing: the GIF plays all the same.
  assert.equal(await gif.getAttribute('poster'), quotePoster);
  await gifFrame.evaluate((iframe) => iframe.scrollIntoView({ block: 'center' }));
  assert.deepEqual(await gif.evaluate(({ autoplay, muted, loop }) => ({ autoplay, muted, loop })), {
    autoplay: true,
    muted: true,
    loop: !webKitGtk,
  });
  // Both the native loop and the WebKitGTK restart should return to the start.
  await gif.evaluate(
    (video) =>
      new Promise((resolve, reject) => {
        let previous = video.currentTime;
        const timeout = setTimeout(() => {
          reject(
            new Error(
              `The preview GIF did not loop (time=${video.currentTime}, paused=${video.paused}, readyState=${video.readyState}, error=${video.error?.code})`
            )
          );
        }, 10_000);
        const check = () => {
          if (video.currentTime < previous) {
            clearTimeout(timeout);
            video.removeEventListener('timeupdate', check);
            resolve();
          }
          previous = video.currentTime;
        };
        video.addEventListener('timeupdate', check);
      })
  );
  // Neither the videos nor the still images are sent a referrer.
  [ogVideo['og:video:url'], tweetVideoUrl, quoteVideoUrl, tweetPoster, quotePoster].forEach(
    (url) => {
      const requests = [...mediaRequests, ...posterRequests].filter(
        (request) => request.url === url
      );
      assert.ok(requests.length, `the player fetched ${url}`);
      assert.ok(
        requests.every(({ referer }) => !referer),
        `the player sent a referrer to ${url}`
      );
    }
  );
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  // The page's picture, as the homeserver keeps a copy of it.
  ogVideo['og:image'] = await friend.upload(png(64, [230, 230, 220]));

  const details = await me.createRoom({ name: 'Details', preset: 'public_chat' });
  await friend.join(details);
  // Deleted before this device ever showed it: nothing of it was kept.
  const unseen = await friend.send(details, 'gone before anyone looked');
  await redact(friend, details, unseen);
  await friend.send(details, 'the plan is on the board');

  const page = await newDevice(accounts[0], { notificationSettings: { keywords: ['lighthouse'] } });

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  /**
   * The message a jump went to is highlighted, and the highlight ends within
   * the two seconds v1.9.3 kept it.
   */
  const highlightEnds = async (text, what) => {
    const lit = () =>
      message(text)
        .first()
        .evaluate((row) =>
          [row, ...row.querySelectorAll('*')].some((element) =>
            getComputedStyle(element).animationName.includes('highlight')
          )
        );
    await eventually(lit, { timeout: 15_000 }).catch(() => {
      throw new Error(`${what}: the message is not highlighted`);
    });
    const since = Date.now();
    await eventually(async () => !(await lit()), { timeout: 4_000 }).catch(() => {
      throw new Error(`${what}: still highlighted ${Date.now() - since} ms on`);
    });
  };
  const deletedRows = timeline
    .locator('[data-item-id]')
    .filter({ hasText: 'This message has been deleted' });
  const openOptions = async (row) => {
    await row.hover();
    await row.getByRole('button', { name: 'Message options' }).click();
  };

  await openRoom(page, details, 'Details');
  await message('the plan is on the board').waitFor(PATIENCE);
  assert.equal(await page.getByText('Show link previews here?').count(), 0);

  // The text of a deleted message that was shown here is kept on this
  // device: its row stays, and the text can be brought back from its menu.
  const secret = await friend.send(details, 'meet at the north gate');
  await message('meet at the north gate').waitFor(PATIENCE);
  await redact(friend, details, secret, 'wrong gate');
  await message('meet at the north gate').waitFor({ state: 'detached', ...PATIENCE });
  const deleted = deletedRows.filter({ hasText: 'wrong gate' });
  await deleted.waitFor(PATIENCE);
  // The one deleted before it was shown left nothing to show.
  assert.equal(await deletedRows.count(), 1);

  await openOptions(deleted);
  await page.getByRole('button', { name: 'Show Hidden Content' }).click();
  const kept = deleted.getByText('meet at the north gate', { exact: true });
  await kept.waitFor(PATIENCE);
  assert.equal(
    await kept.evaluate((node) => getComputedStyle(node).textDecorationLine),
    'line-through'
  );
  await openOptions(deleted);
  await page.getByRole('button', { name: 'Hide Hidden Content' }).click();
  await kept.waitFor({ state: 'detached', ...PATIENCE });
  // A message that is not deleted has nothing hidden to show.
  await openOptions(message('the plan is on the board'));
  await page.getByRole('button', { name: 'Copy Link' }).waitFor(PATIENCE);
  assert.equal(await page.getByRole('button', { name: 'Show Hidden Content' }).count(), 0);
  await page.keyboard.press('Escape');
  // With "Show Redacted Content" on in the settings, the kept text shows
  // without asking, and the menu hides it for that message only.
  const switchRedactedContent = async () => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Messages', exact: true }).click(PATIENCE);
    const title = page.getByText('Show Redacted Content', { exact: true });
    const toggle = title.locator('xpath=../..').getByRole('switch');
    await toggle.click(PATIENCE);
    const on = await toggle.getAttribute('aria-checked');
    await page.keyboard.press('Escape');
    await title.waitFor({ state: 'detached', ...PATIENCE });
    return on;
  };
  assert.equal(await switchRedactedContent(), 'true');
  await kept.waitFor(PATIENCE);
  await openOptions(deleted);
  await page.getByRole('button', { name: 'Hide Hidden Content' }).click();
  await kept.waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await switchRedactedContent(), 'false');
  await deleted.waitFor(PATIENCE);
  assert.equal(await kept.count(), 0);
  // The kept text outlasts a reload.
  await page.reload();
  await openRoom(page, details, 'Details');
  await deleted.waitFor(PATIENCE);
  await openOptions(deleted);
  await page.getByRole('button', { name: 'Show Hidden Content' }).click();
  await kept.waitFor(PATIENCE);
  await openOptions(deleted);
  await page.getByRole('button', { name: 'Hide Hidden Content' }).click();
  await kept.waitFor({ state: 'detached', ...PATIENCE });
  done.deletedText = true;

  // What in a message names the user, or is one of their keywords, is marked
  // inside the text: their user name and the keyword here, as whole words.
  // Their own messages mark nothing.
  const myName = me.userId.slice(1).split(':')[0];
  await friend.send(details, `is ${myName} coming to the lighthouse tonight?`);
  await friend.send(details, 'lighthouses are tall');
  await me.send(details, 'the lighthouse is mine to keep');
  const marks = (text) => message(text).locator('mark').allInnerTexts();
  await message('coming to the lighthouse tonight').waitFor(PATIENCE);
  await message('the lighthouse is mine to keep').waitFor(PATIENCE);
  const marked = await marks('coming to the lighthouse tonight');
  assert.ok(marked.includes(myName), JSON.stringify(marked));
  assert.ok(marked.includes('lighthouse'), JSON.stringify(marked));
  assert.deepEqual(await marks('lighthouses are tall'), []);
  assert.deepEqual(await marks('the lighthouse is mine to keep'), []);
  done.marks = true;

  // So it is where a message is listed: in the inbox, and among the
  // results of a search.
  const listedIn = (where, text) =>
    where.getByTestId('search-result').filter({ hasText: text }).first();
  const markedIn = async (where, text) => {
    const found = await listedIn(where, text).locator('mark').allInnerTexts();
    assert.ok(found.includes(myName) && found.includes('lighthouse'), JSON.stringify(found));
  };
  await openHomeNotifications(page);
  const inboxList = page.getByTestId('inbox-notifications');
  await inboxList.waitFor(PATIENCE);
  // Written while the room is not open, so that it stays unread: some
  // homeservers list only those. The inbox asks the homeserver when it
  // opens.
  const called = `${myName}, the lighthouse keeper called`;
  await friend.send(details, called);
  // Some homeservers keep no list of notifications.
  const noList = inboxList.getByText('does not keep a list of notifications');
  const shows = (locator) =>
    locator.waitFor({ timeout: 4_000 }).then(
      () => true,
      () => false
    );
  await eventually(async () => {
    await page.getByTestId('home-message-search').click();
    await openHomeNotifications(page);
    return (await shows(listedIn(inboxList, called))) || shows(noList);
  }, PATIENCE);
  if ((await noList.count()) === 0) {
    await markedIn(inboxList, called);
    // Opened again, the list keeps a row from the moment it shows it: it
    // does not drop it while it checks the homeserver's list against the
    // rooms, and does not say there is nothing in between.
    await page.getByTestId('home-message-search').click();
    await inboxList.waitFor({ state: 'detached', ...PATIENCE });
    await page.evaluate((text) => {
      const frames = [];
      window.calledFrames = frames;
      const end = performance.now() + 5000;
      const tick = () => {
        const list = document.querySelector('[data-testid="inbox-notifications"]');
        if (list) {
          const rows = [...list.querySelectorAll('[data-testid="search-result"]')];
          frames.push(rows.some((row) => row.textContent.includes(text)));
        }
        if (performance.now() < end) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, called);
    await openHomeNotifications(page);
    await listedIn(inboxList, called).waitFor(PATIENCE);
    await page.waitForTimeout(3000);
    const frames = await page.evaluate(() => window.calledFrames);
    const first = frames.indexOf(true);
    assert.ok(
      first >= 0 && !frames.slice(first).includes(false),
      `the row went and came back: ${frames.map((shown) => (shown ? 1 : 0)).join('')}`
    );
    // Its Open goes to the message in its room, highlighted for a moment.
    await listedIn(inboxList, called).getByText('Open', { exact: true }).click();
    await highlightEnds(called, 'from Notifications');
    done.notificationJump = true;
  }
  await page.getByTestId('home-message-search').click();
  const searchBox = page.locator('input[name="searchInput"]');
  await searchBox.fill('tonight');
  // A homeserver takes a moment to index what was just sent.
  const tonight = 'coming to the lighthouse tonight';
  await eventually(async () => {
    await searchBox.press('Enter');
    return shows(listedIn(page, tonight));
  }, PATIENCE);
  await markedIn(page, tonight);
  done.listedMarks = true;
  // A result's Open goes to the message the same way.
  await listedIn(page, tonight).getByText('Open', { exact: true }).click();
  await highlightEnds(tonight, 'from search');
  done.searchJump = true;
  await openRoom(page, details, 'Details');

  // A room picked by its ID from the composer's suggestions links to it
  // with the servers that can find it.
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  await page.keyboard.type('notes go in #Details');
  const suggestions = page.locator('div[tabindex="-1"]', {
    has: page.getByText('Rooms', { exact: true }),
  });
  await suggestions.getByRole('button', { name: 'Details' }).click(PATIENCE);
  const mention = composer.getByText('#Details', { exact: true });
  await mention.waitFor(PATIENCE);
  // Undoing the pick takes it back in one step, and redoing brings it again.
  await page.waitForTimeout(1000);
  await page.keyboard.press('Control+z');
  await mention.waitFor({ state: 'detached', ...PATIENCE });
  await page.keyboard.press('Control+Shift+z');
  await mention.waitFor(PATIENCE);
  await page.keyboard.type('from now on');
  await page.keyboard.press('Enter');
  const linked = await eventually(async () =>
    (
      await friend.latest(details)
    ).find((event) => event.content?.formatted_body?.includes('from now on'))
  );
  assert.ok(
    linked.content.formatted_body.includes(
      `href="https://matrix.to/#/${details}?via=${me.server}"`
    ),
    linked.content.formatted_body
  );
  // Picked while its servers are still being asked for, the mention goes
  // out with the message at once: sending never waits for them. (A wait of
  // up to five seconds once held the message back.)
  const outstanding = () => page.evaluate(() => (window.heldRoomVia ?? []).length);
  await page.evaluate(() => {
    window.holdRoomVia = true;
  });
  await composer.click();
  await page.keyboard.type('and #Details');
  await suggestions.getByRole('button', { name: 'Details' }).click(PATIENCE);
  await mention.waitFor(PATIENCE);
  assert.ok((await outstanding()) > 0, 'the servers of the mention were not being asked for');
  await page.keyboard.type('at once');
  await page.keyboard.press('Enter');
  await mention.waitFor({ state: 'detached', timeout: 2000 });
  assert.ok((await outstanding()) > 0, 'the servers were answered before the message went');
  const atOnce = await eventually(async () =>
    (
      await friend.latest(details)
    ).find((event) => event.content?.formatted_body?.includes('at once'))
  );
  assert.ok(
    atOnce.content.formatted_body.includes(`href="https://matrix.to/#/${details}`),
    atOnce.content.formatted_body
  );
  // Answered after the pick, the servers are kept with the mention, and the
  // message sent then carries them.
  await composer.click();
  await page.keyboard.type('then #Details');
  await suggestions.getByRole('button', { name: 'Details' }).click(PATIENCE);
  await mention.waitFor(PATIENCE);
  assert.ok((await outstanding()) > 0, 'the servers of the mention were not being asked for');
  assert.equal(await composer.locator('[data-via]').count(), 0);
  await page.evaluate(() => window.releaseRoomVia());
  await composer.locator(`[data-via="${me.server}"]`).waitFor(PATIENCE);
  await page.keyboard.type('once known');
  await page.keyboard.press('Enter');
  const known = await eventually(async () =>
    (
      await friend.latest(details)
    ).find((event) => event.content?.formatted_body?.includes('once known'))
  );
  assert.ok(
    known.content.formatted_body.includes(`href="https://matrix.to/#/${details}?via=${me.server}"`),
    known.content.formatted_body
  );
  done.via = true;

  // An edited message shows what it said before, struck through, oldest
  // first, from its menu. Deleted, it keeps what it said first.
  const edit = (eventId, body) =>
    friend.sendEvent(details, 'm.room.message', {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
    });
  const drafted = await friend.send(details, 'version one');
  await message('version one').waitFor(PATIENCE);
  await edit(drafted, 'version two');
  await edit(drafted, 'version three');
  const latest = message('version three');
  await latest.getByText('(edited)').waitFor(PATIENCE);
  await openOptions(latest);
  await page.getByRole('button', { name: 'Show Hidden Content' }).click();
  await latest.getByText('version two', { exact: true }).waitFor(PATIENCE);
  assert.deepEqual(await latest.getByText(/^version (one|two)$/).allInnerTexts(), [
    'version one',
    'version two',
  ]);
  assert.equal(
    await latest
      .getByText('version one', { exact: true })
      .evaluate((node) => getComputedStyle(node).textDecorationLine),
    'line-through'
  );
  await openOptions(latest);
  await page.getByRole('button', { name: 'Hide Hidden Content' }).click();
  await latest
    .getByText('version one', { exact: true })
    .waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await latest.getByText(/^version (one|two)$/).count(), 0);
  await redact(friend, details, drafted);
  const gone = deletedRows.filter({ hasNot: page.getByText('wrong gate') });
  await gone.waitFor(PATIENCE);
  await openOptions(gone);
  await page.getByRole('button', { name: 'Show Hidden Content' }).click();
  await gone.getByText('version one', { exact: true }).waitFor(PATIENCE);
  done.earlierVersions = true;

  // The keys of an encrypted room's history go with an invite: the friend
  // writes in the app before inviting, and the messages they wrote name them
  // as the one who shared their keys. A message written after the join
  // names nobody.
  const notes = await friend.createRoom({
    name: 'Field notes',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const friendPage = await newDevice(accounts[1]);
  // The app has set up the account's identity: keys go only from and to
  // devices that an identity signed.
  const identityReady = '[data-testid="recovery-tab"][data-need="setup"]';
  await friendPage.locator(identityReady).waitFor(PATIENCE);
  await page.locator(identityReady).waitFor(PATIENCE);
  await openRoom(friendPage, notes, 'Field notes');
  // The first encrypted room open on a device asks whether to show link
  // previews in encrypted rooms; the answer is the account's, kept on the
  // device.
  const question = (on) => on.getByText('Show link previews here?', { exact: true });
  const answerOf = (on, account) =>
    on.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? 'null'),
      `encUrlPreview${account}`
    );
  await question(friendPage).waitFor(PATIENCE);
  await friendPage.getByRole('button', { name: 'Show previews', exact: true }).click();
  await question(friendPage).waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(await answerOf(friendPage, friend.userId), { decided: true, show: true });
  const friendTimeline = friendPage.getByTestId('timeline');
  await say(friendPage, 'the creek rose overnight');
  await friendTimeline.getByText('the creek rose overnight').waitFor(PATIENCE);
  await friendPage.getByRole('button', { name: 'More options' }).click();
  await friendPage.getByRole('button', { name: 'Invite', exact: true }).click();
  await friendPage.locator('input[name="userIdInput"]').fill(me.userId);
  await friendPage.getByRole('button', { name: 'Invite', exact: true }).last().click();
  await eventually(async () => {
    const member = await friend
      .get(
        `/rooms/${encodeURIComponent(notes)}/state/m.room.member/${encodeURIComponent(me.userId)}`
      )
      .catch(() => undefined);
    return member?.membership === 'invite';
  });
  await friendPage.keyboard.press('Escape');

  // Home's Invites row lists the invite once this device has heard of it.
  await eventually(async () => {
    await page.getByTestId('home-tab').click();
    await page.getByTestId('home-invites').click();
    return shows(page.getByText('Field notes', { exact: true }));
  }, PATIENCE);
  await page.getByRole('button', { name: 'Accept', exact: true }).click();
  await page.getByTestId('room-title').getByText('Field notes', { exact: true }).waitFor(PATIENCE);
  // Sent away without an answer, the question waits for another launch.
  await question(page).waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await question(page).waitFor({ state: 'detached', ...PATIENCE });
  // Named as the room knows them: by their display name, else their user
  // name.
  const profile = await friend
    .get(`/profile/${encodeURIComponent(friend.userId)}`)
    .catch(() => ({}));
  const friendName = profile.displayname || friend.userId.slice(1).split(':')[0];
  const shared = message('the creek rose overnight');
  await shared.waitFor(PATIENCE);
  const note = shared.getByRole('note');
  await note.getByText(`Keys shared by ${friendName}`).waitFor(PATIENCE);
  assert.equal(
    await note.getAttribute('title'),
    `${friend.userId} shared the keys to this message when they invited you. Its authenticity can't be verified.`
  );
  // A message written now is readable. Whether its keys count as shared
  // depends on whether the bundle or the friend's own key came first.
  await say(friendPage, 'bring boots');
  await message('bring boots').waitFor(PATIENCE);
  done.keyForwarder = true;

  // Not again in this session, and never in a room that is not encrypted.
  await openRoom(page, details, 'Details');
  await message('the plan is on the board').waitFor(PATIENCE);
  await openRoom(page, notes, 'Field notes');
  await message('bring boots').waitFor(PATIENCE);
  await page.waitForTimeout(1000);
  assert.equal(await question(page).count(), 0);
  // Sent away, the question leaves no answer: only that this tab is not to
  // ask again.
  assert.notEqual((await answerOf(page, me.userId))?.decided, true);
  done.previewQuestion = true;

  // Without that answer, a link written in the encrypted room gets no
  // preview: not in its timeline, not in the inbox, not among the results
  // of a search. Each is checked on the message as it is shown, beside a
  // link in a room that is not encrypted, where the ordinary setting holds
  // and shows a preview in the same place.
  const asked = () => page.evaluate(() => window.previewAsks ?? []);
  // The holder of a message's link previews is there when the message shows
  // previews, empty while the homeserver has none for an invented link.
  const previews = (locator) => locator.getByTestId('url-previews');
  const SHOWN = { ...PATIENCE, state: 'attached' };
  const boardLink = 'https://board.example.invalid/plan';
  const gaugeLink = 'https://gauge.example.invalid/creek';
  const board = 'the plan is also at';
  const gauge = 'the creek gauge reads high';
  // Written while the inbox is open, so that both are unread there. Both
  // name the account: this device lists the encrypted one only then.
  await openHomeNotifications(page);
  await inboxList.waitFor(PATIENCE);
  await friend.send(details, `${myName}, ${board} ${boardLink}`);
  await say(friendPage, `${myName}, ${gauge} ${gaugeLink}`);
  await eventually(async () => {
    await page.getByTestId('home-message-search').click();
    await openHomeNotifications(page);
    return (await shows(listedIn(inboxList, board))) && shows(listedIn(inboxList, gauge));
  }, PATIENCE);
  await previews(listedIn(inboxList, board)).waitFor(SHOWN);
  assert.equal(
    await previews(listedIn(inboxList, gauge)).count(),
    0,
    'the inbox shows a preview of a link in the encrypted room'
  );
  await openRoom(page, details, 'Details');
  await previews(message(board)).waitFor(SHOWN);
  await openRoom(page, notes, 'Field notes');
  await message(gauge).waitFor(PATIENCE);
  assert.equal(
    await previews(message(gauge)).count(),
    0,
    'the timeline shows a preview of a link in the encrypted room'
  );
  await page.getByTestId('home-message-search').click();
  const searchInput = page.locator('input[name="searchInput"]');
  await searchInput.fill('plan');
  await eventually(async () => {
    await searchInput.press('Enter');
    return shows(listedIn(page, board));
  }, PATIENCE);
  await previews(listedIn(page, board)).waitFor(SHOWN);
  await searchInput.fill('gauge');
  // A browser window without the private storage that the index of
  // encrypted rooms needs (Playwright's WebKit) says so instead of finding it.
  const noEncryptedSearch = page.getByText('Encrypted search is unavailable in this window', {
    exact: false,
  });
  await eventually(async () => {
    await searchInput.press('Enter');
    return (await shows(listedIn(page, gauge))) || shows(noEncryptedSearch);
  }, PATIENCE);
  if (await shows(listedIn(page, gauge)))
    assert.equal(
      await previews(listedIn(page, gauge)).count(),
      0,
      'a search result shows a preview of a link in the encrypted room'
    );
  else console.log('encrypted search unavailable in this browser: its result not checked');
  // Nor was the homeserver asked for one from anywhere until now.
  assert.equal(
    (await asked()).includes(gaugeLink),
    false,
    'the encrypted link was sent for a preview'
  );
  done.noPreviewWithoutAnswer = true;
  // Details was left while it offered the way back to where reading
  // stopped, so it is still unread, and an unread row shows no typing.
  await openRoom(page, notes, 'Field notes');
  const detailsBadge = page.locator(`[data-room-id="${details}"][data-highlight="true"]`);
  if (await shows(detailsBadge)) {
    await page.locator(`[data-room-id="${details}"]`).click({ button: 'right' });
    await page.getByRole('button', { name: 'Mark as Read' }).click();
    await detailsBadge.waitFor({ state: 'detached', ...PATIENCE });
  }

  // Someone typing in a room that is not open shows in its row, and goes
  // when they stop.
  const row = (roomId) => page.locator(`[data-room-id="${roomId}"]`);
  const typing = () => row(details).getByTestId('room-typing');
  await friend.setTyping(details, true);
  await typing().waitFor(PATIENCE);
  await friend.setTyping(details, false);
  await typing().waitFor({ state: 'detached', ...PATIENCE });
  // Opened while they type, the room's row shows it no more; left, it shows
  // it again, as they are still typing.
  await friend.setTyping(details, true);
  await typing().waitFor(PATIENCE);
  await openRoom(page, details, 'Details');
  await typing().waitFor({ state: 'detached', ...PATIENCE });
  await openRoom(page, notes, 'Field notes');
  await typing().waitFor(PATIENCE);
  // With "Hide Typing & Read Receipts" switched on while they type, no row
  // shows it; switched off again, the row shows it again.
  const switchHideActivity = async () => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'General', exact: true }).click(PATIENCE);
    const title = page.getByText('Hide Typing & Read Receipts', { exact: true });
    const toggle = title.locator('xpath=../..').getByRole('switch');
    await toggle.click(PATIENCE);
    const on = await toggle.getAttribute('aria-checked');
    await page.keyboard.press('Escape');
    await title.waitFor({ state: 'detached', ...PATIENCE });
    return on;
  };
  await friend.setTyping(details, true);
  assert.equal(await switchHideActivity(), 'true');
  await typing().waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await switchHideActivity(), 'false');
  await typing().waitFor(PATIENCE);
  await friend.setTyping(details, false);
  done.typing = true;

  await openRoom(page, details, 'Details');
  await checkPreviewPlayers(page, friend, details, message);
  done.previewPlayers = true;
  await checkReceivedDocuments(page, friend, details, message);
  done.receivedDocuments = true;

  // A session ended elsewhere, as when a lost device is signed out from
  // another one: the page says so and waits, and nothing of the account goes
  // before the user's press; with it, none of the texts it showed are kept.
  const keptTexts = () => page.evaluate(() => localStorage.getItem('dirac_message_cache') ?? '');
  await eventually(async () => (await keptTexts()).includes('meet at the north gate'));
  await me.post('/logout/all', {});
  const waiting = page.getByTestId('session-ended');
  await waiting.getByText(/ has ended\. Log in again to continue\.$/).waitFor(PATIENCE);
  await page.waitForTimeout(2000);
  assert.ok((await keptTexts()).includes('meet at the north gate'), 'deleted without a press');
  // "Log in again" keeps the account's data; removing it deletes the text.
  await waiting.getByRole('button', { name: 'Remove from This Device' }).click();
  const ended = page.getByTestId('session-left-notice');
  await ended.getByText('Signed Out', { exact: true }).waitFor(PATIENCE);
  await ended
    .getByText('was ended on its homeserver, so it was signed out of this device.')
    .waitFor(PATIENCE);
  await eventually(async () => !(await keptTexts()).includes('meet at the north gate'));
  done.sessionEnded = true;

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const shown = await Promise.all(
      pages.map(async (page) => {
        const text = await page.evaluate(() => document.body.innerText).catch(() => '');
        return `URL: ${page.url()}\nPAGE: ${text.slice(-1500)}`;
      })
    );
    shown.forEach((text) => console.error(text));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, ...done }));
} finally {
  await browser.close();
}
