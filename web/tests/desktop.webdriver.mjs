// Drives the desktop app itself: the Tauri shell with the backend running
// natively in its process, against a real homeserver. It checks what the web
// suites cannot: the UI loaded from Tauri's own protocol, the IPC transport,
// media served by the backend's `dirac-media` scheme (encrypted media decrypted
// there), and files taken from the composer's file input and handed to the
// backend a part at a time. WebKit answers the file input itself under
// WebDriver, so the GTK file dialog is not involved.
//
// Linux only. It needs a debug or release build of the app (`DIRAC_APP`),
// tauri-driver on `WEBDRIVER_URL` with WebKitWebDriver behind it, an X
// display, and the homeserver and accounts the other suites take. See the
// README.

import assert from 'node:assert/strict';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { device, png } from './support/homeserver.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const files = mkdtempSync(join(tmpdir(), 'dirac-desktop-'));

const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const PATIENCE = { timeout: 60_000 };

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);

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

const session = await wd.session({
  browserName: 'wry',
  'tauri:options': { application: app },
});

const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);
const waitFor = (css, options = PATIENCE) =>
  eventually(() => exists(css), { ...options, what: css });
const click = async (css) => {
  const [element] = await eventually(
    async () => {
      const found = await session.find(css);
      return found.length > 0 ? found : undefined;
    },
    { ...PATIENCE, what: css }
  );
  await session.click(element);
};
/** Clicks the element under `css` that shows `text`. */
const clickText = async (css, text) => {
  const element = await eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll(arguments[0]))
           .find((el) => el.innerText.trim() === arguments[1]) ?? null`,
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
          this.style.cssText = 'position:fixed;left:0;top:0;width:4px;height:4px;opacity:0.01';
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
};

/** Waits for the upload board to list a file, and returns how long it took. */
const attached = async (name, started = Date.now()) => {
  await eventually(() => js('return document.body.innerText.includes(arguments[0])', name), {
    what: `${name} on the upload board`,
  });
  return Date.now() - started;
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

  // Login through the native backend.
  // The app opens on the default homeserver's page first; the form must be
  // the one of the homeserver under test before anything is typed.
  await eventually(() => exists('input[name="usernameInput"]'), { what: 'the first login page' });
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      js(
        `const user = document.querySelector('input[name="usernameInput"]');
         const server = Array.from(document.querySelectorAll('input'))
           .some((input) => input.value === arguments[0]);
         return !!user && server && !document.body.innerText.includes('Looking for homeserver');`,
        homeserver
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
  await shot('2-room-list');

  // The page cannot read or write the app's own directories through the fs
  // plugin: the backend keeps account data and keys there. Reading and
  // asking about files is refused by the command ACL, as is every dialog
  // but Save; a write is refused by the scope.
  const probed = await session.executeAsync(
    `const done = arguments[0];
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
       };
     })().then(done, (e) => done({ error: String(e) }));`
  );
  const { data: appData, config: appConfig, ...probes } = probed;
  console.log(`fs probes: ${JSON.stringify(probes)}`);
  assert.ok(appData, `the probe failed: ${JSON.stringify(probed)}`);
  for (const what of ['readKeys', 'exists', 'openDialog']) {
    assert.match(probes[what], /^refused: .* not allowed\b/, `${what}: ${probes[what]}`);
  }
  // A debug build names a path that no allow covers "forbidden path: <path>,
  // maybe it is not allowed..."; a deny pattern refuses with the bare form.
  assert.equal(probes.writeData, `refused: forbidden path: ${appData}/backend/values/probe`);
  assert.equal(probes.writeConfig, `refused: forbidden path: ${appConfig}/probe`);
  assert.ok(!existsSync(join(appData, 'backend/values/probe')), 'a probe file was written');

  // The Save dialog allows the path it returns. XDOTOOL names an xdotool that
  // confirms the native dialog on the virtual display.
  const xdotool = process.env.XDOTOOL ?? 'xdotool';
  const saveThroughDialog = async (path) => {
    await js(
      `window.__saveProbeResult = null;
       window.__TAURI_INTERNALS__
         .invoke('plugin:dialog|save', { options: { title: 'Dirac save probe', defaultPath: arguments[0] } })
         .then((path) => ({ path }), (e) => ({ error: String(e) }))
         .then((r) => { window.__saveProbeResult = r; });`,
      path
    );
    const chosen = await eventually(
      async () => {
        const result = await js('return window.__saveProbeResult ?? null');
        if (result) return result;
        try {
          execFileSync(
            xdotool,
            [
              'search',
              '--onlyvisible',
              '--name',
              'Dirac save probe',
              'windowfocus',
              '--sync',
              '%1',
              'key',
              'Return',
            ],
            { stdio: 'ignore' }
          );
        } catch (e) {
          // Without xdotool nothing can confirm the dialog: say so instead of
          // waiting. Any other failure means the dialog is not up yet.
          if (e.code === 'ENOENT') throw new Error(`no xdotool at "${xdotool}" (set XDOTOOL)`);
        }
        return null;
      },
      { what: 'the Save dialog to return a path' }
    );
    assert.equal(chosen.path, path, JSON.stringify(chosen));
  };
  const writeFromPage = (path, bytes) =>
    session.executeAsync(
      `const [path, bytes, done] = arguments;
       window.__TAURI_INTERNALS__
         .invoke('plugin:fs|write_file', new Uint8Array(bytes), {
           headers: { path: encodeURIComponent(path), options: JSON.stringify({}) },
         })
         .then(() => 'allowed', (e) => 'refused: ' + String(e))
         .then(done);`,
      path,
      bytes
    );

  // What the Save dialog returns can be written, and only that.
  const saveDir = mkdtempSync(join(tmpdir(), 'dirac-save-'));
  const picked = join(saveDir, 'saved.bin');
  await saveThroughDialog(picked);
  assert.equal(await writeFromPage(picked, [100, 105, 114, 97, 99]), 'allowed');
  const sibling = join(saveDir, 'not-picked.bin');
  assert.match(
    await writeFromPage(sibling, [1]),
    /^refused: forbidden path: .*maybe it is not allowed/
  );
  assert.equal(readFileSync(picked, 'utf8'), 'dirac');
  assert.ok(!existsSync(sibling));

  // Even a path the user picked is refused inside the app's own directories,
  // hidden ones included: the deny wins over what the dialog allowed.
  mkdirSync(join(appData, '.dirac-probe-dir'), { recursive: true });
  for (const inside of [
    join(appData, 'dirac-probe'),
    join(appData, 'backend', '.dirac-probe'),
    join(appData, '.dirac-probe-dir', 'inner'),
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await saveThroughDialog(inside);
    // eslint-disable-next-line no-await-in-loop
    const result = await writeFromPage(inside, [1]);
    console.log(`picked inside the app's data: ${result}`);
    assert.equal(result, `refused: forbidden path: ${inside}`);
    assert.ok(!existsSync(inside), `${inside} was written`);
  }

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
  const picture = await friend.upload(png(64, [200, 80, 40]));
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
  const roomPicture = await me.upload(png(96, [40, 120, 200]));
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

  // A reload attaches the page again; the session and the lists are there.
  await js('location.reload()');
  await waitFor(`[data-room-id="${talk}"]`);
  await eventually(() => js("return document.body.innerText.includes('Talk')"), {
    what: 'the room list after a reload',
  });
  await shot('6-reloaded');
};

try {
  await run();
  console.log('desktop app: ok');
} catch (error) {
  await shot('failure').catch(() => undefined);
  const text = await js('return document.body.innerText.slice(0, 2000)').catch(() => '');
  const videos = await js(
    `return Array.from(document.querySelectorAll('video')).map((v) => ({
       src: v.currentSrc || v.src, error: v.error && v.error.code, message: v.error && v.error.message,
       network: v.networkState, ready: v.readyState,
       sources: Array.from(v.querySelectorAll('source')).map((s) => s.src + ' ' + s.type) }))`
  ).catch(() => []);
  if (videos.length > 0) console.error(JSON.stringify(videos));
  console.error(text);
  throw error;
} finally {
  await session.end().catch(() => undefined);
}
