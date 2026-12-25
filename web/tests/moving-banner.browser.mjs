// A banner that moves, on homeservers that send its picture in different
// ways: what is seen at once, what follows, and what is transferred for it.
// Then how one's own is cut, still moving.

import assert from 'node:assert/strict';
import { startBannerServer } from './support/bannerServer.mjs';
import { drawnPicture } from './support/drawnPicture.mjs';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { MOVING_WEBP, movingGif, movingPng } from './support/movingPictures.mjs';

const ADA = '@ada:example.org';
const ROBIN = '@robin:example.org';
const at = '/home/!harbor:example.org';
const BANNER = 'chat.commet.profile_banner';
const RED = [230, 30, 30];
const BLUE = [30, 40, 230];
const MB = 1024 * 1024;

const size = { width: 90, height: 30, colors: [RED, BLUE] };
const gif = movingGif(size);
const heavy = movingGif({ ...size, padding: 4 * MB });
const tooHeavy = movingGif({ ...size, padding: 11 * MB });
const still = drawnPicture(90, 30, () => RED);
/** A still picture of some megabytes, as a photo is. */
const photo = (() => {
  let seed = 1;
  const noise = () => {
    seed = (seed * 16807) % 2147483647;
    return seed % 60;
  };
  return drawnPicture(1500, 500, () => [190 + noise(), noise(), noise()]);
})();

const files = {
  // The homeserver makes a small moving picture of it.
  small: { original: heavy, thumbnail: gif, still },
  // It makes still ones only.
  gif: { original: gif, thumbnail: still, still },
  webp: { original: MOVING_WEBP, thumbnail: still, still },
  png: { original: movingPng(size), thumbnail: still, still },
  slow: { original: heavy, thumbnail: still, still, stopAt: 2 * MB },
  closed: { original: heavy, thumbnail: still, still, stopAt: MB },
  photo: { original: photo, thumbnail: still, still, stopAt: 256 * 1024 },
  // It sends the file itself, and does not say how large it is.
  whole: { original: heavy, length: false, stopAt: MB },
  tooHeavy: { original: tooHeavy, length: false, stopAt: 4 * MB },
  // The same, but still when that is asked for.
  first: { original: tooHeavy, still, length: false },
};
const server = await startBannerServer(files);
const start = {
  homeserver: server.url,
  capabilities: { 'm.profile_fields': { enabled: true } },
};
const lessMotion = { reducedMotion: 'reduce' };

const card = (view) => view.page.getByTestId('user-profile');
const banner = (view) => card(view).getByTestId('profile-banner');
const inCard = (view, name) => card(view).getByRole('button', { name, exact: true });
const open = async (view, name) => {
  await view.timeline
    .getByRole('button', { name: `Profile of ${name}`, exact: true })
    .first()
    .click();
  await card(view)
    .getByRole('heading', { name: new RegExp(`^${name}`) })
    .waitFor();
};
const close = async (view) => {
  await view.page.keyboard.press('Escape');
  await card(view).waitFor({ state: 'detached' });
};
const wears = (view, id, who = ADA, displayname = 'Ada Quill') =>
  view.world('setProfile', who, { displayname, [BANNER]: `mxc://example.org/${id}` });

/** What is painted in the banner's top left corner: `red`, `blue`, or other colors. */
const colorOf = async (view, locator = card(view)) => {
  const box = await locator.boundingBox();
  const clip = { x: Math.round(box.x + 40), y: Math.round(box.y + 8), width: 1, height: 1 };
  const shot = await view.page.screenshot({ clip });
  const color = await view.page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = Object.assign(document.createElement('canvas'), {
      width: 1,
      height: 1,
    }).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  }, Array.from(shot));
  const near = (wanted) => color.every((part, index) => Math.abs(part - wanted[index]) < 45);
  if (near(RED)) return 'red';
  return near(BLUE) ? 'blue' : color.join(' ');
};
const colorIs = (view, color) => eventually(() => colorOf(view), color, `the banner is ${color}`);
/** Which colors the banner has within a second and a half, in the order they came. */
const colorsOf = async (view) => {
  const seen = [];
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    const color = await colorOf(view);
    if (seen.at(-1) !== color) seen.push(color);
  }
  return seen;
};
const moves = async (view) => {
  await colorIs(view, 'red');
  await eventually(() => banner(view).getAttribute('data-moves'), 'true', 'it moves');
  // A picture of the page can take longer than a frame of the banner lasts.
  const seen = new Set();
  await eventually(
    async () => {
      seen.add(await colorOf(view));
      return [...seen].sort();
    },
    ['blue', 'red'],
    'it shows both frames'
  );
};
const standsStill = async (view) => {
  await colorIs(view, 'red');
  assert.deepEqual(await colorsOf(view), ['red']);
  assert.equal(await banner(view).getAttribute('data-moves'), 'false');
};
const ended = (id, kind) =>
  eventually(() => {
    const one = server.asked.findLast((other) => other.id === id && other.kind === kind);
    return one?.ended;
  }, 'cut off');
/** Runs a check with what was asked for before it forgotten. */
const afresh = (run) => async (view) => {
  server.asked.length = 0;
  await run(view);
};

try {
  await mainViewSuite((check) => {
    check(
      'a small moving picture from the homeserver is all there is to load',
      { at, start },
      afresh(async (view) => {
        await wears(view, 'small');
        await open(view, 'Ada Quill');
        await moves(view);
        assert.deepEqual(server.kinds('small'), ['thumbnail']);
        await close(view);
        await open(view, 'Ada Quill');
        await moves(view);
        assert.deepEqual(server.kinds('small'), ['thumbnail'], 'not asked for again');
      })
    );

    ['gif', 'webp', 'png'].forEach((id) =>
      check(
        `where the homeserver makes only still ones, a moving ${id} still moves`,
        { at, start },
        afresh(async (view) => {
          await wears(view, id);
          await open(view, 'Ada Quill');
          await moves(view);
          assert.deepEqual(server.kinds(id), ['thumbnail', 'original']);
          await close(view);
          await open(view, 'Ada Quill');
          await moves(view);
          assert.equal(server.kinds(id).length, 2, 'the second opening asks for nothing');
        })
      )
    );

    check(
      'it stands still while the file is on its way, and nothing flashes when it is there',
      { at, start },
      afresh(async (view) => {
        server.hold();
        await wears(view, 'slow');
        await open(view, 'Ada Quill');
        await colorIs(view, 'red');
        // Once the card has grown to the banner's height.
        await view.page.waitForTimeout(400);
        const before = await card(view).boundingBox();
        await eventually(() => server.kinds('slow'), ['thumbnail', 'original']);
        const watching = colorsOf(view);
        server.go();
        const seen = await watching;
        assert.ok(
          seen.every((color) => color === 'red' || color === 'blue'),
          `nothing else is seen: ${seen}`
        );
        await moves(view);
        assert.deepEqual(await card(view).boundingBox(), before, 'nothing moves on the card');
      })
    );

    check(
      'a still picture is looked into once and never again',
      { at, start },
      afresh(async (view) => {
        server.hold();
        await wears(view, 'photo');
        await open(view, 'Ada Quill');
        await standsStill(view);
        assert.deepEqual(server.kinds('photo'), ['thumbnail', 'original']);
        await ended('photo', 'original');
        const { sent, size: all } = server.asked.at(-1);
        console.log(`  of a still file of ${all} bytes ${sent} left the server`);
        assert.ok(sent < all, `${sent} of ${all} bytes`);
        await close(view);
        await open(view, 'Ada Quill');
        await standsStill(view);
        assert.equal(server.kinds('photo').length, 2);

        // The app starts again: the device remembers.
        await view.page.waitForTimeout(300);
        await view.page.reload();
        await wears(view, 'photo');
        await open(view, 'Ada Quill');
        await standsStill(view);
        const since = server.kinds('photo').slice(2);
        assert.ok(!since.includes('original'), `asked for since: ${since}`);
      })
    );

    check(
      'of a file that is sent whole the first frame shows before the rest is there',
      { at, start },
      afresh(async (view) => {
        server.hold();
        await wears(view, 'whole');
        await open(view, 'Ada Quill');
        await standsStill(view);
        server.go();
        await moves(view);
        assert.deepEqual(server.kinds('whole'), ['thumbnail'], 'one request');
      })
    );

    ['tooHeavy', 'first'].forEach((id) =>
      check(
        `one that is too large stands still, and is not loaded: ${id}`,
        { at, start },
        afresh(async (view) => {
          server.go();
          await wears(view, id);
          await open(view, 'Ada Quill');
          await standsStill(view);
          await eventually(() => server.asked.every((one) => one.ended !== undefined), true);
          console.log(`  ${id}: ${server.asked.map((one) => `${one.kind} ${one.sent}`)}`);
          const asked = server.asked.length;
          assert.equal(asked, 1, 'the file it was made of can be no less');
          await close(view);
          await open(view, 'Ada Quill');
          await standsStill(view);
          assert.equal(server.asked.length, asked, 'not tried again');
        })
      )
    );

    ['tooHeavy', 'whole', 'gif'].forEach((id) =>
      check(
        `with less motion it stands still, and no more of it is loaded: ${id}`,
        { at, start, screen: lessMotion },
        afresh(async (view) => {
          // The file waits there: nothing but the app ends it.
          if (id === 'tooHeavy') server.hold();
          await wears(view, id);
          await open(view, 'Ada Quill');
          await standsStill(view);
          assert.deepEqual(server.kinds(id), ['still'], 'the file itself is not asked for');
          const [{ sent, size: all }] = server.asked;
          if (id === 'tooHeavy') {
            await ended(id, 'still');
            assert.ok(sent < all / 2, `${sent} of ${all} bytes`);
          }
        })
      )
    );

    check(
      'closing the card ends what is on its way',
      { at, start },
      afresh(async (view) => {
        server.hold();
        await wears(view, 'closed');
        await open(view, 'Ada Quill');
        await colorIs(view, 'red');
        await eventually(() => server.kinds('closed').length, 2);
        await close(view);
        await ended('closed', 'original');
      })
    );

    check(
      'in a window that nobody sees nothing moves',
      { at, start },
      afresh(async (view) => {
        await wears(view, 'gif');
        await open(view, 'Ada Quill');
        await moves(view);
        const turn = (hidden) =>
          view.page.evaluate((now) => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => now });
            document.dispatchEvent(new Event('visibilitychange'));
          }, hidden);
        await turn(true);
        await eventually(() => banner(view).locator('img').count(), 1);
        assert.deepEqual(await colorsOf(view), ['red']);
        await turn(false);
        await moves(view);
        assert.equal(server.asked.length, 2, 'nothing is loaded again');
      })
    );

    check(
      'nothing is asked for where the person’s media is hidden',
      { at, start },
      afresh(async (view) => {
        await wears(view, 'gif');
        await open(view, 'Ada Quill');
        await moves(view);
        const asked = server.asked.length;
        await inCard(view, 'More about Ada Quill').click();
        await view.page.getByRole('menuitem', { name: 'Hide media', exact: true }).click();
        await banner(view).waitFor({ state: 'detached' });
        await wears(view, 'webp');
        await view.page.waitForTimeout(300);
        assert.equal(server.asked.length, asked);
      })
    );

    const box = (view) => view.page.getByTestId('banner-box');
    const choose = async (view, buffer, mimeType = 'image/gif') => {
      const chooser = view.page.waitForEvent('filechooser');
      await card(view)
        .getByRole('button', { name: /^(Add|Change) banner$/ })
        .click();
      await (await chooser).setFiles({ name: 'moving', mimeType, buffer });
      await box(view).waitFor();
    };
    const save = (view) => box(view).getByRole('button', { name: 'Save', exact: true }).click();
    const lastUpload = (view) =>
      view.page.evaluate(async () => Array.from((await window.mockBackend.staged()).at(-1)));

    check(
      'one’s own is moved in the frame, cut, and still moves',
      { at, start },
      afresh(async (view) => {
        const { page } = view;
        await wears(view, 'none', ROBIN, 'Robin Vale');
        await open(view, 'Robin Vale');
        // Twice as high as a banner: only a part of it fits.
        await choose(view, movingGif({ ...size, height: 60 }));
        const stage = page.getByTestId('banner-stage');
        await stage.locator('> img').waitFor();
        const { x, y, width, height } = await stage.boundingBox();
        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 2, y + height, { steps: 4 });
        await page.mouse.up();
        await save(view);
        await box(view).waitFor({ state: 'detached' });
        await moves(view);
        const bytes = Buffer.from(await lastUpload(view));
        assert.equal(bytes.toString('latin1', 8, 12), 'WEBP');
        assert.equal(bytes.toString('latin1').split('ANMF').length, 3, 'both frames');
        assert.equal(bytes.readUIntLE(24, 3) + 1, (bytes.readUIntLE(27, 3) + 1) * 3, '3 to 1');
        assert.deepEqual(server.kinds('uploaded-1'), [], 'it is not loaded back');
      })
    );

    check(
      'one that fits goes up as it is',
      { at, start },
      afresh(async (view) => {
        await wears(view, 'none', ROBIN, 'Robin Vale');
        await open(view, 'Robin Vale');
        await choose(view, gif);
        await save(view);
        await box(view).waitFor({ state: 'detached' });
        assert.ok(Buffer.from(await lastUpload(view)).equals(gif));
        await moves(view);
      })
    );

    check(
      'Save waits until the picture is open',
      { at, start },
      afresh(async (view) => {
        const { page } = view;
        await wears(view, 'none', ROBIN, 'Robin Vale');
        await open(view, 'Robin Vale');
        const opens = await page.evaluateHandle(() => {
          const { decode } = HTMLImageElement.prototype;
          let release;
          const held = new Promise((resolve) => {
            release = resolve;
          });
          HTMLImageElement.prototype.decode = async function decodeLater() {
            await held;
            return decode.call(this);
          };
          return () => release();
        });
        await choose(view, gif);
        const button = box(view).getByRole('button', { name: 'Save', exact: true });
        assert.equal(await button.isDisabled(), true);
        await opens.evaluate((letGo) => letGo());
        await button.click();
        await box(view).waitFor({ state: 'detached' });
        assert.ok(Buffer.from(await lastUpload(view)).equals(gif));
      })
    );

    check(
      'cutting says how far it is, and stops when it is canceled',
      { at, start },
      afresh(async (view) => {
        await wears(view, 'none', ROBIN, 'Robin Vale');
        await open(view, 'Robin Vale');
        await choose(view, movingGif({ ...size, width: 1500, height: 700, times: 40 }));
        await save(view);
        await box(view)
          .getByRole('status')
          .getByText(/^Preparing the picture, \d+%$/)
          .waitFor();
        await box(view).getByRole('button', { name: 'Cancel', exact: true }).click();
        await box(view).waitFor({ state: 'detached' });
        await view.page.waitForTimeout(300);
        assert.equal((await view.asked('media.upload')).length, 0);
      })
    );
  });
} finally {
  server.stop();
}
