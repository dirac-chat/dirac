// What was copied elsewhere on Linux and is pasted into the desktop app's
// message box, with the user's own keys: pictures alone in several types, a
// picture beside the words a browser copies with it, and files copied in a
// file manager. WebKitGTK leaves all of them out of the page's paste event,
// and the app gives them to the page (`src-tauri/src/pasted_files.rs`).
//
// `clipboardOwner.c` stands in for the program they are copied in; it is
// compiled here, with the C compiler and GTK of the machine.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { png } from './homeserver.mjs';
import { eventually } from './webdriver.mjs';

const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCuAkTb/9k=',
  'base64'
);
const WEBP = Buffer.from('UklGRhwAAABXRUJQVlA4TBAAAAAvB8ABAAfQ0v5H/wMR0f8A', 'base64');
const BOX = '[data-editable-name="RoomInput"]';
const PATIENCE = { timeout: 30_000 };
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The app's window on an X display. */
const xWindow = (xdotool) =>
  execFileSync(xdotool, ['search', '--onlyvisible', '--name', '^Dirac'], { encoding: 'utf8' })
    .trim()
    .split('\n')[0];

/** Presses keys in the app's window as its user, on an X display. */
export const xKeys = (xdotool) => (keys) => {
  execFileSync(xdotool, ['windowfocus', '--sync', xWindow(xdotool)]);
  execFileSync(xdotool, ['key', '--clearmodifiers', keys]);
};

/** Pastes into an empty box with the webview's own menu, on an X display. */
export const xMenu =
  (xdotool) =>
  async ({ x, y }) => {
    execFileSync(xdotool, [
      ...['mousemove', '--window', xWindow(xdotool), String(x), String(y)],
      ...['click', '3'],
    ]);
    await pause(700);
    // Cut and Copy have nothing to do there: Paste is the first to choose.
    execFileSync(xdotool, ['key', 'Down']);
    await pause(300);
    execFileSync(xdotool, ['key', 'Return']);
  };

/** The program the clipboard belongs to, built; undefined without what builds it. */
const buildOwner = (dir) => {
  const program = join(dir, 'clipboardOwner');
  const source = fileURLToPath(new URL('./clipboardOwner.c', import.meta.url));
  try {
    const flags = execFileSync('pkg-config', ['--cflags', '--libs', 'gtk+-3.0'], {
      encoding: 'utf8',
    });
    execFileSync('cc', [source, '-o', program, ...flags.trim().split(/\s+/)]);
    return program;
  } catch (error) {
    console.log(`pasted pictures and files: not checked, ${error.message.split('\n')[0]}`);
    return undefined;
  }
};

/**
 * Pastes each into the message box of `roomId`, which is open, and compares
 * what the homeserver has then with what was copied.
 *
 * @param {{
 *   js: (script: string, ...args: any[]) => Promise<any>,
 *   click: (css: string) => Promise<any>,
 *   typeInto: (css: string, text: string) => Promise<any>,
 *   press: (keys: 'ctrl+v' | 'shift+Insert' | 'ctrl+a' | 'ctrl+c') => void | Promise<void>,
 *   copied?: () => void | Promise<void>,
 *   friend: any,
 *   roomId: string,
 *   thread?: boolean,
 *   menu?: (at: { x: number, y: number }) => Promise<void>,
 *   shot?: (name: string) => Promise<void>,
 * }} app `press` presses keys in the app; `copied` does what the program that
 * takes the clipboard still needs (Wayland); `thread` pastes in a thread as well.
 */
export const checkPastes = async ({
  js,
  click,
  typeInto,
  press,
  copied = () => undefined,
  friend,
  roomId,
  thread = false,
  menu,
  shot = async () => undefined,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-paste-'));
  const program = buildOwner(dir);
  if (!program) return;
  let written = 0;
  const contentFile = (content) => {
    written += 1;
    const path = join(dir, `offer-${written}`);
    writeFileSync(path, content);
    return path;
  };
  let owner;
  const letGo = async () => {
    if (!owner) return;
    const ended = new Promise((resolve) => {
      owner.once('exit', resolve);
    });
    if (owner.exitCode === null && owner.kill()) await ended;
    owner = undefined;
  };
  /** Copies `offers`, by type, in another program. */
  const copy = async (offers) => {
    await letGo();
    owner = spawn(
      program,
      Object.entries(offers).map(([type, content]) => `${type}=${contentFile(content)}`),
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    let said = '';
    owner.stdout.on('data', (data) => {
      said += data;
    });
    await copied();
    await eventually(() => said.includes('owned'), { timeout: 10_000, what: 'the clipboard' });
  };
  // Without the placeholder, which stands in an empty box.
  const box = () =>
    js(
      `return Array.from(document.querySelectorAll(arguments[0] + ' [data-slate-string]'))
         .map((words) => words.textContent).join('')`,
      BOX
    );
  const emptyBox = async () => {
    await click(BOX);
    await press('ctrl+a');
    await typeInto(BOX, '\uE003');
    await eventually(async () => !(await box()), { ...PATIENCE, what: 'an empty box' });
  };
  const onBoard = (name) =>
    js(
      `return !!document.querySelector('button[aria-label="Cancel Upload"]') &&
         document.body.innerText.includes(arguments[0])`,
      name
    );
  const boardIsOpen = () =>
    js(`return !!document.querySelector('button[aria-label="Cancel Upload"]')`);
  /** @param {'ctrl+v' | 'shift+Insert'} [keys] */
  const paste = async (keys = 'ctrl+v') => {
    await click(BOX);
    await press(keys);
  };
  /** Waits for a file of this name and size, as the names repeat, and compares it. */
  const arrives = async (name, bytes, inThread = undefined) => {
    const event = await eventually(
      async () =>
        (
          await friend.latest(roomId, 10)
        ).find(
          ({ content }) =>
            (content?.filename ?? content?.body) === name && content.info?.size === bytes.length
        ),
      { ...PATIENCE, what: `${name} of ${bytes.length} bytes on the homeserver` }
    );
    const [, server, id] = event.content.url.match(/^mxc:\/\/([^/]+)\/(.+)$/);
    assert.ok((await friend.downloadBytes(server, id)).equals(bytes), `${name} arrived changed`);
    if (inThread) assert.equal(event.content['m.relates_to']?.event_id, inThread);
  };
  const listOf = (...paths) => `${paths.map((path) => pathToFileURL(path)).join('\r\n')}\r\n`;

  try {
    await click(BOX);

    // Words are pasted as ever, and bring no file.
    await copy({ 'text/plain;charset=utf-8': 'only words', UTF8_STRING: 'only words' });
    await paste();
    await eventually(async () => (await box()) === 'only words', {
      ...PATIENCE,
      what: 'pasted words in the box',
    });
    await pause(1000);
    assert.equal(await boardIsOpen(), false, 'words were attached');
    await emptyBox();

    // Each size and color once, so that none is taken for another.
    /** @type {{ what: string, name: string, offers: Record<string, string | Buffer>, bytes: Buffer, keys?: 'shift+Insert' }[]} */
    const pictures = [];
    const alone = (what, name, type, bytes) =>
      pictures.push({ what, name, offers: { [type]: bytes }, bytes });
    alone('a PNG alone, as from a screenshot', 'image.png', 'image/png', png(20, [0, 120, 200]));
    alone('a JPEG alone', 'image.jpg', 'image/jpeg', JPEG);
    alone('a WebP alone', 'image.webp', 'image/webp', WEBP);
    const linked = png(23, [120, 120, 200]);
    pictures.push({
      what: 'a picture copied in a browser',
      name: 'image.png',
      offers: { 'text/html': '<img src="https://example.org/a.png">', 'image/png': linked },
      bytes: linked,
    });
    const inserted = png(24, [160, 120, 200]);
    pictures.push({
      what: 'a picture, with Shift+Insert',
      name: 'image.png',
      offers: { 'image/png': inserted },
      bytes: inserted,
      keys: 'shift+Insert',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const { what, name, offers, bytes, keys } of pictures) {
      /* eslint-disable no-await-in-loop */
      await copy(offers);
      await paste(keys);
      await eventually(() => onBoard(name), { ...PATIENCE, what: `${what} on the board` });
      await click(BOX);
      await typeInto(BOX, '\uE007');
      await arrives(name, bytes);
      await eventually(async () => !(await boardIsOpen()), { ...PATIENCE, what: `${what} sent` });
      /* eslint-enable no-await-in-loop */
      console.log(`pasted ${what}`);
    }

    if (menu) {
      const chosen = png(26, [200, 200, 20]);
      await copy({ 'image/png': chosen });
      await click(BOX);
      await menu(
        await js(
          `const at = document.querySelector(arguments[0]).getBoundingClientRect();
           return { x: Math.round(at.left + 20), y: Math.round(at.top + at.height / 2) };`,
          BOX
        )
      );
      await eventually(() => onBoard('image.png'), { ...PATIENCE, what: 'a picture by the menu' });
      await click(BOX);
      await typeInto(BOX, '\uE007');
      await arrives('image.png', chosen);
      await eventually(async () => !(await boardIsOpen()), { ...PATIENCE, what: 'it sent' });
      console.log('pasted with Paste in the menu');
    }

    // Two files copied in a file manager, one larger than a part.
    const chart = join(dir, 'tide chart.png');
    const chartBytes = png(31, [10, 90, 30]);
    writeFileSync(chart, chartBytes);
    const film = join(dir, 'long-log.txt');
    const filmBytes = Buffer.from('a line of the log\n'.repeat(330_000));
    writeFileSync(film, filmBytes);
    // Words were copied in Dirac itself before: the clipboard is no longer its
    // own then.
    await typeInto(BOX, 'words copied here');
    await press('ctrl+a');
    await press('ctrl+c');
    await emptyBox();
    await paste();
    await eventually(async () => (await box()) === 'words copied here', {
      ...PATIENCE,
      what: 'the words copied in Dirac',
    });
    await emptyBox();
    await copy({
      'text/uri-list': listOf(chart, film),
      'x-special/gnome-copied-files': `copy\n${listOf(chart, film)}`,
      'text/plain;charset=utf-8': `${chart}\n${film}`,
    });
    await paste();
    await eventually(async () => (await onBoard('tide chart.png')) && onBoard('long-log.txt'), {
      ...PATIENCE,
      what: 'the copied files on the board',
    });
    assert.equal(await box(), '', 'the addresses of the files went into the box');
    await click(BOX);
    await typeInto(BOX, '\uE007');
    await arrives('tide chart.png', chartBytes);
    await arrives('long-log.txt', filmBytes);
    console.log('pasted two copied files');

    // One past what a paste may bring is named, and the other is attached.
    const vast = join(dir, 'whole voyage.mkv');
    writeFileSync(vast, '');
    truncateSync(vast, 600 * 1024 * 1024);
    const small = join(dir, 'small chart.png');
    writeFileSync(small, png(39, [70, 20, 160]));
    await copy({ 'text/uri-list': listOf(vast, small) });
    await paste();
    await eventually(() => onBoard('small chart.png'), { ...PATIENCE, what: 'the smaller file' });
    const said = 'Use Attach for the skipped file “whole voyage.mkv”.';
    await eventually(() => js('return document.body.innerText.includes(arguments[0])', said), {
      ...PATIENCE,
      what: 'the notice of the limit',
    });
    assert.equal(
      await js(`return document.body.innerText.includes('Couldn’t attach these items')`),
      false,
      'the file over the limit is told as one that cannot be read'
    );
    await click('button[aria-label="Cancel Upload"]');
    await eventually(async () => !(await boardIsOpen()), { ...PATIENCE, what: 'the empty board' });
    console.log('a file over the limit is named');

    // Hundreds of them are all named, and the notice, which stays, can be
    // dismissed.
    const many = Array.from({ length: 300 }, (_, index) => {
      const path = join(dir, `holiday photo ${index + 1}.tiff`);
      writeFileSync(path, '');
      truncateSync(path, 600 * 1024 * 1024);
      return path;
    });
    await copy({ 'text/uri-list': listOf(...many) });
    await paste();
    const lastOne = '“holiday photo 300.tiff”.';
    const dismiss = await eventually(
      () =>
        js(
          `const text = Array.from(document.querySelectorAll('span, p, div'))
             .findLast((one) => one.textContent.endsWith(arguments[0]));
           const row = text?.closest('div:has(> button[aria-label="Dismiss"])');
           const at = row?.querySelector('button[aria-label="Dismiss"]').getBoundingClientRect();
           return at && { top: at.top, bottom: at.bottom, window: window.innerHeight,
             row: row.getBoundingClientRect().height };`,
          lastOne
        ),
      { ...PATIENCE, what: 'the notice of hundreds of files' }
    );
    assert.ok(
      dismiss.top >= 0 && dismiss.bottom <= dismiss.window && dismiss.row < dismiss.window / 2,
      `Dismiss is out of the window: ${JSON.stringify(dismiss)}`
    );
    await shot('paste-limit');
    await eventually(
      async () => {
        await js(
          `document.querySelectorAll('button[aria-label="Dismiss"]').forEach((one) => one.click())`
        );
        return !(await js('return document.body.innerText.includes(arguments[0])', lastOne));
      },
      { ...PATIENCE, what: 'the notice dismissed' }
    );
    console.log('hundreds of files over the limit are named');

    // The page has no right to the clipboard: without a paste there is nothing.
    const ask = () =>
      js(`window.__pasted = undefined;
          window.__TAURI_INTERNALS__.invoke('pasted_files').then((it) => { window.__pasted = it; });`).then(
        () => eventually(() => js('return window.__pasted'), PATIENCE)
      );
    await copy({ 'image/png': png(33, [1, 2, 3]) });
    assert.deepEqual(await ask(), { files: [], refused: [], overLimit: [] });
    // Nor does a paste let it have a file that it named itself.
    await letGo();
    await js(
      `document.addEventListener('copy', (event) => {
         event.preventDefault();
         event.stopImmediatePropagation();
         event.clipboardData.setData('text/uri-list', arguments[0]);
         event.clipboardData.setData('text/plain', 'x');
         window.__copied = true;
       }, { capture: true, once: true });`.replace(
        'arguments[0]',
        JSON.stringify(listOf(chart).trim())
      )
    );
    await typeInto(BOX, 'x');
    await press('ctrl+a');
    await press('ctrl+c');
    await eventually(() => js('return window.__copied'), { ...PATIENCE, what: 'the copy' });
    await paste();
    await pause(1500);
    assert.equal(await boardIsOpen(), false, 'the page had a file read that it named');
    await emptyBox();
    console.log('the page gets nothing without a paste, and no file it named');

    if (thread) {
      const before = await js('return location.hash');
      await typeInto(BOX, 'what the thread is about');
      await typeInto(BOX, '\uE007');
      const root = await eventually(
        async () =>
          (
            await friend.latest(roomId, 10)
          ).find(({ content }) => content?.body === 'what the thread is about'),
        { ...PATIENCE, what: 'the message the thread hangs on' }
      );
      await js(
        `location.hash = arguments[0].split('?')[0] + '?thread=' + encodeURIComponent(arguments[1])`,
        before,
        root.event_id
      );
      await eventually(
        () => js(`return !!document.querySelector('[data-testid="thread-header"]')`),
        {
          ...PATIENCE,
          what: 'the thread',
        }
      );
      const inThread = png(37, [20, 200, 90]);
      await copy({ 'image/png': inThread });
      await paste();
      await eventually(() => onBoard('image.png'), {
        ...PATIENCE,
        what: 'a picture in the thread',
      });
      await click(BOX);
      await typeInto(BOX, '\uE007');
      await arrives('image.png', inThread, root.event_id);
      await js('location.hash = arguments[0]', before);
      console.log('pasted in a thread');
    }
  } finally {
    await letGo();
  }
};
