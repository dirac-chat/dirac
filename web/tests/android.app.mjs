// Drives the Android app, with the backend running natively in it, against a
// real homeserver: the UI loaded from Tauri's own origin, login, the room
// list, a room's history, receiving and sending, a picture and a video served
// by the backend's `dirac-media` scheme, a range request, sound larger than
// one range answer played through and seeked, a file that reaches the
// backend in parts, and an empty file.
//
// It needs the app installed and started on a device or emulator that adb
// sees, with WebView debugging on (the app's `devtools` feature turns it on),
// the homeserver reachable from the device at the address the suite is given
// (`adb reverse` for a local one), and fresh app data. See the README.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _android as android } from 'playwright-core';
import { device, png } from './support/homeserver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
// Where the UI loads from: Tauri's own origin, or the dev server's page in a
// debug build (`http://localhost:9080`).
const origin = process.env.ANDROID_TEST_ORIGIN ?? 'http://tauri.localhost';
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };

/** A one-second test pattern as WebM, when ffmpeg is there to make it. */
const clip = (() => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'clip.webm');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=64x64:rate=10',
      '-c:v',
      'libvpx',
      '-y',
      path,
    ]);
    return readFileSync(path);
  } catch {
    return undefined;
  }
})();

/**
 * A minute of noise as WAV, about 11 MB: more than two answers to a range
 * request carry (4 MiB each). Sound, because the emulator itself crashes
 * now and then while its WebView decodes video.
 */
const longSound = (() => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'noise.wav');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anoisesrc=d=60:c=pink:r=48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      '-y',
      path,
    ]);
    return readFileSync(path);
  } catch {
    return undefined;
  }
})();

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
await friend.join(talk);
await friend.send(talk, 'morning from the other side');

const [phone] = await android.devices();
if (!phone) throw new Error('no Android device');
const webview = await phone.webView({ pkg });
const page = await webview.page();
const shot = async (name) => {
  if (shots) writeFileSync(join(shots, `${name}.png`), await page.screenshot());
};

const run = async () => {
  // The UI comes from Tauri's own origin, with no service worker.
  const href = await page.evaluate(() => window.location.href);
  assert.ok(href.startsWith(origin), `loaded from ${href}`);
  assert.ok(!(await page.evaluate(() => !!navigator.serviceWorker?.controller)));

  // The form must be the one of the homeserver under test before anything
  // is typed: the app opens on the default homeserver's page.
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(homeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for homeserver'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const row = page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true });
  await row.waitFor(PATIENCE);
  await shot('1-room-list');
  // A fresh install on Android asks once whether media loads on mobile data,
  // whatever the network. "Always" keeps what media did before the question.
  const prompt = page.getByText('Load media automatically on mobile data?');
  await prompt.waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Always', exact: true }).click();
  await prompt.waitFor({ ...PATIENCE, state: 'hidden' });
  await row.click();
  const timeline = page.getByTestId('timeline');
  await timeline.getByText('morning from the other side').waitFor(PATIENCE);
  await friend.send(talk, 'still there?');
  await timeline.getByText('still there?').waitFor(PATIENCE);

  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type('sent from the phone');
  await page.keyboard.press('Enter');
  const deadline = Date.now() + PATIENCE.timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const latest = await friend.latest(talk);
    if (latest.some((e) => e.content?.body === 'sent from the phone' && e.sender === me.userId)) {
      break;
    }
    if (Date.now() > deadline) throw new Error('the message never reached the homeserver');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
  }

  // A picture, through the backend's media scheme, which answers ranges.
  const picture = await friend.upload(png(64, [200, 80, 40]));
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sunset.png',
    url: picture,
    info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
  });
  await page.waitForFunction(
    () => {
      const img = document.querySelector('[data-testid="timeline"] img[alt="sunset.png"]');
      return img && img.complete && img.naturalWidth > 0;
    },
    null,
    PATIENCE
  );
  const base = await page.evaluate(() =>
    window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media')
  );
  assert.equal(base, 'http://dirac-media.localhost/');
  const ranged = await page.evaluate(
    async ([media, account, mxc]) => {
      const [, server, id] = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
      const response = await fetch(
        `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
        { headers: { Range: 'bytes=0-7' } }
      );
      return { status: response.status, length: (await response.arrayBuffer()).byteLength };
    },
    [base, me.userId, picture]
  );
  assert.deepEqual(ranged, { status: 206, length: 8 });

  // A video streams from the scheme itself.
  if (clip) {
    const video = await friend.upload(clip, 'video/webm');
    await friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.video',
      body: 'pattern.webm',
      url: video,
      info: { mimetype: 'video/webm', size: clip.length, w: 64, h: 64 },
    });
    const played = await page.waitForFunction(
      () => {
        const rows = Array.from(
          document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
        );
        const item = rows.filter((r) => r.innerText.includes('pattern.webm')).pop();
        const player = item?.querySelector('video');
        if (item && !player) {
          Array.from(item.querySelectorAll('button'))
            .find((button) => button.innerText.trim() === 'Watch')
            ?.click();
        }
        return player && player.readyState >= 1 ? player.currentSrc || player.src : null;
      },
      null,
      PATIENCE
    );
    const src = await played.jsonValue();
    assert.ok(src.startsWith(base), `played from ${src}`);
  }

  // Sound larger than one range answer plays, and plays to its end from a
  // seek past what the first answer carried: the scheme answers `bytes=0-`
  // with the first 4 MiB only, and the player asks on for the rest.
  if (longSound) {
    const MAX_RANGE = 4 * 1024 * 1024;
    assert.ok(longSound.length > 2 * MAX_RANGE, `the long sound is ${longSound.length} bytes`);
    const sound = await friend.upload(longSound, 'audio/wav');
    await friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.audio',
      body: 'noise.wav',
      url: sound,
      info: { mimetype: 'audio/wav', size: longSound.length, duration: 60_000 },
    });
    const open = await page.evaluate(
      async ([media, account, mxc]) => {
        const [, server, id] = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
        // The backend answers within 8 s on Android: until it has the file,
        // a 503 says when to ask again.
        let waited = 0;
        const ask = async () => {
          const response = await fetch(
            `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
            { headers: { Range: 'bytes=0-' } }
          );
          if (response.status !== 503 || !response.headers.get('Retry-After')) return response;
          waited += 1;
          await new Promise((resolve) => {
            setTimeout(resolve, 1000);
          });
          return ask();
        };
        const response = await ask();
        const opened = {
          status: response.status,
          range: response.headers.get('Content-Range'),
          length: (await response.arrayBuffer()).byteLength,
          waited,
        };
        // A range from the middle comes back as exactly those bytes. Android's
        // webview skips to a range's first byte in the answer it is given;
        // wry keeps that skip off the body.
        const middle = await fetch(
          `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
          { headers: { Range: 'bytes=5000000-5000099' } }
        );
        return {
          ...opened,
          middle: {
            status: middle.status,
            range: middle.headers.get('Content-Range'),
            bytes: Array.from(new Uint8Array(await middle.arrayBuffer())),
          },
        };
      },
      [base, me.userId, sound]
    );
    console.log(`the long sound was asked for again ${open.waited} times`);
    delete open.waited;
    const { middle } = open;
    delete open.middle;
    assert.equal(middle.status, 206);
    assert.equal(middle.range, `bytes 5000000-5000099/${longSound.length}`);
    assert.deepEqual(middle.bytes, Array.from(longSound.subarray(5_000_000, 5_000_100)));
    assert.deepEqual(open, {
      status: 206,
      range: `bytes 0-${MAX_RANGE - 1}/${longSound.length}`,
      length: MAX_RANGE,
    });
    await page.waitForFunction(
      () => {
        const rows = Array.from(
          document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
        );
        const item = rows.filter((r) => r.innerText.includes('noise.wav')).pop();
        const player = item?.querySelector('audio');
        if (item && !player?.currentSrc) {
          Array.from(item.querySelectorAll('button'))
            .find((button) => button.innerText.trim() === 'Play')
            ?.click();
        }
        return player && player.readyState >= 1;
      },
      null,
      PATIENCE
    );
    const watched = await page.evaluate(async () => {
      const rows = Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'));
      const player = rows
        .filter((r) => r.innerText.includes('noise.wav'))
        .pop()
        .querySelector('audio');
      player.muted = true;
      const until = (event, test = () => true) =>
        new Promise((resolve) => {
          const listening = new AbortController();
          const done = (value) => {
            listening.abort();
            resolve(value);
          };
          const { signal } = listening;
          player.addEventListener(event, () => test() && done(event), { signal });
          player.addEventListener(
            'error',
            () => done(`error ${player.error?.code} at ${player.currentTime}`),
            { signal }
          );
          setTimeout(() => done(`stuck at ${player.currentTime}`), 60_000);
        });
      const started = until('timeupdate', () => player.currentTime > 0.3);
      await player.play();
      const playing = await started;
      // Near the end, far past the first answer.
      const ended = until('ended');
      player.currentTime = player.duration - 1;
      const outcome = playing === 'timeupdate' ? await ended : playing;
      // Back into the middle, which needs a range that starts there.
      const seeked = until('seeked');
      player.currentTime = player.duration / 2;
      return {
        outcome,
        seeked: await seeked,
        src: player.currentSrc,
        duration: Math.round(player.duration),
      };
    });
    assert.equal(watched.outcome, 'ended');
    assert.equal(watched.seeked, 'seeked', 'the long sound did not seek');
    assert.ok(watched.src.startsWith(base), `played from ${watched.src}`);
    assert.equal(watched.duration, 60);
  }
  await shot('2-room');

  // A file larger than one part of the hand-over reaches the backend in
  // parts and arrives whole. The page's file input is put in the document
  // when the page clicks it, instead of opening the system's picker, so
  // that the suite can give it the file.
  await page.evaluate(() => {
    const { click } = HTMLInputElement.prototype;
    HTMLInputElement.prototype.click = function pick() {
      if (this.type === 'file' && !this.isConnected) {
        this.setAttribute('data-test-picker', '');
        document.body.appendChild(this);
        return undefined;
      }
      return click.call(this);
    };
  });
  /** Picks a file in the composer, sends it, and checks what arrived. */
  const sendFile = async (name, buffer) => {
    await page.locator('button[aria-label="Attach"]').click();
    // On a phone the button opens a sheet first.
    await page.getByText('Files', { exact: true }).click(PATIENCE);
    await page
      .locator('input[data-test-picker]')
      .last()
      .setInputFiles({ name, mimeType: 'text/plain', buffer });
    await page.getByText(name).first().waitFor(PATIENCE);
    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.press('Enter');
    const until = Date.now() + PATIENCE.timeout;
    let sent;
    while (!sent) {
      if (Date.now() > until) throw new Error(`${name} never reached the homeserver`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      // eslint-disable-next-line no-await-in-loop
      sent = (await friend.latest(talk)).find(
        (e) => e.content?.msgtype === 'm.file' && e.content.body === name
      );
    }
    const [, fileServer, fileId] = sent.content.url.match(/^mxc:\/\/([^/]+)\/(.+)$/);
    const stored = await friend.download(fileServer, fileId);
    assert.equal(stored.length, buffer.length, `${name} arrived at another size`);
    assert.ok(stored === buffer.toString(), `${name} arrived changed`);
  };
  await sendFile(
    'phone-notes.txt',
    Buffer.from(
      'notes taken on the phone, line after line\n'.repeat(Math.ceil((9 * 1024 * 1024 + 123) / 42))
    )
  );
  // An empty file goes too; Synapse refuses an upload without a length.
  await sendFile('empty-note.txt', Buffer.alloc(0));
  await shot('3-file-sent');
};

try {
  await run();
  console.log('android app: ok');
} catch (error) {
  await shot('failure').catch(() => undefined);
  console.error(await page.evaluate(() => document.body.innerText.slice(0, 1500)).catch(() => ''));
  throw error;
} finally {
  await phone.close().catch(() => undefined);
}
