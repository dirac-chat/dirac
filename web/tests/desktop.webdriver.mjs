// Drives the desktop app itself: the Tauri shell with the backend running
// natively in its process, against a real homeserver. It checks what the web
// suites cannot: the UI loaded from Tauri's own protocol, the IPC transport,
// media served by the backend's `dirac-media` scheme (encrypted media decrypted
// there), and files taken from the composer's file input and handed to the
// backend a part at a time. WebKit answers the file input itself under
// WebDriver, so the GTK file dialog is not involved. With
// DIRAC_TEST_RTC_FOCUS, the address of a JWT service, it also starts a call
// with WebKit's fake camera and microphone (`DIRAC_TEST_MOCK_MEDIA` set for
// the app) and signs in through a proxy that offers that service as the
// homeserver's call transport.
//
// Linux only. It needs a debug or release build of the app (`DIRAC_APP`),
// tauri-driver on `WEBDRIVER_URL` with WebKitWebDriver behind it, an X
// display, and the homeserver and accounts the other suites take. See the
// README.

import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { networkInterfaces, tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { HIDE_SECRETS, captureFailure, sameSecret } from './support/secrets.mjs';
import { device, png } from './support/homeserver.mjs';
import { prefetchSettings } from './support/prefetchSettings.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { checkFrame, probeFrame, startOldService } from './support/legacyFrame.mjs';
import { scrubber } from './support/scrub.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';
import { nativeUi } from './support/nativeUi.mjs';
import { startNotificationServer, startTray } from './support/notificationServer.mjs';
import { askWindowToClose } from './support/x11.mjs';
import { checkStarts } from './support/desktopStart.mjs';
import { checkListedAsHere, readMemberSections } from './support/memberSections.mjs';
import { installRawLink } from './support/rawLink.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
// Failure output names no homeserver, call transport, account, room or token.
const { scrub, learn } = scrubber(homeserver);
if (focus) learn(focus);
const proxyPort = Number(process.env.CALL_TEST_PROXY_PORT ?? 8301);
const proxy = focus ? await startRtcProxy({ homeserver, focus, port: proxyPort }) : undefined;
// The address the app signs in to.
const appHomeserver = proxy ? `http://127.0.0.1:${proxyPort}` : homeserver;
const MEMBER = 'org.matrix.msc3401.call.member';
const files = mkdtempSync(join(tmpdir(), 'dirac-desktop-'));

const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const PATIENCE = { timeout: 60_000 };
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
// A name a notification server that reads markup would take apart, given
// before the friend joins any room: one that does not gets it as it is.
const friendName = 'Kit & <Co>';
await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
  displayname: friendName,
});

const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
await friend.join(talk);
await friend.send(talk, 'morning');
await friend.send(talk, 'did the build finish?');
const vault = await me.createRoom({
  name: 'Vault',
  preset: 'private_chat',
  initial_state: [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  ],
});

// Where the app's download folder is: a folder of this run's own, named in
// the XDG user directories of the app's (throwaway) configuration.
const downloads = mkdtempSync(join(tmpdir(), 'dirac-downloads-'));
if (process.env.XDG_CONFIG_HOME) {
  writeFileSync(
    join(process.env.XDG_CONFIG_HOME, 'user-dirs.dirs'),
    `XDG_DOWNLOAD_DIR="${downloads}"\n`
  );
}
// A 64 by 64 blue square, encoded as HEVC in a HEIF container.
const SKY_HEIC =
  'AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABKm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABSgAAABYAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAK5pcHJwAAAAkWlwY28AAAB1aHZjQwEBYAAAAJAAAAAAAB7wAPz9+PgAAA8DoAABABhAAQwB//8BYAAAAwCQAAADAAADAB6VmAmhAAEAKEIBAQFgAAADAJAAAAMAAAMAHqAggQWWVmkkyvAWgIAAAAMAgAAADISiAAEAB0QBwXK0IkAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABVpcG1hAAAAAAAAAAEAAQKBAgAAAB5tZGF0AAAAEigBrx2A98+A/8nOjT1H1M2vHw==';

// The suite's own notification server on the app's session bus, unless a
// desktop's runs there already. Closing the window hides it in the tray
// without asking first, as after the first time.
let notificationServer = await startNotificationServer().catch((error) => {
  if (!String(error.message).startsWith('another program serves')) throw error;
  console.log(`notifications: not checked, ${error.message}`);
  return undefined;
});
await startTray();
if (process.env.XDG_CONFIG_HOME) {
  const config = join(
    process.env.XDG_CONFIG_HOME,
    process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev'
  );
  mkdirSync(config, { recursive: true });
  const settings = join(config, 'desktop-settings.json');
  if (!existsSync(settings)) {
    writeFileSync(
      settings,
      JSON.stringify({
        closeToTrayEnabled: true,
        closeWarningSeen: true,
        closeToTrayToastSeen: true,
        proxyUrl: null,
        callsDisabled: false,
      })
    );
  }
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** A PDF of one empty page, with its cross-reference table worked out. */
const onePagePdf = () => {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
};

const startSession = () =>
  wd.session({
    browserName: 'wry',
    'tauri:options': { application: app },
  });
// The first frames of a start in each theme (support/desktopStart.mjs). The
// last start goes on, with no theme chosen and the system's light. A later
// step starts the app again.
let session = await checkStarts({ startSession, app, shots });

const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);
const waitFor = (css, options = PATIENCE) =>
  eventually(() => exists(css), { ...options, what: css });
// React may render the element again between finding and clicking it, so a
// stale element is looked up afresh.
const click = (css) =>
  eventually(
    async () => {
      const [element] = await session.find(css);
      if (!element) return undefined;
      try {
        await session.click(element);
      } catch (error) {
        if (String(error.message).includes('stale element reference')) return undefined;
        throw error;
      }
      return true;
    },
    { ...PATIENCE, what: css }
  );
/** Clicks the element under `css` that shows `text`. */
const clickText = async (css, text) => {
  const element = await eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll(arguments[0]))
           .find((el) => (el.innerText ?? "").trim() === arguments[1]) ?? null`,
        css,
        text
      ),
    { ...PATIENCE, what: `${css} showing ${text}` }
  );
  await session.click(elementId(element));
};
const typeInto = async (css, text) => {
  const [element] = await session.find(css);
  await session.type(element, text);
};
const shot = async (name) => {
  if (!shots) return;
  writeFileSync(join(shots, `${name}.png`), await session.screenshot());
};
const timelineHas = (text) =>
  js(
    `return Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
       .some((row) => row.innerText.includes(arguments[0]))`,
    text
  );
const ENTER = '\uE007';

/** A one-second test pattern as WebM, when ffmpeg is there to make it. */
const clip = (() => {
  const path = join(files, 'clip.webm');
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
    return path;
  } catch {
    return undefined;
  }
})();

/**
 * Waits for the video of a message to play from the backend's scheme, and
 * returns its address. Starts it where the player waits to be asked.
 */
const playingVideo = async (body) =>
  eventually(
    () =>
      js(
        `const rows = Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'));
         const row = rows.filter((item) => item.innerText.includes(arguments[0])).pop()
           ?? rows.filter((item) => item.querySelector('video')).pop();
         if (!row) return null;
         const video = row.querySelector('video');
         if (!video) {
           const watch = Array.from(row.querySelectorAll('button'))
             .find((button) => button.innerText.trim() === 'Watch');
           if (watch) watch.click();
           return null;
         }
         const src = video.currentSrc || video.src || row.querySelector('source')?.src;
         return video.readyState >= 1 && src ? src : null;`,
        body
      ),
    { what: `the video ${body} to play` }
  );

/**
 * Attaches a file through the composer's Attach button. Under WebDriver,
 * WebKit answers a page's file chooser itself, with the files sent to the
 * input by Element Send Keys, so no dialog shows. The page's input is not in
 * the document; the test puts it there when the page clicks it, to reach it.
 * The page gets a File backed by the file on disk, as from the dialog.
 */
const attach = async (path) => {
  await js(`
    if (!window.__pickerHook) {
      window.__pickerHook = true;
      const click = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function () {
        if (this.type === 'file' && !this.isConnected) {
          this.setAttribute('data-test-picker', '');
          this.style.cssText =
            'position:fixed;left:0;bottom:0;width:4px;height:4px;opacity:0.01;overflow:hidden';
          document.body.appendChild(this);
        }
        return click.call(this);
      };
    }
    document.querySelectorAll('input[data-test-picker]').forEach((input) => input.remove());
  `);
  await click('button[aria-label="Attach"]');
  const [input] = await eventually(
    async () => {
      const found = await session.find('input[data-test-picker]');
      return found.length > 0 ? found : undefined;
    },
    { ...PATIENCE, what: "the composer's file input" }
  );
  await session.type(input, path);
  // WebKit's own button in it is wider than the input and takes the clicks
  // meant for what lies under it. It stays in the page, as the files are read
  // from it, but takes no more clicks.
  await js(`document.querySelectorAll('input[data-test-picker]').forEach((one) => {
    one.style.pointerEvents = 'none';
  });`);
};

/** Waits for the upload board to list a file, and returns how long it took. */
const attached = async (name, started = Date.now()) => {
  await eventually(() => js('return document.body.innerText.includes(arguments[0])', name), {
    what: `${name} on the upload board`,
  });
  return Date.now() - started;
};

/** Clicks the Download button of the latest message that shows `name`. */
const clickDownload = async (name) => {
  const button = await eventually(
    () =>
      js(
        `const row = Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
           .filter((item) => item.innerText.includes(arguments[0])).pop();
         return row
           ? Array.from(row.querySelectorAll('button'))
               .find((b) => b.innerText.trim().startsWith('Download (')) ?? null
           : null`,
        name
      ),
    { ...PATIENCE, what: `the Download button of ${name}` }
  );
  await session.click(elementId(button));
};

/** Waits for the download bar to say `text`. */
const downloadSays = (text) =>
  eventually(() => js('return document.body.innerText.includes(arguments[0])', text), {
    ...PATIENCE,
    what: `"${text}"`,
  });

/**
 * Answers the Save dialog the backend opened: with a path typed into it, or
 * with Escape. XDOTOOL names an xdotool that drives the native dialog on the
 * virtual display.
 */
const xdotool = process.env.XDOTOOL ?? 'xdotool';
const answerSaveDialog = async (path) => {
  await eventually(
    () => {
      try {
        // `type` takes every word after it as text: the keys after it go
        // in calls of their own, to the window focused by the first.
        execFileSync(
          xdotool,
          [
            'search',
            '--onlyvisible',
            '--name',
            '^Save File$',
            'windowfocus',
            '--sync',
            '%1',
            'key',
            path ? 'ctrl+a' : 'Escape',
          ],
          { stdio: 'ignore' }
        );
        if (path) {
          execFileSync(xdotool, ['type', '--delay', '2', path], { stdio: 'ignore' });
          execFileSync(xdotool, ['key', 'Return'], { stdio: 'ignore' });
        }
        return true;
      } catch (e) {
        // Without xdotool nothing can answer the dialog: say so instead of
        // waiting. Any other failure means the dialog is not up yet.
        if (e.code === 'ENOENT') throw new Error(`no xdotool at "${xdotool}" (set XDOTOOL)`);
        return undefined;
      }
    },
    { ...PATIENCE, what: 'the Save dialog' }
  );
  // The dialog closes on the key press, and xdotool can stop at the vanished
  // window before it lets the key go: the display then repeats the key, and
  // a stuck Escape closes every dialog the suite opens later.
  try {
    execFileSync(xdotool, ['keyup', 'Escape', 'Return', 'ctrl', 'a'], { stdio: 'ignore' });
  } catch {
    // Nothing was held.
  }
};

/** The names of the windows on the display, to say what is up when one is missing. */
const windowNames = () => {
  try {
    return execFileSync(
      xdotool,
      ['search', '--onlyvisible', '--name', '.', 'getwindowname', '%@'],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n');
  } catch {
    return [];
  }
};

/** Whether a window titled `title` is up. */
const shown = (title) => {
  try {
    execFileSync(xdotool, ['search', '--onlyvisible', '--name', title], { stdio: 'ignore' });
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`no xdotool at "${xdotool}" (set XDOTOOL)`);
    return false;
  }
};

/** Closes the native message box titled `title` with Escape, which declines it. */
const declineMessageBox = async (title) => {
  await eventually(() => shown(title) || undefined, {
    ...PATIENCE,
    what: `the message box "${title}"`,
  }).catch((error) => {
    throw new Error(`${error.message}; windows up: ${JSON.stringify(windowNames())}`);
  });
  try {
    execFileSync(
      xdotool,
      ['search', '--onlyvisible', '--name', title, 'windowfocus', '--sync', '%1', 'key', 'Escape'],
      { stdio: 'ignore' }
    );
  } catch {
    // xdotool can fail on the window the key closed; whether it closed is
    // checked below.
  }
  try {
    execFileSync(xdotool, ['keyup', 'Escape'], { stdio: 'ignore' });
  } catch {
    // Nothing was held.
  }
  await eventually(() => !shown(title) || undefined, {
    ...PATIENCE,
    what: `the message box "${title}" to close`,
  });
};

/** The files in the download folder. */
const downloaded = () => readdirSync(downloads).filter((name) => !name.startsWith('.'));

/**
 * Reloads the page and waits for the new one: the old page can answer for a
 * moment after the reload is asked for.
 */
const reload = async () => {
  await js('window.__diracReloading = true; location.reload();');
  await eventually(() => js('return window.__diracReloading ? null : true'), {
    ...PATIENCE,
    what: 'the page to reload',
  });
};

/**
 * Sets how downloads are saved ('ask' or 'default') and reloads the page,
 * which reads the setting when it starts.
 */
const setSaveMode = async (mode) => {
  await js(
    `const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
     settings.downloadSaveMode = arguments[0];
     localStorage.setItem('settings', JSON.stringify(settings));`,
    mode
  );
  await reload();
};

/**
 * What the app logged, when the runner gives its log (`DIRAC_APP_LOG`, with
 * `RUST_LOG=dirac_host_tauri=debug` for the app).
 */
const appLog = () =>
  process.env.DIRAC_APP_LOG ? readFileSync(process.env.DIRAC_APP_LOG, 'utf8') : undefined;

const run = async () => {
  // The UI comes from Tauri's own protocol, not from a server on a port, and
  // no service worker is involved. A dev build loads it from the dev server
  // it names in `DIRAC_APP_DEV_URL`.
  const origin = await eventually(() => js('return document.body ? location.origin : null'));
  const href = await js('return location.href');
  const devUrl = process.env.DIRAC_APP_DEV_URL;
  assert.ok(
    devUrl
      ? href.startsWith(devUrl)
      : href.startsWith('tauri://localhost') || href.startsWith('http://tauri.localhost'),
    `loaded from ${href}`
  );
  assert.ok(await js('return window.isSecureContext'), `${origin} is not a secure context`);
  const workers = await session.executeAsync(`
    const done = arguments[arguments.length - 1];
    if (!navigator.serviceWorker) return done(0);
    navigator.serviceWorker.getRegistrations().then((r) => done(r.length), () => done(0));
  `);
  assert.equal(workers, 0, 'a service worker is registered');

  // The page's policy leaves inline styles alone. A srcdoc frame takes it
  // over, as the players of link preview videos do, and libraries add
  // <style> elements of their own (vaul's drawers): with a style-src nonce,
  // which Tauri once added for index.html's own <style>, both were refused
  // (a refused element has no sheet) and the players showed a corner of
  // their video.
  const styles = await session.executeAsync(`
    const done = arguments[arguments.length - 1];
    const refused = Array.from(document.querySelectorAll('style'))
      .filter((style) => !style.sheet)
      .map((style) => (style.textContent || '').slice(0, 80));
    const frame = document.createElement('iframe');
    frame.srcdoc = '<!doctype html><style>body { margin: 0; background-color: #000; }</style>';
    frame.onload = () => {
      const body = getComputedStyle(frame.contentDocument.body);
      done({ refused, frame: [body.backgroundColor, body.margin] });
      frame.remove();
    };
    document.body.append(frame);
  `);
  assert.deepEqual(styles, { refused: [], frame: ['rgb(0, 0, 0)', '0px'] });

  // Login through the native backend.
  // The app opens on the default homeserver's page first; the form must be
  // the one of the homeserver under test before anything is typed.
  await eventually(() => exists('input[name="usernameInput"]'), { what: 'the first login page' });
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(appHomeserver)}/`);
  await eventually(
    () =>
      js(
        `const user = document.querySelector('input[name="usernameInput"]');
         const server = Array.from(document.querySelectorAll('input'))
           .some((input) => input.value === arguments[0]);
         return !!user && server && !document.body.innerText.includes('Looking for homeserver') && !document.querySelector('[aria-label="Looking for homeserver"]');`,
        appHomeserver
      ),
    { what: "the homeserver's login form" }
  );
  await typeInto('input[name="usernameInput"]', accounts[0].user);
  await typeInto('input[name="passwordInput"]', accounts[0].password);
  await shot('1-login');
  await click('button[type="submit"]');

  // The room list fills from the backend's streams.
  await waitFor(`[data-room-id="${talk}"]`);
  await waitFor(`[data-room-id="${vault}"]`);
  // The app updates through its own updater: the web client's update tile
  // never shows on its rail.
  assert.equal(await exists('[data-testid="update-tab"]'), false, 'the web update tile shows');
  await shot('2-room-list');

  // Search, open a result far down, and go back: the same search at the same
  // place, its rows drawn in every frame; after a reload in the room, Back
  // opens the search again with that result on screen.
  {
    const logbook = await me.createRoom({ name: 'Logbook', preset: 'public_chat' });
    for (let i = 1; i <= 70; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await me.send(logbook, `Dropped anchor at mooring ${i}`);
    }
    await js("location.hash = '#/home/search/?term=anchor'");
    await eventually(
      async () => {
        const found = await js(
          `return Array.from(document.querySelectorAll('[data-testid="search-result"]'))
             .some((row) => row.innerText.includes('Dropped anchor')) || null`
        );
        if (found) return true;
        await js(
          `document.querySelector('input[name="searchInput"]')?.form?.requestSubmit?.();`
        ).catch(() => undefined);
        await new Promise((resolve) => {
          setTimeout(resolve, 2_000);
        });
        return null;
      },
      { timeout: 120_000, what: 'search results from the homeserver' }
    );
    const scroller = `
      const first = document.querySelector('[data-testid="search-result-group"]');
      let scroller = first?.parentElement ?? null;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY))) {
        scroller = scroller.parentElement;
      }`;
    for (let i = 0; i < 8; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await js(`${scroller} if (scroller) scroller.scrollTop = scroller.scrollHeight;`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 1_200);
      });
    }
    const target = await js(`
      const ids = Array.from(document.querySelectorAll('[data-testid="search-result"]'))
        .map((row) => row.getAttribute('data-event-id'));
      return ids[Math.floor(ids.length / 2)];`);
    const place = () =>
      js(
        `${scroller}
         const row = document.querySelector('[data-testid="search-result"][data-event-id="' + arguments[0] + '"]');
         const box = row?.getBoundingClientRect();
         return { top: Math.round(scroller?.scrollTop ?? -1), row: box ? Math.round(box.top) : null,
           inView: !!box && box.bottom > 0 && box.top < window.innerHeight };`,
        target
      );
    await js(
      `document.querySelector('[data-testid="search-result"][data-event-id="' + arguments[0] + '"]')
         .scrollIntoView({ block: 'center' });`,
      target
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 1_000);
    });
    const before = await place();
    assert.ok(before.top > 500, `the result is not far down: ${JSON.stringify(before)}`);
    await js(
      `Array.from(document.querySelector('[data-testid="search-result"][data-event-id="' + arguments[0] + '"]')
         .querySelectorAll('button, [role="button"]')).find((el) => el.innerText?.trim() === 'Open').click();`,
      target
    );
    await waitFor('[data-testid="room-title"]');
    await js(`
      const frames = [];
      window.searchFrames = frames;
      const sample = () => {
        if (document.querySelector('input[name="searchInput"]')) {
          frames.push(document.querySelectorAll('[data-testid="search-result"]').length);
        }
        if (frames.length < 60) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      history.back();`);
    await waitFor('input[name="searchInput"]');
    await new Promise((resolve) => {
      setTimeout(resolve, 2_000);
    });
    const frames = await js('return window.searchFrames');
    const after = await place();
    assert.deepEqual(
      frames.filter((rows) => rows === 0),
      [],
      `frames without results after Back: ${JSON.stringify(frames)}`
    );
    assert.ok(
      after.inView,
      `the opened result is not on screen after Back: ${JSON.stringify(after)}`
    );
    assert.ok(
      after.row !== null && Math.abs(after.row - before.row) < 4,
      `the opened result came back at ${after.row} px, left at ${before.row}`
    );
    // A reload while the room is open: Back opens the search again there.
    await js(
      `Array.from(document.querySelector('[data-testid="search-result"][data-event-id="' + arguments[0] + '"]')
         .querySelectorAll('button, [role="button"]')).find((el) => el.innerText?.trim() === 'Open').click();`,
      target
    );
    await waitFor('[data-testid="room-title"]');
    await reload();
    await waitFor('[data-testid="room-title"]');
    await js('history.back()');
    await waitFor('input[name="searchInput"]');
    await eventually(async () => (await place()).inView || null, {
      timeout: 60_000,
      what: 'the opened result on screen after a reload and Back',
    });
    console.log(`search: Back returned to the same place (${after.top} px), also after a reload`);
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
  }

  // The page cannot read or write any file through the fs plugin, which the
  // app no longer has: the backend keeps account data and keys in the app's
  // own directories and saves files itself. Every call is refused by the
  // command ACL, as is every dialog.
  const probed = await session.executeAsync(
    `const [elsewhere, done] = arguments;
     const { invoke } = window.__TAURI_INTERNALS__;
     const outcome = (p) => p.then(() => 'allowed', (e) => 'refused: ' + String(e));
     (async () => {
       const dirs = {};
       for (const [name, directory] of [['data', 14], ['config', 13]]) {
         dirs[name] = await invoke('plugin:path|resolve_directory', { directory });
       }
       const registry = dirs.data + '/backend/values/registry.json';
       const write = (path) =>
         invoke('plugin:fs|write_file', new Uint8Array([1, 2, 3]), {
           headers: { path: encodeURIComponent(path), options: JSON.stringify({}) },
         });
       return {
         data: dirs.data,
         config: dirs.config,
         readKeys: await outcome(invoke('plugin:fs|read_file', { path: registry })),
         exists: await outcome(invoke('plugin:fs|exists', { path: registry })),
         openDialog: await outcome(invoke('plugin:dialog|open', { options: {} })),
         writeData: await outcome(write(dirs.data + '/backend/values/probe')),
         writeConfig: await outcome(write(dirs.config + '/probe')),
         writeElsewhere: await outcome(write(elsewhere + '/probe')),
         writeFileUrl: await outcome(write('file://' + dirs.data + '/backend/values/probe')),
         saveDialog: await outcome(invoke('plugin:dialog|save', { options: {} })),
       };
     })().then(done, (e) => done({ error: String(e) }));`,
    downloads
  );
  const { data: appData, config: appConfig, ...probes } = probed;
  console.log(`fs probes: ${JSON.stringify(probes)}`);
  assert.ok(appData, `the probe failed: ${JSON.stringify(probed)}`);
  // The suite runs a debug build, which says why: the fs plugin is not
  // registered at all, so no grant to any window or origin could reach it
  // (scripts/app-permissions.test.mjs checks that nothing grants it).
  ['readKeys', 'exists', 'writeData', 'writeConfig', 'writeElsewhere', 'writeFileUrl'].forEach(
    (what) => {
      assert.match(
        probes[what],
        /^refused: .* not allowed\. Plugin not found/,
        `${what}: ${probes[what]}`
      );
    }
  );
  ['openDialog', 'saveDialog'].forEach((what) => {
    assert.match(probes[what], /^refused: .* not allowed\b/, `${what}: ${probes[what]}`);
  });
  assert.ok(!existsSync(join(appData, 'backend/values/probe')), 'a probe file was written');
  assert.ok(!existsSync(join(downloads, 'probe')), 'a probe file was written');
  assert.ok(!existsSync(join(appConfig, 'probe')), 'a probe file was written');

  // The media pre-fetch, off until it is switched on in Media & Uploads: a
  // picture posted then is on this computer before its room is opened, and
  // the room shows it. Clear deletes it again.
  {
    const kept = () => {
      const folder = join(appData, 'backend/media-prefetch/files');
      return existsSync(folder) ? readdirSync(folder).length : 0;
    };
    const settings = prefetchSettings({ js, clickText });
    const gallery = await me.createRoom({ name: 'Gallery', preset: 'public_chat' });
    await friend.join(gallery);
    await waitFor(`[data-room-id="${gallery}"]`);
    const post = async (body, color) => {
      const picture = png(640, color);
      const url = await friend.upload(picture);
      return friend.sendEvent(gallery, 'm.room.message', {
        msgtype: 'm.image',
        body,
        url,
        info: { mimetype: 'image/png', w: 640, h: 640, size: picture.length },
      });
    };
    await post('before.png', [200, 40, 40]);
    await settings.open();
    assert.equal(kept(), 0, 'something was pre-fetched before it was switched on');
    await settings.set(true);
    const posted = await post('ahead.png', [40, 160, 80]);
    // The picture, and a thumbnail of it from the homeserver.
    await eventually(() => kept() >= 2 || undefined, {
      ...PATIENCE,
      what: 'the picture pre-fetched',
    });
    await eventually(
      () =>
        js(
          `const name = Array.from(document.querySelectorAll('*')).find(
             (el) => el.childElementCount === 0 && el.textContent === 'Pictures and stickers');
           return name && name.parentElement.innerText.includes('1 item') ? true : null;`
        ),
      { ...PATIENCE, what: 'the settings to count the picture' }
    );
    await shot('2-prefetch-settings');
    await settings.close();
    await click(`[data-room-id="${gallery}"]`);
    await eventually(
      () =>
        js(
          `const img = document.querySelector('[data-message-id="' + arguments[0] + '"] img');
           return img && img.complete && img.naturalWidth > 0 ? true : null;`,
          posted
        ),
      { ...PATIENCE, what: 'the pre-fetched picture in its room' }
    );
    await settings.open();
    await clickText('button', 'Clear');
    await eventually(() => kept() === 0 || undefined, {
      ...PATIENCE,
      what: 'the pre-fetched files deleted by Clear',
    });
    await settings.set(false);
    await settings.close();
    console.log('ok: the desktop app pre-fetches a picture before its room is opened');
  }

  // The window stays on the app. A page that sets its address to another
  // site is kept where it is, and the address is offered to the browser with
  // the usual confirmation; so is a link clicked with a modifier key or the
  // middle button, which would otherwise open a window of its own.
  const offered = async (what) => {
    await eventually(() => js("return document.body.innerText.includes('Open Link in Browser?')"), {
      what: `the offer to open ${what} in the browser`,
    });
    assert.ok(
      await js("return document.body.innerText.includes('example.org')"),
      `${what}: the offer names another address`
    );
    await clickText('button', 'Cancel');
    await eventually(
      () => js("return !document.body.innerText.includes('Open Link in Browser?')"),
      { what: 'the offer to close' }
    );
  };
  const onTheApp = await js('return location.href');
  await js("location.href = 'https://example.org/dirac-navigation'");
  await offered('a page that left the app');
  assert.equal(await js('return location.href'), onTheApp);
  await js(`const link = document.createElement('a');
    link.id = 'dirac-probe-link';
    link.href = 'https://example.org/dirac-link';
    link.target = '_blank';
    link.textContent = 'a link';
    document.body.append(link);`);
  // eslint-disable-next-line no-restricted-syntax
  for (const [what, event] of [
    [
      'a link clicked with Ctrl',
      "new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })",
    ],
    [
      'a link clicked with Shift',
      "new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })",
    ],
    [
      'a link clicked with the middle button',
      "new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })",
    ],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await js(`document.getElementById('dirac-probe-link').dispatchEvent(${event})`);
    // eslint-disable-next-line no-await-in-loop
    await offered(what);
  }
  // A link of the app's own clicked with Ctrl gets the plain click instead,
  // which the app handles as it handles any click on it.
  const plain = await js(`const link = document.getElementById('dirac-probe-link');
    link.removeAttribute('target');
    link.href = '#/dirac-probe/';
    const seen = [];
    link.addEventListener('click', (event) => {
      seen.push(event.ctrlKey ? 'ctrl' : 'plain');
      event.preventDefault();
    });
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    link.remove();
    return seen.join(' ');`);
  assert.equal(plain, 'plain', 'what the app link got');
  assert.ok(
    !(await js("return document.body.innerText.includes('Open Link in Browser?')")),
    'an app link was offered to the browser'
  );
  assert.equal(await js('return location.href'), onTheApp);
  // The site whose videos the app shows in frames is no page of the app:
  // a window that starts to load it as its own page goes back to the app.
  await js("location.href = 'https://www.youtube-nocookie.com/embed/dirac-probe'");
  await eventually(
    async () => {
      try {
        const now = new URL(await js('return location.href'));
        return (
          now.origin === new URL(onTheApp).origin &&
          (await js(`return !!document.querySelector('[data-room-id="${talk}"]')`))
        );
      } catch {
        return false;
      }
    },
    { what: 'the window back on the app' }
  );

  // Opening a room shows its history.
  await clickText(`[data-room-id="${talk}"] *`, 'Talk');
  await waitFor('[data-testid="room-title"]');
  await eventually(() => timelineHas('did the build finish?'), { what: 'the history' });

  // A message from someone else arrives while the room is open.
  await friend.send(talk, 'still waiting on it');
  await eventually(() => timelineHas('still waiting on it'), { what: 'a new message' });

  // A message written here reaches the other side.
  await click('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', `it finished a minute ago${ENTER}`);
  await eventually(() => timelineHas('it finished a minute ago'), { what: 'the local echo' });
  await eventually(
    async () =>
      (
        await friend.latest(talk)
      ).some(
        (event) => event.content?.body === 'it finished a minute ago' && event.sender === me.userId
      ),
    { what: 'the sent message on the homeserver' }
  );

  // A picture loads through the backend's media scheme.
  const sunsetPng = png(64, [200, 80, 40]);
  const picture = await friend.upload(sunsetPng);
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sunset.png',
    url: picture,
    info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
  });
  const loaded = (alt) =>
    js(
      `const img = document.querySelector('[data-testid="timeline"] img[alt="' + arguments[0] + '"]');
       return img && img.complete && img.naturalWidth > 0 ? img.src : null`,
      alt
    );
  const sunset = await eventually(() => loaded('sunset.png'), { what: 'the picture' });
  const mediaBase = await js("return window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media')");
  // The picture shows from the scheme, or from a blob of what the page
  // fetched from it; the backend's log tells which file it served.
  const pictureId = picture.split('/').pop();
  if (!sunset.startsWith(mediaBase)) {
    assert.ok(sunset.startsWith('blob:'), sunset);
    const log = appLog();
    assert.ok(log !== undefined, 'DIRAC_APP_LOG is needed to tell where the picture came from');
    assert.ok(
      new RegExp(`served media[^\\n]*/(download|thumbnail)/[^/\\s]+/${pictureId}`).test(log),
      'the picture did not come through the media scheme'
    );
  }

  // The room's picture, which the avatar loader fetches, shows in its header.
  const talkColor = /** @type {[number, number, number]} */ ([40, 120, 200]);
  const roomPicture = await me.upload(png(96, talkColor));
  await me.setState(talk, 'm.room.avatar', '', { url: roomPicture });
  await eventually(
    () =>
      js(`
        let node = document.querySelector('[data-testid="room-title"]');
        for (let i = 0; node && i < 6; i += 1, node = node.parentElement) {
          const img = node.querySelector('img[data-image-loaded="true"]');
          if (img) return img.naturalWidth > 0;
        }
        return false;
      `),
    { what: "the room's picture in its header" }
  );

  // The media scheme answers ranges, as a video needs to seek.
  const ranged = await session.executeAsync(
    `const [base, account, mxc, done] = arguments;
     const [, server, id] = mxc.match(/^mxc:\\/\\/([^/]+)\\/(.+)$/);
     fetch(base + encodeURIComponent(account) + '/download/' + server + '/' + id, {
       headers: { Range: 'bytes=0-7' },
     }).then(
       async (r) => done({ status: r.status, length: (await r.arrayBuffer()).byteLength }),
       (e) => done({ error: String(e) })
     );`,
    mediaBase,
    me.userId,
    picture
  );
  assert.deepEqual(ranged, { status: 206, length: 8 });

  // A video plays from what the backend serves. WebKitGTK's player cannot
  // load from a custom scheme, so on Linux it plays a blob of it.
  if (clip) {
    const video = await friend.upload(readFileSync(clip), 'video/webm');
    await friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.video',
      body: 'pattern.webm',
      url: video,
      info: { mimetype: 'video/webm', size: readFileSync(clip).length, w: 64, h: 64 },
    });
    const src = await playingVideo('pattern.webm');
    assert.ok(src.startsWith(mediaBase) || src.startsWith('blob:'), `played from ${src}`);
  } else {
    console.log('note: ffmpeg is missing; the video steps were skipped');
  }
  await shot('3-room');

  // A huge file attaches at once: the page reads it from disk only when it
  // sends it, and then a part at a time. Removed again before sending.
  const huge = join(files, 'disk-image.bin');
  const handle = openSync(huge, 'w');
  ftruncateSync(handle, 1536 * 1024 * 1024);
  closeSync(handle);
  let started = Date.now();
  await attach(huge);
  const took = await attached('disk-image.bin', started);
  console.log(`a 1.5 GB file attached in ${took} ms`);
  assert.ok(took < 15_000, `a 1.5 GB file took ${took} ms to attach`);
  await click('button[aria-label="Cancel Upload"]');
  await eventually(() => js("return !document.body.innerText.includes('disk-image.bin')"), {
    what: 'the huge file to leave the board',
  });

  // A picked file arrives whole, sent to the backend in parts: this one
  // is larger than one part.
  const notes = join(files, 'field-notes.txt');
  const line = `notes taken on ${new Date().toISOString()}\n`;
  const content = line.repeat(Math.ceil((18 * 1024 * 1024) / line.length));
  writeFileSync(notes, content);
  started = Date.now();
  await attach(notes);
  await attached('field-notes.txt', started);
  await click('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', ENTER);
  const sent = await eventually(
    async () =>
      (
        await friend.latest(talk)
      ).find(
        (event) => event.content?.msgtype === 'm.file' && event.content.body === 'field-notes.txt'
      ),
    { what: 'the file on the homeserver' }
  );
  const [, server, id] = sent.content.url.match(/^mxc:\/\/([^/]+)\/(.+)$/);
  const stored = await friend.download(server, id);
  assert.equal(stored.length, content.length);
  assert.ok(stored === content, 'the file arrived changed');
  const log = appLog();
  if (log !== undefined) {
    assert.ok(
      log.includes(`staged a file`) && log.includes(`size=${Buffer.byteLength(content)}`),
      'the backend did not take the whole file'
    );
  }
  await shot('4-file-sent');

  // Saving, in the default "ask" mode: the backend downloads the file to
  // disk itself and writes it where the user picks in the Save dialog it
  // opens; the bytes never pass through the page.
  const saveDir = mkdtempSync(join(tmpdir(), 'dirac-save-'));
  const pickedNotes = join(saveDir, 'picked-notes.txt');
  await clickDownload('field-notes.txt');
  await answerSaveDialog(pickedNotes);
  await downloadSays('Downloaded field-notes.txt');
  assert.equal(sha256(readFileSync(pickedNotes)), sha256(content), 'the saved file');
  // Closing the dialog saves nothing, and leaves nothing in the cache.
  await clickDownload('field-notes.txt');
  await answerSaveDialog(undefined);
  await downloadSays('Canceled field-notes.txt');
  assert.deepEqual(readdirSync(saveDir), ['picked-notes.txt']);
  const cacheDir = join(process.env.XDG_CACHE_HOME ?? '', 'chat.dirac.dev', 'downloads');
  if (process.env.XDG_CACHE_HOME && existsSync(cacheDir)) {
    assert.deepEqual(readdirSync(cacheDir), [], 'a download was left in the cache');
  }

  // A picture a message links to on the user's own network (a home server,
  // an office intranet), over plain http and without CORS, so the page cannot
  // read it: the user's Save has the backend fetch it, the Save dialog first,
  // as v1.9.3 saved it. The address is this machine's own on its private
  // network (loopback where it has none). Only the card's metadata is a
  // fixture.
  const homePicture = png(48, [40, 160, 90]);
  const homeSite = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': homePicture.length });
    response.end(homePicture);
  });
  await new Promise((resolve) => {
    homeSite.listen(0, '0.0.0.0', () => resolve(undefined));
  });
  const privateAddress =
    Object.values(networkInterfaces())
      .flat()
      .find(
        (entry) =>
          entry &&
          entry.family === 'IPv4' &&
          !entry.internal &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)
      )?.address ?? '127.0.0.1';
  const homeUrl = `http://${privateAddress}:${
    /** @type {import('node:net').AddressInfo} */ (homeSite.address()).port
  }/garden.png`;
  const homeCover = `data:image/png;base64,${png(16, [40, 160, 90]).toString('base64')}`;
  const homeStatus = '991230077';
  await js(
    `const [id, cover, original] = arguments;
     const pageFetch = window.fetch;
     window.fetch = function fixture(input, ...rest) {
       const url = new URL(input instanceof Request ? input.url : input, location.href);
       if (url.hostname === 'api.fxtwitter.com' && url.pathname.includes('/status/' + id)) {
         return Promise.resolve(Response.json({ tweet: {
           text: 'garden-picture',
           media: { photos: [{ url: original }], mosaic: { formats: { jpeg: cover } } },
         } }));
       }
       return pageFetch.call(this, input, ...rest);
     };`,
    homeStatus,
    homeCover,
    homeUrl
  );
  await friend.send(talk, `https://x.com/diracfixture/status/${homeStatus}`);
  const homeViewer = await eventually(
    () =>
      js(
        `const icon = document.querySelector('button[aria-label="Download image"]');
         if (icon) return icon;
         // On a wide window, a chip beside the gallery toggle.
         const toggle = Array.from(document.querySelectorAll('button')).find((b) =>
           /^(Hide|Show) Gallery$/.test(b.innerText.trim())
         );
         for (let box = toggle?.parentElement; box; box = box.parentElement) {
           const chip = Array.from(box.querySelectorAll('button')).find(
             (b) => b.innerText.trim() === 'Download'
           );
           if (chip) return chip;
         }
         if (toggle) return null;
         const cover = Array.from(document.querySelectorAll('[data-testid="timeline"] button > img'))
           .filter((img) => img.getAttribute('src') === arguments[0]).pop();
         if (cover) {
           cover.scrollIntoView({ block: 'center' });
           cover.closest('button').click();
         }
         const reveal = Array.from(document.querySelectorAll('[data-testid="timeline"] button'))
           .filter((b) => b.innerText.trim() === 'View image').pop();
         reveal?.click();
         return null;`,
        homeCover
      ),
    { ...PATIENCE, what: "the linked picture's Download control" }
  );
  await session.click(elementId(homeViewer));
  const pickedGarden = join(saveDir, 'garden.png');
  await answerSaveDialog(pickedGarden);
  await eventually(() => existsSync(pickedGarden) && statSync(pickedGarden).size > 0, {
    ...PATIENCE,
    what: 'the picture from the home server',
  });
  assert.equal(sha256(readFileSync(pickedGarden)), sha256(homePicture), 'the linked picture');
  console.log(
    `linked picture saved from ${privateAddress === '127.0.0.1' ? 'loopback' : 'a private address'}`
  );
  homeSite.close();
  await js(`document.querySelector('button[aria-label="Close image viewer"]')?.click();`);

  // The backend saves only what the page names, never where it says: a
  // name is one file name in the download folder, the download command
  // takes only the app's media addresses, and only a finished download is
  // saved.
  const [, pictureServer] = picture.match(/^mxc:\/\/([^/]+)\/(.+)$/);
  const pictureSrc = `${mediaBase}${encodeURIComponent(
    me.userId
  )}/download/${pictureServer}/${pictureId}`;
  const commands = await session.executeAsync(
    `const [pictureSrc, done] = arguments;
     const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
     const outcome = (p) => p.then((v) => 'allowed: ' + JSON.stringify(v), (e) => 'refused: ' + String(e));
     (async () => {
       const staged = await invoke('plugin:dirac-host-tauri|stage', new TextEncoder().encode('a recovery key'), { headers: {} });
       return {
         saved: await outcome(invoke('plugin:dirac-host-tauri|save', {
           staged: staged.id, name: '../../../escaped/recovery-key.txt', destination: 'downloads',
         })),
         begin: await outcome(invoke('plugin:dirac-host-tauri|begin_download', {
           src: 'file:///etc/hostname',
         })),
         thumbnail: await outcome(invoke('plugin:dirac-host-tauri|begin_download', {
           src: pictureSrc.replace('/download/', '/thumbnail/') + '?width=8&height=8',
         })),
         handle: await invoke('plugin:dirac-host-tauri|begin_download', { src: pictureSrc }),
         guessed: await outcome(invoke('plugin:dirac-host-tauri|download', {
           id: 'probe-1', progress: '__CHANNEL__:' + transformCallback(() => {}),
         })),
         unknown: await outcome(invoke('plugin:dirac-host-tauri|save', {
           id: 'probe-2', name: 'x.txt', destination: 'downloads',
         })),
       };
     })().then(done, (e) => done({ error: String(e) }));`,
    pictureSrc
  );
  console.log(`save commands: ${JSON.stringify(commands)}`);
  assert.equal(commands.saved, 'allowed: "saved"');
  assert.deepEqual(downloaded(), ['recovery-key.txt']);
  assert.equal(readFileSync(join(downloads, 'recovery-key.txt'), 'utf8'), 'a recovery key');
  assert.match(commands.begin, /^refused: only the app's own media addresses/);
  assert.match(commands.thumbnail, /^refused: only whole files/);
  assert.match(commands.handle, /^[A-Za-z0-9]{32}$/);
  assert.match(commands.guessed, /^refused: no download probe-1/);
  assert.match(commands.unknown, /^refused: no download probe-2/);

  // In the "default" mode the file goes into the download folder without a
  // dialog, under a name no other file there has.
  await setSaveMode('default');
  await waitFor(`[data-room-id="${talk}"]`);
  // A handle is good for the page that made it alone: after the reload it
  // downloads nothing.
  const stale = await session.executeAsync(
    `const [handle, done] = arguments;
     const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
     invoke('plugin:dirac-host-tauri|download', {
       id: handle, progress: '__CHANNEL__:' + transformCallback(() => {}),
     }).then((v) => done('allowed: ' + JSON.stringify(v)), (e) => done('refused: ' + String(e)));`,
    commands.handle
  );
  assert.match(stale, /^refused: no download/);
  await clickText(`[data-room-id="${talk}"] *`, 'Talk');
  await eventually(() => timelineHas('field-notes.txt'), { what: 'the sent file' });
  await clickDownload('field-notes.txt');
  await downloadSays('Downloaded field-notes.txt');
  await clickDownload('field-notes.txt');
  await eventually(() => downloaded().includes('field-notes (2).txt') || undefined, {
    what: 'the second copy',
  });
  ['field-notes.txt', 'field-notes (2).txt'].forEach((name) => {
    assert.equal(sha256(readFileSync(join(downloads, name))), sha256(content), name);
  });

  // The picture viewer saves the whole picture it shows. Its Download control
  // is an icon on narrow windows and a chip beside the gallery toggle on wide
  // ones; the toggle exists only in the viewer. The click is repeated until
  // the viewer is open, since the picture may still be loading.
  const saveFromViewer = async (alt) => {
    const viewerDownload = await eventually(
      () =>
        js(
          `const icon = document.querySelector('button[aria-label="Download image"]');
           if (icon) return icon;
           const toggle = Array.from(document.querySelectorAll('button')).find((b) =>
             /^(Hide|Show) Gallery$/.test(b.innerText.trim())
           );
           for (let box = toggle?.parentElement; box; box = box.parentElement) {
             const chip = Array.from(box.querySelectorAll('button')).find(
               (b) => b.innerText.trim() === 'Download'
             );
             if (chip) return chip;
           }
           const img = Array.from(document.querySelectorAll('[data-testid="timeline"] img[alt="' + arguments[0] + '"]')).pop();
           if (img) {
             img.scrollIntoView({ block: 'center' });
             img.click();
           }
           return null;`,
          alt
        ),
      { ...PATIENCE, what: "the viewer's Download control" }
    );
    await session.click(elementId(viewerDownload));
  };
  await saveFromViewer('sunset.png');
  const sunsetSaved = await eventually(
    () => downloaded().find((name) => name.startsWith('sunset')),
    { ...PATIENCE, what: 'the picture saved from the viewer' }
  );
  assert.equal(
    sha256(readFileSync(join(downloads, sunsetSaved))),
    sha256(sunsetPng),
    'the picture saved from the viewer'
  );

  // A HEIC picture shows as a JPEG the page makes from it, as the web view
  // cannot draw HEIC; the viewer saves the picture that was sent, not that
  // JPEG. The fixture is a 64 by 64 blue square.
  await reload();
  await waitFor(`[data-room-id="${talk}"]`);
  await clickText(`[data-room-id="${talk}"] *`, 'Talk');
  const skyHeic = Buffer.from(SKY_HEIC, 'base64');
  const sky = await friend.upload(skyHeic, 'image/heic');
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sky.heic',
    url: sky,
    info: { w: 64, h: 64, mimetype: 'image/heic', size: skyHeic.length },
  });
  await eventually(() => loaded('sky.heic'), { ...PATIENCE, what: 'the HEIC picture' });
  await saveFromViewer('sky.heic');
  const skySaved = await eventually(() => downloaded().find((name) => name.startsWith('sky')), {
    ...PATIENCE,
    what: 'the HEIC picture saved from the viewer',
  });
  assert.equal(
    sha256(readFileSync(join(downloads, skySaved))),
    sha256(skyHeic),
    `the HEIC picture saved from the viewer (${skySaved})`
  );

  // The PDF viewer's Download says when the file could not be written, and
  // a second try saves it.
  await reload();
  await waitFor(`[data-room-id="${talk}"]`);
  await clickText(`[data-room-id="${talk}"] *`, 'Talk');
  const pdf = Buffer.from(onePagePdf());
  const pdfUrl = await friend.upload(pdf, 'application/pdf');
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.file',
    body: 'minutes.pdf',
    url: pdfUrl,
    info: { mimetype: 'application/pdf', size: pdf.length },
  });
  await eventually(() => timelineHas('minutes.pdf'), { ...PATIENCE, what: 'the PDF' });
  const pdfDownload = await eventually(
    () =>
      js(
        `const zoom = document.querySelector('button[aria-label="Zoom In"]');
         if (zoom) {
           return Array.from(zoom.parentElement.querySelectorAll('button')).find(
             (b) => b.innerText.trim() === 'Download'
           ) ?? null;
         }
         const row = Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
           .filter((r) => r.innerText.includes('minutes.pdf')).pop();
         const open = row && Array.from(row.querySelectorAll('button'))
           .find((b) => b.innerText.trim() === 'Open PDF' && !b.disabled);
         if (open) open.click();
         return null;`
      ),
    { ...PATIENCE, what: "the PDF viewer's Download" }
  );
  const beforePdf = downloaded();
  chmodSync(downloads, 0o555);
  try {
    await session.click(elementId(pdfDownload));
    const pdfNotSaved = await eventually(
      () =>
        js(
          `const shown = document.querySelector('[data-testid="pdf-not-saved"]');
           return shown ? shown.innerText : null`
        ),
      { ...PATIENCE, what: 'the PDF not saved said' }
    );
    assert.match(pdfNotSaved, /^The file was not saved\b.*Try Download again\.$/s);
  } finally {
    chmodSync(downloads, 0o755);
  }
  assert.deepEqual(downloaded(), beforePdf, 'a failed save left a file');
  await session.click(elementId(pdfDownload));
  const pdfSaved = await eventually(() => downloaded().find((name) => name.startsWith('minutes')), {
    ...PATIENCE,
    what: 'the PDF saved on the second try',
  });
  assert.equal(sha256(readFileSync(join(downloads, pdfSaved))), sha256(pdf), 'the PDF saved');
  assert.equal(
    await js(`return document.querySelector('[data-testid="pdf-not-saved"]') === null`),
    true,
    'the failure is still shown after the save'
  );
  await reload();
  await waitFor(`[data-room-id="${talk}"]`);
  await clickText(`[data-room-id="${talk}"] *`, 'Talk');
  await eventually(() => timelineHas('field-notes.txt'), { what: 'the room again' });

  // An empty file is sent too; Synapse refuses an upload without a length.
  const blank = join(files, 'empty-note.txt');
  writeFileSync(blank, '');
  await attach(blank);
  await attached('empty-note.txt');
  await click('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', ENTER);
  const sentBlank = await eventually(
    async () =>
      (
        await friend.latest(talk)
      ).find(
        (event) => event.content?.msgtype === 'm.file' && event.content.body === 'empty-note.txt'
      ),
    { what: 'the empty file on the homeserver' }
  );
  const [, blankServer, blankId] = sentBlank.content.url.match(/^mxc:\/\/([^/]+)\/(.+)$/);
  assert.equal((await friend.download(blankServer, blankId)).length, 0);

  // In an encrypted room the picture is encrypted before it leaves the
  // page; it shows decrypted all the same.
  await clickText(`[data-room-id="${vault}"] *`, 'Vault');
  await waitFor('[data-testid="room-title"]');
  // The first encrypted room open on the device asks about link previews.
  await clickText('button', 'Keep off');
  const blueprint = join(files, 'blueprint.png');
  writeFileSync(blueprint, png(48, [90, 60, 200]));
  await attach(blueprint);
  await attached('blueprint.png');
  await click('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', ENTER);
  await eventually(() => loaded('blueprint.png'), { what: 'the encrypted picture' });
  const events = await eventually(async () => {
    const latest = (await me.latest(vault, 20)).filter(
      (event) => event.sender === me.userId && event.state_key === undefined
    );
    return latest.length >= 1 ? latest : undefined;
  });
  assert.ok(events.every((event) => event.type === 'm.room.encrypted'));
  if (appLog() !== undefined) {
    await eventually(
      () => /served media[^\n]*\/encrypted\/[^\n]*image\/png/.test(appLog()) || undefined,
      { what: 'the backend to decrypt the picture' }
    );
  }

  // An encrypted file is saved decrypted by the backend.
  const sealed = join(files, 'sealed-notes.txt');
  const sealedContent = `sealed ${new Date().toISOString()}\n`.repeat(200_000);
  writeFileSync(sealed, sealedContent);
  await attach(sealed);
  await attached('sealed-notes.txt');
  await click('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', ENTER);
  await clickDownload('sealed-notes.txt');
  await eventually(() => downloaded().includes('sealed-notes.txt') || undefined, {
    what: 'the encrypted file saved',
  });
  await downloadSays('Downloaded sealed-notes.txt');
  assert.equal(
    sha256(readFileSync(join(downloads, 'sealed-notes.txt'))),
    sha256(sealedContent),
    'the encrypted file, decrypted'
  );

  // An encrypted video plays from what the backend decrypted.
  if (clip) {
    await attach(clip);
    await attached('clip.webm');
    await click('[data-editable-name="RoomInput"]');
    await typeInto('[data-editable-name="RoomInput"]', ENTER);
    const src = await playingVideo('clip.webm');
    const served = await session.executeAsync(
      `const [src, done] = arguments;
       fetch(src).then(async (r) => done(new Uint8Array(await r.arrayBuffer()).length), () => done(-1));`,
      src
    );
    assert.equal(served, readFileSync(clip).length, 'the decrypted video');
    const videoLog = appLog();
    if (videoLog !== undefined) {
      assert.ok(
        /served media[^\n]*\/encrypted\//.test(videoLog),
        'the backend did not decrypt the video'
      );
    }
  }
  await shot('5-encrypted');
  // The clip is short, so it plays on its own and loops, and keeps playing
  // through the rest of the suite. WebKitGTK 2.52 can deadlock the page when
  // a loop's seek (HTMLMediaElement's restart at the end, on the main
  // thread) meets the video sink waiting for the main thread to draw a frame
  // (MediaPlayerPrivateGStreamer::triggerRepaint): the window then stops
  // answering for good. The app loops there by loading the video again when
  // it ends, without that seek: it plays again from the start.
  if (clip) {
    const looping = await js(
      `return Array.from(document.querySelectorAll('[data-testid="timeline"] video')).map((v) => v.loop)`
    );
    assert.ok(looping.length > 0, 'no video in the timeline');
    assert.ok(
      looping.every((loop) => loop === false),
      'a video loops by seeking back'
    );
    await js(`window.__diracRestarts = 0;
      document.querySelectorAll('[data-testid="timeline"] video').forEach((v) =>
        v.addEventListener('ended', () => { window.__diracRestarts += 1; }));`);
    await eventually(
      () =>
        js(`const vs = Array.from(document.querySelectorAll('[data-testid="timeline"] video'));
            return window.__diracRestarts > 0 && vs.some((v) => !v.paused && v.currentTime < 0.9) || null;`),
      { ...PATIENCE, what: 'a clip that ended to play again from its start' }
    );
  }

  // Recovery is set up, and its key saved with the dialog's Download
  // button.
  await click('[data-testid="recovery-tab"][data-need="setup"]');
  await clickText('[data-testid="recovery-dialog"] button', 'Continue');
  await waitFor('[data-testid="recovery-key"]');
  // The dialog does not go on before the key is saved, copied or shown.
  assert.equal(
    await js(
      `return [...document.querySelectorAll('[data-testid="recovery-dialog"] button')]
         .find((b) => b.innerText.trim() === 'I Have Saved It').disabled`
    ),
    true,
    'the dialog can go on with no copy of the key'
  );
  // A save that fails says so, and the dialog does not go on as if the key
  // were kept: the download folder cannot be written for this first try.
  const beforeFailure = downloaded();
  chmodSync(downloads, 0o555);
  try {
    await clickText('[data-testid="recovery-dialog"] button', 'Download');
    const notSaved = await eventually(
      () =>
        js(
          `const shown = document.querySelector('[data-testid="recovery-key-notice"]');
           return shown ? shown.innerText : null`
        ),
      { ...PATIENCE, what: 'the recovery key not saved said' }
    );
    assert.match(notSaved, /^The file was not saved\b.*Try again, or copy the Recovery Key\.$/s);
    assert.equal(
      await js(
        `return [...document.querySelectorAll('[data-testid="recovery-dialog"] button')]
           .find((b) => b.innerText.trim() === 'I Have Saved It').disabled`
      ),
      true,
      'the dialog can go on after the key was not saved'
    );
  } finally {
    chmodSync(downloads, 0o755);
  }
  assert.deepEqual(downloaded(), beforeFailure, 'a failed save left a file');
  // Shown, the key can be written down: that lets the dialog go on too.
  await clickText('[data-testid="recovery-dialog"] *', 'Show');
  const recoveryKey = await eventually(
    () =>
      js(
        `const key = document.querySelector('[data-testid="recovery-key"]').innerText.trim();
         return /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/.test(key) ? key : null`
      ),
    { what: 'the recovery key shown' }
  );
  assert.equal(
    await js(
      `return [...document.querySelectorAll('[data-testid="recovery-dialog"] button')]
         .find((b) => b.innerText.trim() === 'I Have Saved It').disabled`
    ),
    false,
    'the dialog cannot go on after the key was shown'
  );
  const keysBefore = downloaded();
  await clickText('[data-testid="recovery-dialog"] button', 'Download');
  const recoverySaved = await eventually(
    () => downloaded().find((name) => !keysBefore.includes(name)),
    { ...PATIENCE, what: 'the recovery key saved' }
  );
  assert.match(recoverySaved, /^recovery-key \(\d+\)\.txt$/);
  sameSecret(readFileSync(join(downloads, recoverySaved), 'utf8'), recoveryKey, 'the saved key');
  await clickText('[data-testid="recovery-dialog"] button', 'I Have Saved It');
  await eventually(
    () => js(`return document.querySelector('[data-testid="recovery-dialog"]') ? null : true`),
    { ...PATIENCE, what: 'the recovery dialog to close' }
  );

  // The room keys are exported to a file with a passphrase.
  await click('[data-testid="account-tab"]');
  await clickText('button', 'Devices');
  await waitFor('[data-testid="local-backup"]');
  // The page grows above the section as its lists come (the device
  // dashboard's card of some homeservers last), and WebDriver clicks where the
  // button was when it measured it. So the click waits for the section to
  // hold still, and goes again while the button still offers to expand.
  const exportToggle = () =>
    js(
      `return [...document.querySelectorAll('[data-testid="local-backup"] button')]
         .map((button) => button.innerText.trim())
         .find((label) => label === 'Expand' || label === 'Collapse') ?? null`
    );
  const backupTop = () =>
    js(`return document.querySelector('[data-testid="local-backup"]').getBoundingClientRect().top`);
  await eventually(
    async () => {
      if (await exists('input[name="passwordInput"]')) return true;
      if ((await exportToggle()) !== 'Expand') return undefined;
      const top = await backupTop();
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      if ((await backupTop()) !== top) return undefined;
      await clickText('[data-testid="local-backup"] button', 'Expand');
      return undefined;
    },
    { ...PATIENCE, interval: 500, what: 'the key export opened' }
  );
  await typeInto('input[name="passwordInput"]', 'a passphrase for the file');
  await typeInto('input[name="confirmPasswordInput"]', 'a passphrase for the file');
  // The export always asks where to save it, and the backend writes it
  // there itself, readable by the user alone: the page never holds it.
  await clickText('[data-testid="local-backup"] button', 'Export');
  await answerSaveDialog(join(downloads, 'dirac-keys.txt'));
  await waitFor('[data-testid="keys-exported"]');
  const exported = await eventually(
    () => (downloaded().includes('dirac-keys.txt') ? 'dirac-keys.txt' : undefined),
    { ...PATIENCE, what: 'the exported keys' }
  );
  assert.match(
    readFileSync(join(downloads, exported), 'utf8'),
    /^-----BEGIN MEGOLM SESSION DATA-----/
  );
  assert.equal(
    // eslint-disable-next-line no-bitwise
    statSync(join(downloads, exported)).mode & 0o077,
    0,
    'the exported keys are readable by others'
  );

  // The account's presence follows the user, as Discord's does: online
  // while they are at the window, and once it is hidden in the tray, idle
  // (never offline) after the idle time with no input, held for longer than
  // a homeserver keeps a device it does not hear from. Back at the window,
  // online again. The harness shortens the idle time
  // (DIRAC_TEST_IDLE_AFTER_SECS; ten minutes in the apps).
  const idleAfter = Number(process.env.DIRAC_TEST_IDLE_AFTER_SECS ?? 0) * 1000;
  const myPresence = async () =>
    (await friend.get(`/presence/${encodeURIComponent(me.userId)}/status`)).presence;
  // A click in the settings dialog still open: the user at the window.
  await clickText('button', 'Devices');
  await eventually(async () => (await myPresence()) === 'online', {
    ...PATIENCE,
    what: 'the account online',
  });
  if (idleAfter) {
    // Nobody at the window in view for the idle time, and back within the
    // minute in which a window in use says nothing anew.
    // The same on every homeserver: the app is the account's only device
    // with keys, so Continuwuity too is told idle at once.
    await eventually(async () => (await myPresence()) === 'unavailable', {
      timeout: idleAfter + 30_000,
      what: 'the account idle with its window in view',
    });
    // The homeserver tells the friend before its answer reaches the app,
    // which takes a click for a new start only once it knows it is idle.
    await sleep(3000);
    await clickText('button', 'Devices');
    await eventually(async () => (await myPresence()) === 'online', {
      ...PATIENCE,
      what: 'the account online again with the first click',
    });
  }
  const visibleWindows = () => {
    try {
      return execFileSync(xdotool, ['search', '--onlyvisible', '--name', '^Dirac'], {
        encoding: 'utf8',
      })
        .split('\n')
        .filter(Boolean)
        .map(Number);
    } catch {
      return [];
    }
  };
  const [appWindow] = visibleWindows();
  assert.ok(appWindow, 'the app window is found');
  // Closed as with the window's close button: hidden in the tray.
  await askWindowToClose(appWindow);
  await eventually(() => visibleWindows().length === 0 || undefined, {
    ...PATIENCE,
    what: 'the window hidden in the tray',
  });
  await eventually(() => js("return document.visibilityState === 'hidden'"), {
    what: 'the page hidden with its window',
  });
  if (idleAfter) {
    const hidden = Date.now();
    await eventually(async () => (await myPresence()) === 'unavailable', {
      timeout: idleAfter + 60_000,
      what: 'the account idle in the tray',
    });
    console.log(`idle seen ${Date.now() - hidden} ms after the window hid`);
  } else {
    console.log('presence: idle not checked, DIRAC_TEST_IDLE_AFTER_SECS is not set');
  }
  const heldUntil = Date.now() + 70_000;
  const wanted = idleAfter ? 'unavailable' : 'online';
  while (Date.now() < heldUntil) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await myPresence(), wanted, 'the account while its window is in the tray');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5_000);
    });
  }
  // Opened again as from the desktop's menu: the second launch hands over to
  // the app running, which shows its window, and ends.
  execFileSync(app, [], { stdio: 'ignore', timeout: 60_000 });
  await eventually(() => visibleWindows().length > 0 || undefined, {
    ...PATIENCE,
    what: 'the window back from the tray',
  });
  await eventually(() => js("return document.visibilityState === 'visible'"), {
    what: 'the page shown with its window',
  });
  await clickText('button', 'Devices');
  await eventually(async () => (await myPresence()) === 'online', {
    ...PATIENCE,
    what: 'the account online once the user is back at its window',
  });

  // Restarting the app (a new proxy, an installed update) while a message is
  // still being prepared asks first, as quitting does. Declined, nothing
  // restarts: the page is the same one.
  await js('window.__diracBeforeRestart = true;');
  const asked = await session.executeAsync(
    `const done = arguments[arguments.length - 1];
     const { invoke } = window.__TAURI_INTERNALS__;
     invoke('set_sends_in_hand', { pending: true })
       .then(() => {
         invoke('restart_app').catch(() => undefined);
         done(true);
       })
       .catch((e) => done(String(e)));`
  );
  assert.equal(asked, true, `could not ask for a restart: ${asked}`);
  await declineMessageBox('^Restart before the message is sent');
  await new Promise((resolve) => {
    setTimeout(resolve, 2000);
  });
  assert.equal(
    await js('return window.__diracBeforeRestart === true'),
    true,
    'the app restarted although a message was still being prepared'
  );
  await session.executeAsync(
    `const done = arguments[arguments.length - 1];
     window.__TAURI_INTERNALS__.invoke('set_sends_in_hand', { pending: false }).then(done, done);`
  );

  // A reload attaches the page again; the session and the lists are there.
  await reload();
  await waitFor(`[data-room-id="${talk}"]`);
  await eventually(() => js("return document.body.innerText.includes('Talk')"), {
    what: 'the room list after a reload',
  });
  await shot('6-reloaded');

  // Clear Cache & Reload on the About page: the backend in the app's process
  // drops its caches and syncs again on the same device, while the page
  // shows the splash over what it had open, and is not reloaded. The
  // encrypted picture sent before shows again, decrypted with the keys the
  // device kept.
  const devices = async () =>
    (await me.get('/devices')).devices.map((entry) => entry.device_id).sort();
  const devicesBeforeClear = await devices();
  await click('[data-testid="account-tab"]');
  await clickText('button', 'About');
  await js('window.__diracKept = true');
  await clickText('button', 'Clear Cache');
  // The settings close once the account runs again.
  await eventually(
    () =>
      js(`return document.querySelector('[data-testid="client-restarting"]') ||
        [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Clear Cache')
        ? null : true`),
    { ...PATIENCE, what: 'the account to run again after the clear' }
  );
  assert.equal(await js('return window.__diracKept === true'), true, 'the page reloaded');
  await waitFor(`[data-room-id="${vault}"]`);
  await clickText(`[data-room-id="${vault}"] *`, 'Vault');
  await eventually(() => loaded('blueprint.png'), {
    ...PATIENCE,
    what: 'the encrypted picture after the clear',
  });
  assert.deepEqual(await devices(), devicesBeforeClear, 'the devices after the clear');
  await shot('6-cleared');

  // A call in a room: Element Call in the app's own webview, with media.
  await js('location.hash = arguments[0]', `#/home/${encodeURIComponent(talk)}/`);
  await waitFor('[data-testid="room-call"]');

  // In the member list, the user of the app and a friend who just wrote,
  // with a client that tells no presence, are both listed as here.
  await friend.send(talk, 'here I am');
  await eventually(() => timelineHas('here I am'), { ...PATIENCE, what: "the friend's message" });
  const listed = await exists('[data-testid="members-drawer"]');
  if (!listed) await click('button[aria-label="Members"]');
  await waitFor('[data-testid="members-drawer"] [data-user-id]');
  // Nobody touches the window here for longer than the suite's idle time.
  await checkListedAsHere(
    () => js(`return (${readMemberSections})()`),
    [me.userId, friend.userId],
    { badges: ['online', 'unavailable'] }
  );
  await shot('6-members');
  if (!listed) await click('button[aria-label="Members"]');

  // What the webview offers a call, for when it fails.
  const probe = () =>
    session.executeAsync(`
    const done = arguments[arguments.length - 1];
    const out = {
      webrtc: typeof RTCPeerConnection === 'function',
      getUserMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    };
    if (!out.getUserMedia) return done(out);
    navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(
      (stream) => {
        out.tracks = stream.getTracks().map((track) => track.kind);
        stream.getTracks().forEach((track) => track.stop());
        done(out);
      },
      (error) => {
        // Not "error": the WebDriver helper takes a value naming one as a failed command.
        out.refused = String(error);
        done(out);
      }
    );
  `);
  const support = await probe();
  console.log(`call support: ${JSON.stringify(support)}`);
  // Dirac's script in the packaged Element Call frame, checked without a
  // call, which this WebKit may not have: loaded before Element Call's
  // module, and a token request at an older service's missing `/get_token`
  // is offered at its `/sfu/get`.
  const old = await startOldService();
  try {
    const found = await session.executeAsync(
      `const done = arguments[arguments.length - 1];
       const service = arguments[0];
       const query = new URLSearchParams({
         roomId: '!frame-check:example.invalid',
         userId: '@frame-check:example.invalid',
         deviceId: 'FRAMECHECK',
       });
       const frame = document.createElement('iframe');
       frame.style.display = 'none';
       frame.addEventListener('load', () => {
         (${probeFrame.toString()})(frame.contentWindow, service).then(
           (found) => { frame.remove(); done(found); },
           (problem) => { frame.remove(); done({ failed: String(problem) }); }
         );
       }, { once: true });
       frame.src = '/public/element-call/index.html?' + query;
       document.body.appendChild(frame);`,
      old.url
    );
    checkFrame(assert, found, old.requests);
    console.log('call frame: legacy-jwt.js runs first, /sfu/get is asked after /get_token');
  } finally {
    old.close();
  }
  // The shell gives the page the microphone, the camera and the screen only
  // while a call frame's entry is live, and the camera alone while the QR
  // scanner's is, as the app tells it. WebKitGTK gives its fake devices without
  // asking the app, so the debug build says what its handler would answer.
  if (process.env.DIRAC_TEST_MOCK_MEDIA) {
    const invoke = (command, args) =>
      session.executeAsync(
        `const done = arguments[arguments.length - 1];
         window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(
           (value) => done({ value }), (error) => done({ error: String(error) }));`,
        command,
        args
      );
    const given = async () => {
      const out = {};
      for (const kind of ['microphone', 'camera', 'screen']) {
        const { value, error } = await invoke('capture_answer', { kind });
        assert.equal(error, undefined, error);
        out[kind] = value;
      }
      return out;
    };
    const begin = async (purpose) => {
      const { value, error } = await invoke('capture_begin', { purpose });
      assert.equal(error, undefined, error);
      // Off macOS the shell leaves the screen to the engine: no word on it.
      assert.equal(value.screen, undefined, 'the screen is left to WebKitGTK');
      return value.grant;
    };
    const end = async (grant) => {
      const { error } = await invoke('capture_end', { grant });
      assert.equal(error, undefined, error);
    };
    const none = { microphone: false, camera: false, screen: false };
    assert.deepEqual(await given(), none, 'media given with no call running');
    const call = await begin('call');
    assert.deepEqual(await given(), { microphone: true, camera: true, screen: true }, 'in a call');
    const inCall = await probe();
    assert.deepEqual([...(inCall.tracks ?? [])].sort(), ['audio', 'video'], inCall.refused);
    await end(call);
    assert.deepEqual(await given(), none, 'media given after the call ended');
    // Two frames: one going leaves the other's entry.
    const first = await begin('call');
    const second = await begin('call');
    await end(first);
    assert.deepEqual(await given(), { microphone: true, camera: true, screen: true }, 'one left');
    await end(second);
    assert.deepEqual(await given(), none, 'both gone');
    const scan = await begin('scan');
    assert.deepEqual(await given(), { ...none, camera: true }, 'the QR scanner');
    await end(scan);
    assert.deepEqual(await given(), none, 'the camera given after the scanner closed');
    // An entry ends with its page.
    await begin('call');
    await session.execute('window.location.reload()');
    await eventually(
      async () => {
        const { value } = await invoke('capture_answer', { kind: 'microphone' });
        return value === false ? true : undefined;
      },
      { ...PATIENCE, what: 'the entry gone with the page' }
    );
    await eventually(
      () => js(`return document.querySelector('[data-testid="room-call"]') ? true : null`),
      { ...PATIENCE, what: 'the room again after the reload' }
    );
    console.log('call media: only while a call runs, or the QR scanner is open for the camera');
  }
  const callDisabled = () =>
    js(`return document.querySelector('[data-testid="room-call"]').disabled`);
  const transports = focus ? [] : await me.callTransports();
  transports.forEach((transport) => learn(transport.livekit_service_url ?? transport.url));
  if (!support.webrtc) {
    // A WebKitGTK built without WebRTC, as Ubuntu's: the button says so.
    assert.ok(await callDisabled(), 'a call button without WebRTC');
    console.log('call: this WebKitGTK has no WebRTC; the call button says so');
  } else if (!focus && transports.length) {
    // The homeserver's own transport (Synapse on the test stacks names one
    // whose service the suite cannot use): the button is there, no call.
    await eventually(async () => !(await callDisabled()), {
      ...PATIENCE,
      what: "a call button with the homeserver's transport",
    });
    console.log("call: the homeserver's own transport; no call without DIRAC_TEST_RTC_FOCUS");
  } else if (!focus) {
    assert.ok(await callDisabled(), 'a call button without a call transport');
    console.log('call: no transport');
  } else {
    const memberships = async () =>
      (await me.get(`/rooms/${encodeURIComponent(talk)}/state`)).filter(
        (each) =>
          each.type === MEMBER &&
          each.state_key.includes(me.userId) &&
          Object.keys(each.content ?? {}).length > 0
      ).length;
    await click('[data-testid="room-call"]');
    await waitFor('iframe[title="Call Embed"]');
    // Element Call's own errors, kept from inside its frame.
    await eventually(() =>
      js(`
        const frame = document.querySelector('iframe[title="Call Embed"]');
        const win = frame && frame.contentWindow;
        if (!win || !win.console) return null;
        if (!win.__diracLog) {
          win.__diracLog = [];
          ['error', 'warn'].forEach((level) => {
            const original = win.console[level].bind(win.console);
            win.console[level] = (...args) => {
              // Kept whole, and cut only once scrubbed: a cut token is not
              // recognized as one.
              win.__diracLog.push(level + ': ' + args.map(String).join(' '));
              if (win.__diracLog.length > 60) win.__diracLog.shift();
              original(...args);
            };
          });
          win.addEventListener('error', (event) => win.__diracLog.push('onerror: ' + event.message));
        }
        return true;
      `)
    );
    await eventually(async () => ((await memberships()) === 1 ? true : undefined), {
      ...PATIENCE,
      what: 'the call membership on the homeserver',
    }).catch(async (error) => {
      const said = await js(`
        const frame = document.querySelector('iframe[title="Call Embed"]');
        return (frame && frame.contentWindow && frame.contentWindow.__diracLog) || [];
      `).catch(() => []);
      const lines = said.slice(-30).map((line) => scrub(line).slice(0, 400));
      console.error(`Element Call said: ${JSON.stringify(lines)}`);
      throw error;
    });
    // The fake camera plays in the call, and the microphone is live.
    const media = await eventually(
      async () => {
        const found = await js(`
          const frame = document.querySelector('iframe[title="Call Embed"]');
          const doc = frame && frame.contentDocument;
          if (!doc) return null;
          const live = (el) => el.srcObject instanceof MediaStream &&
            el.srcObject.getTracks().some((track) => track.readyState === 'live');
          const videos = Array.from(doc.querySelectorAll('video'))
            .filter((video) => live(video) && video.videoWidth > 0).length;
          return videos > 0 ? { videos } : null;
        `);
        return found ?? undefined;
      },
      { ...PATIENCE, what: 'the camera playing in the call' }
    );
    await shot('7-call');
    console.log(`call: ${JSON.stringify(media)}`);
    await clickText('button', 'End');
    await eventually(async () => ((await memberships()) === 0 ? true : undefined), {
      ...PATIENCE,
      what: 'the call membership gone',
    });
    await eventually(
      () => js(`return document.querySelector('iframe[title="Call Embed"]') ? null : true`),
      { ...PATIENCE, what: 'the call to close' }
    );
  }

  // WebKitGTK shows none of the page's notifications: on Linux the app shows
  // them itself, and decides itself: the page names the event, and the app
  // writes the notification from what the backend announced, while the
  // user's setting is on, over one connection to the notification server.
  if (notificationServer) {
    let daemon = notificationServer;
    const invoke = (command, args) =>
      session.executeAsync(
        `const [command, args, done] = arguments;
         window.__TAURI_INTERNALS__.invoke(command, args).then(
           (value) => done({ ok: true, value }),
           (error) => done({ ok: false, failure: String(error) }));`,
        command,
        args
      );
    const appProcess = () =>
      Number(execFileSync('pgrep', ['-n', '-f', app], { encoding: 'utf8' }).trim());
    const threads = () => readdirSync(`/proc/${appProcess()}/task`).length;
    const shownWindows = () => {
      try {
        return execFileSync(xdotool, ['search', '--onlyvisible', '--name', '^Dirac'], {
          encoding: 'utf8',
        })
          .split('\n')
          .filter(Boolean)
          .map(Number);
      } catch {
        return [];
      }
    };
    const newNotification = (before, summary = 'Talk') =>
      eventually(() => daemon.notifications.slice(before).find((n) => n.summary === summary), {
        ...PATIENCE,
        what: `a notification for ${summary}`,
      });
    // Only a mention is sure to notify in the room, whatever its rules.
    const mentionMe = (text) =>
      friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.text',
        body: `${me.userId} ${text}`,
        'm.mentions': { user_ids: [me.userId] },
      });
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);

    // A mention while the window is hidden in the tray is one notification,
    // and a click on it, at once, brings the window back with the room open
    // at the message.
    const [mainWindow] = shownWindows();
    assert.ok(mainWindow, 'no window of the app is shown');
    await askWindowToClose(mainWindow);
    await eventually(() => shownWindows().length === 0 || undefined, {
      ...PATIENCE,
      what: 'the window to hide in the tray',
    });
    let before = daemon.notifications.length;
    daemon.clickOnNext();
    const mention = await friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.text',
      body: `${me.userId} are you there?`,
      'm.mentions': { user_ids: [me.userId] },
    });
    const notification = await newNotification(before);
    assert.equal(notification.body, `${friendName}: ${me.userId} are you there?`);
    // With the room's avatar, as pixels: the window that fetched it is hidden.
    const { 'image-data': image, ...hints } = notification.hints;
    assert.ok(image, `a notification without a picture: ${JSON.stringify(hints)}`);
    const [width, height, stride, alpha, bits, channels, pixels] = image;
    assert.deepEqual([stride, alpha, bits, channels], [width * 4, true, 8, 4]);
    assert.equal(pixels.length, stride * height);
    const corner = stride * Math.floor(height / 8) + 4 * Math.floor(width / 8);
    const drawn = pixels.slice(corner, corner + 3);
    assert.ok(
      drawn.every((value, channel) => Math.abs(value - talkColor[channel]) <= 8),
      `the notification shows ${drawn}, the room's avatar is ${talkColor}`
    );
    assert.match(notification.appName, /^Dirac/);
    assert.ok(notification.actions.includes('default'), JSON.stringify(notification.actions));
    // Dirac plays its own sound, when the user wants one.
    assert.equal(notification.hints['suppress-sound'], true, JSON.stringify(notification.hints));
    await eventually(() => shownWindows().length > 0 || undefined, {
      ...PATIENCE,
      what: 'the window to come back',
    });
    const openAt = (event, what) =>
      eventually(
        () =>
          js(
            `const at = decodeURIComponent(location.hash);
             return (document.hasFocus() && arguments[0].every((part) => at.includes(part))) || null;`,
            [talk, event]
          ),
        { ...PATIENCE, what }
      );
    await openAt(mention, 'the focused window to show the room at the message');
    await shot('7-notification-clicked');
    assert.equal(daemon.notifications.length - before, 1, JSON.stringify(daemon.notifications));
    console.log(`notification, ${width}×${height}: ${JSON.stringify({ ...notification, hints })}`);

    // The room was read there: the rest is about a message not read yet.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    before = daemon.notifications.length;
    const unseen = await mentionMe('and one to look at later');
    await newNotification(before);

    // The page cannot make up a notification: the app shows none for an
    // event the backend did not announce, and a burst of requests for one
    // it did is one notification, over the one connection, with no thread
    // left behind per request.
    before = daemon.notifications.length;
    const forged = await invoke('show_notification', {
      account: me.userId,
      roomId: talk,
      eventId: '$made-up',
    });
    assert.equal(forged.ok, false, JSON.stringify(forged));
    assert.equal(daemon.notifications.length, before);
    // Compare with the window already focused and the bus already connected.
    // Presenting the inbox can start other WebKit and app workers.
    const threadsBefore = threads();
    const burst = await session.executeAsync(
      `const [args, done] = arguments;
       const { invoke } = window.__TAURI_INTERNALS__;
       Promise.allSettled(Array.from({ length: 50 }, () => invoke('show_notification', args)))
         .then((results) => done(results.map((r) => r.status)));`,
      { account: me.userId, roomId: talk, eventId: unseen }
    );
    assert.deepEqual(burst, Array(50).fill('fulfilled'));
    const burstShown = daemon.notifications.slice(before);
    assert.equal(burstShown.length, 50);
    assert.ok(burstShown.slice(1).every((n) => n.replacesId === burstShown[0].id));
    assert.equal(new Set(burstShown.map((n) => n.id)).size, 1, JSON.stringify(burstShown));
    assert.equal(
      new Set(daemon.notifications.map((n) => n.sender)).size,
      1,
      'more than one connection to the notification server'
    );
    await eventually(() => threads() <= threadsBefore + 2, {
      timeout: 5000,
      what: `notification workers to settle near the ${threadsBefore} threads before the burst`,
    });

    // A picture that comes late is put into the notification of its message,
    // and into no other.
    const late = { width: 2, height: 1, rgba: Buffer.from([1, 2, 3, 255, 4, 5, 6, 255]) };
    const putPicture = (eventId, rgba = late.rgba.toString('base64')) =>
      invoke('set_notification_picture', {
        account: me.userId,
        roomId: talk,
        eventId,
        picture: { ...late, rgba },
      });
    before = daemon.notifications.length;
    assert.equal((await putPicture('$another')).ok, true);
    assert.equal((await putPicture(unseen, 'AQID')).ok, false, 'a picture cut short');
    assert.equal(daemon.notifications.length, before);
    assert.equal((await putPicture(unseen)).ok, true);
    const [withPicture] = daemon.notifications.slice(before);
    assert.equal(withPicture.replacesId, burstShown[0].id);
    assert.equal(withPicture.body, burstShown[0].body);
    assert.deepEqual(withPicture.hints['image-data'], [2, 1, 8, true, 8, 4, [...late.rgba]]);

    // If the server refuses a replacement, clicking the existing
    // notification still opens the room at its message.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    daemon.refuseOnNext();
    const refused = await invoke('show_notification', {
      account: me.userId,
      roomId: talk,
      eventId: unseen,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    daemon.click(burstShown[0].id);
    await openAt(unseen, 'the notification to still open the room after a refused replacement');

    // Reading the room on another device closes its notification too.
    // Reopening the timeline can restore a position above this event.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    before = daemon.notifications.length;
    const read = await mentionMe('one more for the room');
    const unread = await newNotification(before);
    await me.readUpTo(talk, read);
    await eventually(() => daemon.closed.includes(unread.id) || undefined, {
      ...PATIENCE,
      what: 'the notification of the room just read to close',
    });

    // In the tray while the account is in the room on another device: what
    // is read there as it comes shows no notification here, not even for a
    // moment; what is left unread there does.
    await askWindowToClose(shownWindows()[0]);
    await eventually(() => shownWindows().length === 0 || undefined, {
      ...PATIENCE,
      what: 'the window to hide in the tray again',
    });
    before = daemon.notifications.length;
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const along = await mentionMe(`read along elsewhere ${i}`);
      // eslint-disable-next-line no-await-in-loop
      await sleep(i * 200);
      // eslint-disable-next-line no-await-in-loop
      await me.readUpTo(talk, along);
      // eslint-disable-next-line no-await-in-loop
      await sleep(300);
    }
    await sleep(4_000);
    assert.deepEqual(
      daemon.notifications.slice(before),
      [],
      'the app in the tray told of a room being read on another device'
    );
    const leftAt = Date.now();
    const left = await mentionMe('left unread elsewhere');
    const leftUnread = await newNotification(before);
    console.log(`in the tray: silent for 6 read elsewhere, told ${Date.now() - leftAt} ms`);
    await me.readUpTo(talk, left);
    await eventually(() => daemon.closed.includes(leftUnread.id) || undefined, {
      ...PATIENCE,
      what: 'the notification shown from the tray to close once read elsewhere',
    });
    execFileSync(app, [], { stdio: 'ignore', timeout: 60_000 });
    await eventually(() => shownWindows().length > 0 || undefined, {
      ...PATIENCE,
      what: 'the window back from the tray again',
    });

    // A call rings with a notification while the window is hidden. It goes
    // when the caller hangs up; a click on the next one brings the window
    // back with the call on it.
    const chat = await me.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [friend.userId],
    });
    await friend.join(chat);
    const directs = await me.getAccountData('m.direct').catch(() => ({}));
    await me.setAccountData('m.direct', { ...directs, [friend.userId]: [chat] });
    // Never opened in this app.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${chat}"]`);
    const setMembership = (value) =>
      friend.setState(chat, MEMBER, `_${friend.userId}_${friend.deviceId}_m.call`, value);
    const callMe = async () => {
      const { event_id: membership } = await setMembership({
        application: 'm.call',
        call_id: '',
        scope: 'm.room',
        device_id: friend.deviceId,
        membershipID: `${friend.userId}:${friend.deviceId}`,
        created_ts: Date.now(),
        expires: 14_400_000,
        focus_active: { type: 'livekit', focus_selection: 'multi_sfu' },
        foci_preferred: [],
      });
      await friend.sendEvent(chat, 'org.matrix.msc4075.rtc.notification', {
        'm.mentions': { user_ids: [], room: true },
        notification_type: 'ring',
        'm.relates_to': { rel_type: 'm.reference', event_id: membership },
        sender_ts: Date.now(),
        lifetime: 90_000,
      });
    };
    await askWindowToClose(shownWindows()[0]);
    await eventually(() => shownWindows().length === 0 || undefined, {
      ...PATIENCE,
      what: 'the window to hide in the tray again',
    });
    before = daemon.notifications.length;
    await callMe();
    const call = await newNotification(before, friendName);
    assert.equal(call.body, 'Incoming call');
    assert.equal(call.hints.category, 'call.incoming', JSON.stringify(call.hints));
    await setMembership({});
    await eventually(() => daemon.closed.includes(call.id) || undefined, {
      ...PATIENCE,
      what: 'the notification of the call that ended to close',
    });
    assert.equal(daemon.notifications.length - before, 1, JSON.stringify(daemon.notifications));
    before = daemon.notifications.length;
    await callMe();
    daemon.click((await newNotification(before, friendName)).id);
    await eventually(() => shownWindows().length > 0 || undefined, {
      ...PATIENCE,
      what: 'the window to come back for the call',
    });
    await waitFor('[data-testid="incoming-calls"]');
    await shot('7-call-notification-clicked');
    await setMembership({});
    await eventually(
      () => js(`return !document.querySelector('[data-testid="incoming-calls"]') || null`),
      { ...PATIENCE, what: 'the call that ended to go' }
    );

    // Turning notifications off closes what is shown and shows nothing
    // more until they are on again.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    before = daemon.notifications.length;
    await mentionMe('before notifications go off');
    const beforeOff = await newNotification(before);
    const setSwitch = async (title, on) => {
      await click('[data-testid="account-tab"]');
      await clickText('button', 'Notifications');
      const toggled = await eventually(
        () =>
          js(
            `const tile = Array.from(document.querySelectorAll('*')).find(
               (el) => el.childElementCount === 0 && el.textContent === arguments[1]);
             let box = tile;
             while (box && !box.querySelector('[aria-checked]')) box = box.parentElement;
             const toggle = box && box.querySelector('[aria-checked]');
             if (!toggle) return null;
             if ((toggle.getAttribute('aria-checked') === 'true') !== arguments[0]) toggle.click();
             return true;`,
            on,
            title
          ),
        { ...PATIENCE, what: `the ${title} switch` }
      );
      assert.ok(toggled);
      // The close button of the settings page's header.
      await js(
        `const title = Array.from(document.querySelectorAll('header *')).find(
           (el) => el.childElementCount === 0 && el.textContent === 'Notifications');
         const header = title && title.closest('header');
         const buttons = header ? header.querySelectorAll('button') : [];
         buttons[buttons.length - 1]?.click();`
      );
      await eventually(
        () => js("return !document.body.innerText.includes('Desktop Notifications') || null"),
        { ...PATIENCE, what: 'the settings to close' }
      );
    };
    const setNotifications = (on) => setSwitch('Desktop Notifications', on);

    // With "Show Message Content" off, the notification shown loses its text
    // in place, and the next one names only who wrote.
    assert.match(beforeOff.body, /: .*before notifications go off$/);
    before = daemon.notifications.length;
    await setSwitch('Show Message Content', false);
    const hidden = await newNotification(before);
    assert.equal(hidden.replacesId, beforeOff.id);
    assert.equal(hidden.body, `New inbox notification from ${friendName}`);
    before = daemon.notifications.length;
    await mentionMe('nobody reads this over a shoulder');
    assert.equal((await newNotification(before)).body, `New inbox notification from ${friendName}`);
    await setSwitch('Show Message Content', true);

    // A deleted message takes its notification along.
    before = daemon.notifications.length;
    const regret = await mentionMe('sent by mistake');
    const regretted = await newNotification(before);
    assert.match(regretted.body, /: .*sent by mistake$/);
    await friend.put(
      `/rooms/${encodeURIComponent(talk)}/redact/${encodeURIComponent(
        regret
      )}/regret-${Date.now()}`,
      {}
    );
    await eventually(() => daemon.closed.includes(regretted.id) || undefined, {
      ...PATIENCE,
      what: 'the notification of a deleted message to close',
    });

    // A message whose key does not come is told as an encrypted one, in a
    // direct chat without its sender, who is its title.
    const sealedChat = await friend.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [me.userId],
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ],
    });
    await me.join(sealedChat);
    const chats = await me.getAccountData('m.direct').catch(() => ({}));
    await me.setAccountData('m.direct', {
      ...chats,
      [friend.userId]: [...(chats[friend.userId] ?? []), sealedChat],
    });
    await waitFor(`[data-room-id="${sealedChat}"]`);
    before = daemon.notifications.length;
    await friend.sendEvent(sealedChat, 'm.room.encrypted', {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'AwgAEhCmF0yY7Yk9v3C0c2VhbGVk',
      device_id: 'GONE',
      sender_key: 'c2VhbGVkIHNlbmRlciBrZXkgb2YgYSB0ZXN0IQAAAAA',
      session_id: 'c2VhbGVkIHNlc3Npb24gb2YgYSB0ZXN0IQAAAAAAAAA',
    });
    assert.equal((await newNotification(before, friendName)).body, 'Encrypted message');

    before = daemon.notifications.length;
    await mentionMe('last before they go off');
    const lastBeforeOff = await newNotification(before);
    await setNotifications(false);
    await eventually(() => daemon.closed.includes(lastBeforeOff.id) || undefined, {
      ...PATIENCE,
      what: 'the notification to close when notifications go off',
    });
    before = daemon.notifications.length;
    const off = await invoke('show_notification', {
      account: me.userId,
      roomId: talk,
      eventId: mention,
    });
    assert.equal(off.ok, false, JSON.stringify(off));
    assert.equal(daemon.notifications.length, before, 'a notification while they are off');
    await setNotifications(true);

    // Leave an invitation notification from a second account on the
    // desktop while the first account is shown. Clicking it selects the
    // other account before opening its invitations.
    const accountCommand = (steps) =>
      session.executeAsync(
        `(${installRawLink})();
         const [steps, done] = arguments;
         let send;
         let account;
         let index = 0;
         // A removal names the sign-in the account list shows, as the
         // user's press does.
         const signIns = {};
         let listed = false;
         function next() {
           if (index === steps.length) return done(true);
           const [method, given, scoped] = steps[index];
           const params = method === 'accounts.remove'
             ? { ...given, reason: 'user', signIn: signIns[given.account] }
             : given;
           send({ t: 'req', id: index + 1, method, params,
                  account: scoped ? account : undefined }).catch(() => done(false));
         }
         window.__diracRawLink((received) => {
           const list = [received];
           for (const down of list) {
             if (down.t !== 'snap' || down.sub !== 999) continue;
             for (const summary of down.data ?? []) signIns[summary.account] = summary.signIn;
             if (!listed) { listed = true; next(); }
           }
           for (const reply of list) {
             if (reply.t !== 'res' || reply.id !== index + 1) continue;
             if (!reply.ok) return done({ failed: steps[index][0], code: reply.error?.code });
             if (reply.result?.account) account = reply.result.account;
             index += 1;
             next();
           }
         })
           .then((link) => {
             send = link.send;
             return send({ t: 'sub', id: 999, stream: 'accounts', params: {} });
           }).catch(() => done(false));`,
        steps
      );
    const runAccountCommands = async (steps) => {
      const result = await accountCommand(steps);
      assert.equal(result, true, JSON.stringify(result));
      await reload();
    };
    const otherRoom = await friend.createRoom({ name: 'Only the other account' });
    // The second account signs in with Add Account, over the first one's
    // page: Cancel leaves that page as it was, and signing in opens the
    // new account at its Home.
    const dialog = '[data-testid="add-account"]';
    const openAddAccount = async () => {
      await js(
        'location.hash = arguments[0]',
        `#/home/?addAccount=1&addAccountServer=${encodeURIComponent(appHomeserver)}`
      );
      await eventually(
        () =>
          js(
            `const form = document.querySelector(arguments[0] + ' input[name="usernameInput"]');
             return (!!form && !document.body.innerText.includes('Looking for homeserver') && !document.querySelector('[aria-label="Looking for homeserver"]')) || null;`,
            dialog
          ),
        { ...PATIENCE, what: 'the Add Account dialog' }
      );
    };
    const dialogGone = () =>
      eventually(() => js('return !document.querySelector(arguments[0]) || null', dialog), {
        ...PATIENCE,
        what: 'the Add Account dialog to close',
      });
    await openAddAccount();
    await shot('add-account');
    await click('button[aria-label="Cancel"]');
    await dialogGone();
    assert.equal(await js("return location.hash.includes('addAccount')"), false);
    await waitFor(`[data-room-id="${talk}"]`);
    await openAddAccount();
    await typeInto(`${dialog} input[name="usernameInput"]`, accounts[1].user);
    await typeInto(`${dialog} input[name="passwordInput"]`, accounts[1].password);
    await click(`${dialog} button[type="submit"]`);
    await dialogGone();
    // Each account opens from its picture on the rail.
    const accountHome = (who) =>
      `[data-testid="account-group"][data-account="${who.userId}"] [data-testid="account-home"]`;
    await waitFor(`[data-room-id="${otherRoom}"]`);
    assert.equal(await exists(`[data-room-id="${vault}"]`), false, "the first account's room");
    before = daemon.notifications.length;
    await me.createRoom({ name: 'Another meeting', invite: [friend.userId] });
    const invitation = await newNotification(before, 'Invitation');
    await click(`[data-room-id="${otherRoom}"]`);
    await eventually(
      () =>
        js(
          "return decodeURIComponent(localStorage.getItem('last_active_path:' + arguments[0]) ?? '').includes(arguments[1])",
          friend.userId,
          otherRoom
        ),
      { ...PATIENCE, what: "the other account's saved room" }
    );
    await click(accountHome(me));
    await waitFor(`[data-room-id="${talk}"]`);
    const beforeClickIndex = await js('return history.state.idx');
    daemon.click(invitation.id);
    await eventually(() => js("return location.hash.includes('/home/invites') || null"), {
      ...PATIENCE,
      what: "the other account's invitations to open from the notification",
    });
    // The local member cache may put the sender in Public instead of Primary.
    await eventually(
      () =>
        js(`if (document.body.innerText.includes('Another meeting')) return true;
          const publicFilter = Array.from(document.querySelectorAll('button[aria-selected="false"]'))
            .find((button) => /^Public\\s+1$/.test(button.innerText.trim()));
          publicFilter?.click();
          return null;`),
      {
        ...PATIENCE,
        what: 'the invitation on the other account',
      }
    );
    // One step of its own, which Back undoes, straight to the Inbox filter.
    assert.equal(
      await js('return history.state.idx'),
      beforeClickIndex + 1,
      'the account switch must go straight to the clicked Inbox filter, as one step'
    );

    // A click on the notification of a message to the account not on the
    // screen opens the room in that account.
    before = daemon.notifications.length;
    const elsewhere = await mentionMe('while the other account is open');
    daemon.click((await newNotification(before)).id);
    await openAt(elsewhere, "the first account's room at the message clicked");
    await eventually(
      () =>
        js("return document.body.innerText.includes('while the other account is open') || null"),
      { ...PATIENCE, what: 'the message clicked to show' }
    );
    // Not the room it opens at again: a message is read there at once.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    await click(accountHome(friend));

    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${otherRoom}"]`);
    before = daemon.notifications.length;
    await me.createRoom({ name: 'An invitation before sign-out', invite: [friend.userId] });
    const signingOut = await newNotification(before, 'Invitation');
    await runAccountCommands([
      ['accounts.remove', { account: friend.userId }],
      ['accounts.setActive', { account: me.userId }],
    ]);
    await eventually(() => daemon.closed.includes(signingOut.id) || undefined, {
      ...PATIENCE,
      what: "the signed-out account's notification to close",
    });
    await waitFor(`[data-room-id="${talk}"]`);

    // A click while the page is loaded again opens in the page that comes,
    // also one the page that goes still hears of.
    const loadedAgain = () =>
      eventually(
        () =>
          js(
            `return (!window.diracEarlier && !!document.querySelector(arguments[0])) || null`,
            `[data-room-id="${talk}"]`
          ),
        { ...PATIENCE, what: 'the page after the reload' }
      );
    for (const wait of [0, 5, 60]) {
      before = daemon.notifications.length;
      // eslint-disable-next-line no-await-in-loop
      const whileLoading = await mentionMe(`clicked ${wait} ms after a reload`);
      // eslint-disable-next-line no-await-in-loop
      const early = await newNotification(before);
      // eslint-disable-next-line no-await-in-loop
      await js('window.diracEarlier = true; location.reload();');
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, wait);
      });
      daemon.click(early.id);
      // eslint-disable-next-line no-await-in-loop
      await loadedAgain();
      // eslint-disable-next-line no-await-in-loop
      await openAt(whileLoading, `the message clicked ${wait} ms after a reload`);
      // What the user does there says that the click is opened, and no later
      // page opens it again.
      // eslint-disable-next-line no-await-in-loop
      await session.click((await session.find('body'))[0]);
      // eslint-disable-next-line no-await-in-loop
      await js("location.hash = '#/home/'; window.diracEarlier = true; location.reload();");
      // eslint-disable-next-line no-await-in-loop
      await loadedAgain();
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 1_500);
      });
      // eslint-disable-next-line no-await-in-loop
      const at = await js('return decodeURIComponent(location.hash)');
      assert.ok(!at.includes(whileLoading), 'a click opened twice');
    }

    // What the app shows goes as it quits: nothing would answer a click on
    // it.
    before = daemon.notifications.length;
    await mentionMe('on the screen at the end');
    const lastShown = await newNotification(before);
    const pids = () => {
      try {
        return execFileSync('pgrep', ['-f', app], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean)
          .map(Number);
      } catch {
        return [];
      }
    };
    // A second start while the first is still quitting would hand over to
    // it and leave (single instance).
    const appToEnd = () =>
      eventually(() => pids().length === 0 || undefined, { ...PATIENCE, what: 'the app to quit' });
    nativeUi().choose(Math.min(...pids()), 'Quit');
    await appToEnd();
    assert.ok(daemon.closed.includes(lastShown.id), 'a notification stayed after the app quit');
    await session.end().catch(() => undefined);

    // What one that was killed left is closed at the next start.
    session = await startSession();
    await waitFor(`[data-room-id="${talk}"]`);
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    before = daemon.notifications.length;
    await mentionMe('left on the screen');
    const leftOver = await newNotification(before);
    process.kill(Math.min(...pids()), 'SIGKILL');
    await appToEnd();
    await session.end().catch(() => undefined);
    assert.ok(!daemon.closed.includes(leftOver.id));
    session = await startSession();
    await eventually(() => daemon.closed.includes(leftOver.id) || undefined, {
      ...PATIENCE,
      what: 'the notification the last run left to close',
    });
    await waitFor(`[data-room-id="${talk}"]`);

    // A notification server that takes a call and never answers holds up
    // neither the window nor the app's commands, and the request gives up.
    await js("location.hash = '#/home/'");
    await waitFor(`[data-room-id="${talk}"]`);
    // The app of this run talks to the server first.
    before = daemon.notifications.length;
    const currentEvent = await mentionMe('after the restart');
    const previousOwner = await newNotification(before);
    await daemon.release();
    daemon = await startNotificationServer({ reservedId: previousOwner.id });
    notificationServer = daemon;
    before = daemon.notifications.length;
    const replacedOwner = await invoke('show_notification', {
      account: me.userId,
      roomId: talk,
      eventId: currentEvent,
    });
    assert.ok(replacedOwner.ok, JSON.stringify(replacedOwner));
    const beforeRestart = await newNotification(before);
    assert.equal(beforeRestart.replacesId, 0, 'a stale replacement ID reached the new owner');
    assert.ok(!daemon.closed.includes(previousOwner.id), "closed another app's notification");
    // Leave an ID recorded for this owner, then restart with a daemon that
    // has already used the same ID for another app.
    await session.end();
    await eventually(
      () => {
        try {
          execFileSync('pgrep', ['-f', app]);
          return undefined;
        } catch {
          return true;
        }
      },
      { ...PATIENCE, what: 'the app to quit before changing notification owners' }
    );
    await daemon.release();
    daemon = await startNotificationServer({ reservedId: beforeRestart.id });
    notificationServer = daemon;
    session = await startSession();
    await waitFor(`[data-room-id="${talk}"]`);
    before = daemon.notifications.length;
    const afterRestartEvent = await mentionMe('new after both restarts');
    const beforeStall = await newNotification(before);
    assert.ok(
      !daemon.closed.includes(beforeRestart.id),
      "startup closed another app's notification"
    );
    daemon.stall(true);
    await mentionMe('to a server that never answers');
    await eventually(() => daemon.stalled.includes('Notify') || undefined, {
      ...PATIENCE,
      what: 'the app to call the stalled server',
    });
    for (let check = 0; check < 3; check += 1) {
      const checkedAt = Date.now();
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await js('return 1'), 1);
      // eslint-disable-next-line no-await-in-loop
      const settings = await invoke('get_desktop_settings', {});
      assert.ok(settings.ok, JSON.stringify(settings));
      assert.ok(Date.now() - checkedAt < 2000, `the app hung for ${Date.now() - checkedAt} ms`);
    }
    const askedAt = Date.now();
    const gaveUp = await invoke('show_notification', {
      account: me.userId,
      roomId: talk,
      eventId: afterRestartEvent,
    });
    assert.equal(gaveUp.ok, false, JSON.stringify(gaveUp));
    assert.match(gaveUp.failure, /notification server does not answer/);
    assert.ok(Date.now() - askedAt < 8000, `the request took ${Date.now() - askedAt} ms`);
    daemon.stall(false);
    daemon.click(beforeStall.id);
    await openAt(
      afterRestartEvent,
      'the original notification to still open the room after the daemon recovers'
    );
  }
};

try {
  await run();
  console.log('desktop app: ok');
} catch (error) {
  await captureFailure({
    hide: () => js(`return ${HIDE_SECRETS}`),
    capture: async () => {
      await shot('failure').catch(() => undefined);
      const text = scrub(await js('return document.body.innerText').catch(() => '')).slice(0, 2000);
      const videos = await js(
        `return Array.from(document.querySelectorAll('video')).map((v) => ({
           src: v.currentSrc || v.src, error: v.error && v.error.code, message: v.error && v.error.message,
           network: v.networkState, ready: v.readyState,
           sources: Array.from(v.querySelectorAll('source')).map((s) => s.src + ' ' + s.type) }))`
      ).catch(() => []);
      if (videos.length > 0) console.error(scrub(JSON.stringify(videos)));
      console.error(text);
    },
  });
  const failure = error instanceof Error ? error : new Error(String(error));
  console.error(scrub(failure.stack ?? failure.message));
  process.exitCode = 1;
} finally {
  await session.end().catch(() => undefined);
  proxy?.close();
  notificationServer?.close();
}
