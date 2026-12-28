// Pictures, films and files in messages, in the whole app on the mock backend:
// what a person sees before, while and after they load, and what they can do
// when one does not. The files are made in `support/mediaFiles.mjs`, which
// also plays the homeserver that has them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  mxc,
  picture,
  pictureContent,
  recordedFilm,
  rowOf,
  say,
  sealed,
} from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
/** A window that shows many messages at once. */
const tall = { viewport: { width: 1280, height: 4200 } };

/**
 * A picture that moves, small enough to do so in a message. The file ends after
 * 0.9 seconds; here it goes on, or a slow machine looks when it has stopped.
 */
const MOVING = readFileSync(new URL('./fixtures/pack-media/animation.gif', import.meta.url));
MOVING.writeUInt16LE(0, MOVING.indexOf('NETSCAPE2.0') + 13);
const MOVING_INFO = { w: 768, h: 512, size: MOVING.length };

const film = (name, info = {}) => ({
  msgtype: 'm.video',
  body: `${name}.webm`,
  url: mxc(name),
  info: { mimetype: 'video/webm', w: 320, h: 180, size: 20_000, ...info },
});

/** How high the rows of these messages stand, by name. */
const heights = async (view, names) => {
  const all = await Promise.all(names.map((name) => rowOf(view, name).boundingBox()));
  return Object.fromEntries(names.map((name, index) => [name, Math.round(all[index].height)]));
};

/** The pictures the timeline shows, by their title: decoded, not only there. */
const shownPictures = (view) =>
  view.timeline
    .locator('img[title]')
    .evaluateAll((all) => all.filter((one) => one.naturalWidth > 0).map((one) => one.title));

/** Waits until the timeline shows exactly these pictures. */
const showsPictures = async (view, ...titles) => {
  const until = Date.now() + 5000;
  let shown = await shownPictures(view);
  while (shown.join() !== titles.join() && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    await view.page.waitForTimeout(30);
    // eslint-disable-next-line no-await-in-loop
    shown = await shownPictures(view);
  }
  assert.deepEqual(shown, titles);
};

await mainViewSuite((check) => {
  check('a row keeps its height while its picture loads', { at, screen: tall }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    // What the message says of the size, and how high a tile that is.
    const sizes = {
      wide: [{ w: 800, h: 600 }, 225],
      high: [{ w: 100, h: 3000 }, 400],
      flat: [{ w: 3000, h: 100 }, 48],
      small: [{ w: 10, h: 10 }, 300],
      words: [{ w: '800', h: '600' }, 225],
      unsaid: [{}, 300],
      none: [{ w: 0, h: 0 }, 300],
      below: [{ w: -5, h: -7 }, 300],
      letters: [{ w: 'wide', h: 'high' }, 300],
      objects: [{ w: {}, h: [] }, 300],
      empty: [{ w: null, h: null }, 300],
      endless: [{ w: 1, h: 1e300 }, 400],
    };
    const names = Object.keys(sizes);
    const release = names.map((name) => {
      server.has(name, picture(400, 300));
      return server.holds(name);
    });
    // Words before each: without them the pictures would share one row.
    const messages = names.flatMap((name) => [
      message(`words-${name}`, { msgtype: 'm.text', body: `The one that is ${name}` }),
      message(name, pictureContent(name, sizes[name][0])),
    ]);
    await say(view, ...messages);
    const expected = Object.fromEntries(names.map((name) => [name, sizes[name][1] + 8]));
    assert.deepEqual(await heights(view, names), expected, 'before they load');
    release.forEach((go) => go());
    await showsPictures(view, ...names.map((name) => `${name}.png`));
    assert.deepEqual(await heights(view, names), expected, 'once they are there');
  });

  check('a file says how large it is, where that is known', { at }, async (view) => {
    await view.message(TIDES).waitFor();
    const sizes = { said: 1_500_000, unsaid: undefined, none: 0, words: 'large' };
    const files = Object.entries(sizes).map(([name, size]) =>
      message(name, {
        msgtype: 'm.file',
        body: `${name}.zip`,
        url: mxc(name),
        info: { mimetype: 'application/zip', size },
      })
    );
    await say(view, ...files);
    const offered = (name) => rowOf(view, name).getByRole('button').last().innerText();
    assert.equal(await offered('said'), 'Download (1.5 MB)');
    assert.equal(await offered('unsaid'), 'Download');
    assert.equal(await offered('none'), 'Download');
    assert.equal(await offered('words'), 'Download');
  });

  check(
    'nothing moves by itself for someone who asked for less motion',
    { at, screen: { reducedMotion: 'reduce' } },
    async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      server.has('moves', MOVING, 'image/gif', picture(300, 200));
      server.has('short', recordedFilm(), 'video/webm');
      await say(
        view,
        message('moves', pictureContent('moves', { mimetype: 'image/gif', ...MOVING_INFO })),
        message('short', film('short', { duration: 1000 }))
      );
      await showsPictures(view, 'moves.png');
      const row = rowOf(view, 'short');
      const watch = row.getByRole('button', { name: 'Watch', exact: true });
      await watch.waitFor();
      await page.waitForTimeout(200);
      assert.deepEqual(server.asked, ['moves 300x400'], 'a still copy of the picture, no film');
      // Asked for, they move: the film with its sound, the picture in the viewer.
      await watch.click();
      const playing = () =>
        row.locator('video').evaluateAll((all) => all.map((one) => [one.paused, one.muted]));
      await eventually(playing, [[false, false]]);
      await view.timeline.getByTitle('moves.png').click();
      await eventually(() => server.asked.includes('moves'), true);
    }
  );

  check(
    'an encrypted picture that moves stands still for someone who asked for less motion',
    { at, screen: { reducedMotion: 'reduce' } },
    async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      const { bytes, file } = sealed(MOVING, mxc('moves'));
      server.has('moves', bytes, 'application/octet-stream');
      const content = pictureContent('moves', { mimetype: 'image/gif', ...MOVING_INFO });
      await say(view, message('moves', { ...content, url: undefined, file }));
      await showsPictures(view, 'moves.png');
      const tile = view.timeline.getByTitle('moves.png');
      /** Whether what is seen there goes on changing. */
      const moves = async (seen) => {
        let last = await seen.screenshot();
        let changes = 0;
        for (let look = 0; look < 30; look += 1) {
          // Every wait another one: the picture begins again every 300 ms, and
          // looks in step with it see the same part of it each time.
          await page.waitForTimeout(50 + ((look * look * 37) % 293));
          const now = await seen.screenshot();
          if (!now.equals(last)) changes += 1;
          last = now;
        }
        return changes > 2;
      };
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      assert.equal(await moves(tile), false, 'in the message');
      await tile.hover();
      await page.waitForTimeout(300);
      assert.equal(await moves(tile), true, 'under the pointer');
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      assert.equal(await moves(tile), false, 'once the pointer has gone');
      await tile.click();
      const large = view.over.locator('img').first();
      await large.waitFor();
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      assert.equal(await moves(large), true, 'in the viewer');
    }
  );

  check('a picture that moves and a short film start by themselves', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('moves', MOVING, 'image/gif', picture(300, 200));
    server.has('short', recordedFilm(), 'video/webm');
    server.has('long', recordedFilm(), 'video/webm');
    await say(
      view,
      message('moves', pictureContent('moves', { mimetype: 'image/gif', ...MOVING_INFO })),
      message('short', film('short', { duration: 1000 })),
      message('long', film('long', { duration: 60_000 }))
    );
    await showsPictures(view, 'moves.png');
    const videos = (name) =>
      rowOf(view, name)
        .locator('video')
        .evaluateAll((all) => all.map((one) => [one.paused, one.muted]));
    await eventually(() => videos('short'), [[false, true]], 'without its sound');
    await page.waitForTimeout(1300);
    await eventually(() => videos('short'), [[false, true]], 'over and over');
    assert.deepEqual(server.asked.sort(), ['moves', 'short'], 'the long one waits');
    await rowOf(view, 'long').getByRole('button', { name: 'Watch', exact: true }).waitFor();
    assert.match(await rowOf(view, 'long').innerText(), /1:00/, 'it says how long it is');
  });

  check('only a picture on its way turns a spinner', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const names = Array.from({ length: 30 }, (_, index) => `tide-${index}`);
    names.forEach((name) => server.has(name, picture(400, 300)));
    const releases = names.map((name) => server.holds(name));
    const apart = (name) => message(`of-${name}`, { msgtype: 'm.text', body: `Of ${name}` });
    // All at once, so that the first of them never come on the screen.
    await view.world(
      'push',
      '!harbor:example.org',
      ...names.flatMap((name) => [
        message(name, pictureContent(name, { w: 400, h: 300 })),
        apart(name),
      ])
    );
    /** Whether something turns in the row. */
    const turns = (name) =>
      rowOf(view, name).evaluate((row) =>
        [...row.querySelectorAll('svg')].some((one) => one.getAnimations().length > 0)
      );
    await eventually(() => turns('tide-29'), true);
    await rowOf(view, 'tide-0').waitFor({ state: 'attached' });
    assert.doesNotMatch(server.asked.join(), /tide-0\b/, 'far above, it is not asked for');
    assert.equal(await turns('tide-0'), false);
    releases.forEach((release) => release());
    await eventually(() => turns('tide-29'), false);
  });

  check('while a picture loads, and when it does not come', { at, screen: tall }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('slow', picture(400, 300));
    const release = server.holds('slow');
    server.refuses('gone', 404);
    server.refuses('forbidden', 403, 'M_FORBIDDEN');
    server.has('words', Buffer.from('These are only words.'));
    server.loses('lost');
    const names = ['slow', 'gone', 'forbidden', 'words', 'lost'];
    const size = { w: 400, h: 300, size: 2_500_000 };
    await say(
      view,
      ...names.flatMap((name) => [
        message(`says-${name}`, { msgtype: 'm.text', body: `The one that is ${name}` }),
        message(name, pictureContent(name, size)),
      ])
    );
    const before = await heights(view, ['slow', 'gone', 'forbidden', 'lost']);
    assert.match(await rowOf(view, 'slow').innerText(), /2\.5 MB/, 'how much is to come');
    const retry = (name) => rowOf(view, name).getByRole('button', { name: 'Retry', exact: true });
    await retry('gone').waitFor();
    await retry('forbidden').waitFor();
    // What is no picture is a file to save.
    await rowOf(view, 'words')
      .getByRole('button', { name: 'Download (2.5 MB)', exact: true })
      .waitFor();
    // A lost connection is tried again without being asked.
    await rowOf(view, 'lost').getByText('Trying again…').waitFor();
    server.has('lost', picture(400, 300));
    await showsPictures(view, 'lost.png');
    release();
    await showsPictures(view, 'slow.png', 'lost.png');
    assert.doesNotMatch(await rowOf(view, 'slow').innerText(), /MB/, 'nothing over the picture');
    server.has('gone', picture(400, 300));
    await retry('gone').click();
    await showsPictures(view, 'slow.png', 'gone.png', 'lost.png');
    assert.deepEqual(await heights(view, ['slow', 'gone', 'forbidden', 'lost']), before);
  });

  check('encrypted pictures, and one that was changed on its way', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const whole = sealed(picture(400, 300), mxc('whole'));
    const changed = sealed(picture(400, 300), mxc('changed'));
    changed.bytes[100] += 1;
    server.has('whole', whole.bytes, 'application/octet-stream');
    server.has('changed', changed.bytes, 'application/octet-stream');
    const content = (name, { file }) => ({
      ...pictureContent(name, { w: 400, h: 300 }),
      url: undefined,
      file,
    });
    await say(view, message('whole', content('whole', whole)));
    await say(view, message('says', { msgtype: 'm.text', body: 'And' }));
    await say(view, message('changed', content('changed', changed)));
    await showsPictures(view, 'whole.png');
    await rowOf(view, 'changed')
      .getByText(/Retry|Trying again/)
      .waitFor();
    assert.deepEqual(server.asked.includes('whole'), true, 'whole, never a copy made elsewhere');
    assert.equal(
      server.asked.some((one) => one.includes('x')),
      false
    );
  });

  check(
    'where media waits to be asked for',
    { at, screen: tall, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      server.has('one', picture(400, 300));
      server.has('two', picture(400, 300));
      server.has('short', recordedFilm(), 'video/webm');
      await say(
        view,
        message('one', pictureContent('one', { w: 400, h: 300 })),
        message('says', { msgtype: 'm.text', body: 'And' }),
        message('two', pictureContent('two', { w: 400, h: 300 })),
        message('short', film('short', { duration: 1000 }))
      );
      const names = ['one', 'two', 'short'];
      const button = (name, label) =>
        rowOf(view, name).getByRole('button', { name: label, exact: true });
      await button('short', 'Watch').waitFor();
      const before = await heights(view, names);
      await page.waitForTimeout(200);
      assert.deepEqual(server.asked, []);
      await button('two', 'View').click();
      await showsPictures(view, 'two.png');
      assert.equal(
        server.asked.some((one) => one.startsWith('one')),
        false
      );
      await button('short', 'Watch').click();
      await rowOf(view, 'short').locator('video').waitFor();
      assert.deepEqual(await heights(view, names), before);
    }
  );

  check(
    'loading by itself, turned off while the app is open',
    { at, screen: tall },
    async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      const names = ['asked', 'came', 'short'];
      const button = (name, label) =>
        rowOf(view, name).getByRole('button', { name: label, exact: true });
      /** Sets it as another window of the app does. */
      const loads = (mediaAutoLoad) =>
        page.evaluate(
          (next) => {
            const newValue = JSON.stringify({
              ...JSON.parse(localStorage.getItem('settings')),
              ...next,
            });
            localStorage.setItem('settings', newValue);
            window.dispatchEvent(new StorageEvent('storage', { key: 'settings', newValue }));
          },
          { mediaAutoLoad }
        );
      server.has('asked', picture(400, 300));
      server.has('came', picture(400, 300));
      server.has('short', recordedFilm(), 'video/webm');
      await loads('never');
      await say(
        view,
        message('asked', pictureContent('asked', { w: 400, h: 300 })),
        message('says', { msgtype: 'm.text', body: 'And' }),
        message('came', pictureContent('came', { w: 400, h: 300 })),
        message('short', film('short', { duration: 1000 }))
      );
      await button('asked', 'View').click();
      await showsPictures(view, 'asked.png');
      const before = await heights(view, names);
      await loads('always');
      await showsPictures(view, 'asked.png', 'came.png');
      await rowOf(view, 'short').locator('video').waitFor();
      await loads('never');
      // What was asked for stays; the rest waits again.
      await button('came', 'View').waitFor();
      await button('short', 'Watch').waitFor();
      await showsPictures(view, 'asked.png');
      assert.deepEqual(await heights(view, names), before);
    }
  );

  check('what is too large for the app says so', { at, screen: tall }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    // It says that it has more pixels than there is memory for.
    const vast = picture(400, 300);
    vast.writeUInt32BE(20_000, 16);
    vast.writeUInt32BE(20_000, 20);
    vast.writeUInt32BE(crc32(vast.subarray(12, 29)), 29);
    server.has('vast', vast);
    await say(view, message('vast', pictureContent('vast', { w: 400, h: 300 })));
    const before = await heights(view, ['vast']);
    const row = rowOf(view, 'vast');
    await row.getByText('Too large to preview').waitFor();
    assert.equal(await row.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    assert.deepEqual(await heights(view, ['vast']), before);
  });

  check('a message that makes no sense stands for itself alone', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    server.has('fine', picture(400, 300));
    const odd = {
      address: pictureContent('odd', {}, { url: undefined }),
      key: pictureContent('odd', {}, { url: undefined, file: 'mxc://example.org/odd' }),
      type: { ...film('odd'), info: { mimetype: 5 } },
      sound: { msgtype: 'm.audio', body: ['a'], url: mxc('odd') },
      file: { msgtype: 'm.file', body: 'odd', filename: 7, url: mxc('odd') },
      place: { msgtype: 'm.location', body: 'The pier', geo_uri: 'somewhere' },
      words: { msgtype: 'm.text', body: 5 },
    };
    await say(
      view,
      ...Object.entries(odd).map(([name, content]) => message(name, content)),
      message('says', { msgtype: 'm.text', body: 'Seen all the same' }),
      // What it says of itself may be odd too, and the picture still shows.
      message('fine', { ...pictureContent('fine'), info: 'large' }),
      message('and', { msgtype: 'm.text', body: 'And' }),
      message('unnamed', pictureContent('fine', {}, { body: { a: 1 } }))
    );
    await view.message('Seen all the same').waitFor();
    await showsPictures(view, 'fine.png', 'Image');
    for (const name of Object.keys(odd))
      assert.match(await rowOf(view, name).innerText(), /Dirac can’t read this message\./, name);
    assert.deepEqual(
      server.asked.filter((one) => one.startsWith('odd')),
      []
    );
  });

  check('a small copy that is no picture gives way to the picture', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const words = Buffer.from('These are only words.');
    server.has('whole', picture(400, 300), 'image/png', words);
    await say(view, message('whole', pictureContent('whole', { w: 400, h: 300 })));
    await showsPictures(view, 'whole.png');
    assert.deepEqual(server.asked, ['whole 300x400', 'whole'], 'each once');
  });

  check('a drawing is a file, unless it comes with a picture of it', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    server.has('small', picture(300, 300));
    const svg = { mimetype: 'image/svg+xml', w: 300, h: 300, size: 2000 };
    await say(
      view,
      message('plan', pictureContent('plan', svg)),
      message('drawn', pictureContent('drawn', { ...svg, thumbnail_url: mxc('small') }))
    );
    await showsPictures(view, 'drawn.png');
    const offered = rowOf(view, 'plan').getByRole('button', { name: 'Download (2.0 KB)' });
    assert.equal(await offered.count(), 1);
    assert.deepEqual(server.asked, ['small']);
  });

  check('a film or sound of a kind nobody plays is a file', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const odd = film('odd', { mimetype: 'video/x-matroska' });
    await say(
      view,
      message('film', odd),
      message('sound', { ...odd, msgtype: 'm.audio', info: { mimetype: 'audio/x-odd' } })
    );
    for (const [name, offered] of [
      ['film', 'Download (20.0 KB)'],
      ['sound', 'Download'],
    ]) {
      const row = rowOf(view, name);
      await row.getByRole('button', { name: offered, exact: true }).waitFor();
      assert.equal(await row.getByRole('button', { name: /Watch|Play/ }).count(), 0);
    }
    assert.deepEqual(server.asked, []);
  });

  check('a picture stays while its message comes again or changes', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('first', picture(400, 300));
    server.has('second', picture(300, 300, [200, 30, 30]));
    const content = pictureContent('first', { w: 400, h: 300 });
    await say(view, message('first', content));
    await showsPictures(view, 'first.png');
    const change = (fields) =>
      view.world('patch', '!harbor:example.org', '$first', message('first', fields));
    /** The names under which the tile shows a picture, at every frame from now on. */
    await rowOf(view, 'first').evaluate((row) => {
      /** @type {string[]} */
      const titles = [];
      Object.assign(window, { titles });
      const look = () => {
        const title = row.querySelector('img[title]')?.getAttribute('title') ?? 'none';
        if (titles.at(-1) !== title) titles.push(title);
        window.requestAnimationFrame(look);
      };
      look();
    });
    await change({ ...content });
    await page.waitForTimeout(200);
    assert.deepEqual(server.asked, ['first 300x400'], 'not loaded again');
    const release = server.holds('second');
    await change({ ...content, body: 'second.png', url: mxc('second') });
    await page.waitForTimeout(200);
    release();
    const tile = view.timeline.locator('img[title]');
    await eventually(() => tile.evaluate((one) => one.naturalWidth), 300);
    assert.deepEqual(await page.evaluate('window.titles'), ['first.png', 'second.png']);
  });

  check(
    'a covered picture shows at the first press, also where media waits',
    { at, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      const server = await mediaServer(view.page);
      await view.message(TIDES).waitFor();
      server.has('secret', picture(400, 300));
      const spoiler = { 'page.codeberg.everypizza.msc4193.spoiler': true };
      await say(view, message('secret', pictureContent('secret', { w: 400, h: 300 }, spoiler)));
      const chip = rowOf(view, 'secret').getByRole('button', { name: 'Spoiler', exact: true });
      await chip.waitFor();
      assert.deepEqual(server.asked, []);
      await chip.press('Enter');
      await showsPictures(view, 'secret.png');
      const tile = view.timeline.getByTitle('secret.png');
      assert.equal(await tile.getAttribute('role'), 'button');
      await tile.hover();
      await rowOf(view, 'secret').getByRole('button', { name: 'Re-hide', exact: true }).click();
      await chip.waitFor();
      assert.equal(await tile.getAttribute('role'), null, 'it does not open under its cover');
    }
  );

  check('covered pictures: spoilers and what one hides oneself', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('secret', picture(400, 300));
    server.has('plain', picture(400, 300));
    server.has('short', recordedFilm(), 'video/webm');
    const spoiler = {
      'page.codeberg.everypizza.msc4193.spoiler': true,
      'page.codeberg.everypizza.msc4193.spoiler.reason': 'The end of the film',
    };
    await say(
      view,
      message('secret', pictureContent('secret', { w: 400, h: 300 }, spoiler)),
      message('says', { msgtype: 'm.text', body: 'And' }),
      message('plain', pictureContent('plain', { w: 400, h: 300 })),
      message('short', { ...film('short', { duration: 1000 }), ...spoiler })
    );
    const chip = (name, label) =>
      rowOf(view, name).getByRole('button', { name: label, exact: true });
    await chip('secret', 'Spoiler').waitFor();
    await chip('secret', 'Spoiler').hover();
    await view.over.getByText('The end of the film').waitFor();
    await page.waitForTimeout(200);
    assert.equal(server.asked.includes('short'), false, 'no film plays under its cover');
    const before = await heights(view, ['secret', 'plain', 'short']);
    await chip('secret', 'Spoiler').click();
    await chip('secret', 'Spoiler').waitFor({ state: 'detached' });
    // Uncovered it can be covered again, and a plain one hidden.
    await view.timeline.getByTitle('secret.png').hover();
    await chip('secret', 'Re-hide').click();
    await chip('secret', 'Spoiler').waitFor();
    await view.timeline.getByTitle('plain.png').hover();
    await chip('plain', 'Hide').click();
    await chip('plain', 'Hidden').click();
    await chip('plain', 'Hidden').waitFor({ state: 'detached' });
    await chip('short', 'Spoiler').click();
    await rowOf(view, 'short').locator('video').waitFor();
    assert.deepEqual(await heights(view, ['secret', 'plain', 'short']), before);
  });

  check('pictures sent one after another share a row', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const names = ['one', 'two', 'three', 'four'];
    const release = names.map((name) => {
      server.has(name, picture(400, 300));
      return server.holds(name);
    });
    await say(view, ...names.map((name) => message(name, pictureContent(name, { w: 4, h: 3 }))));
    const group = view.timeline.getByTestId('image-group');
    await eventually(() => group.locator('[data-image-tile]').count(), 4);
    const { height } = await rowOf(view, 'one').boundingBox();
    release.forEach((go) => go());
    await eventually(async () => (await shownPictures(view)).length >= 3, true);
    assert.equal((await rowOf(view, 'one').boundingBox()).height, height);
    const tops = await group
      .locator('[data-image-tile]')
      .evaluateAll((all) => all.map((one) => Math.round(one.getBoundingClientRect().top)));
    assert.equal(new Set(tops).size, 1, 'side by side');
  });

  const EIGHT = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  /** Has eight pictures sent one after another, and waits until they stand in a group. */
  const eightInAGroup = async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    EIGHT.concat('nine').forEach((name) => server.has(name, picture(400, 300)));
    const sent = (name) => message(name, pictureContent(name, { w: 400, h: 300 }));
    await say(view, ...EIGHT.map(sent));
    const group = view.timeline.getByTestId('image-group');
    await eventually(() => group.locator('[data-image-tile]').count(), 8);
    return { group, sent };
  };

  check('a row of pictures is leafed through with its arrows', { at }, async (view) => {
    const { group, sent } = await eightInAGroup(view);
    const forward = group.getByRole('button', { name: 'Scroll Forward' });
    const back = group.getByRole('button', { name: 'Scroll Back' });
    const arrows = async () => [await back.count(), await forward.count()];
    /** Which tiles are in the group's own window, whole or in part. */
    const inWindow = () =>
      group.evaluate((all) => {
        const { left, right } = all.getBoundingClientRect();
        return [...all.querySelectorAll('[data-image-tile]')].flatMap((one, index) => {
          const box = one.getBoundingClientRect();
          return box.right > left + 1 && box.left < right - 1 ? index : [];
        });
      });
    await eventually(arrows, [0, 1]);
    const first = await inWindow();
    assert.equal(first[0], 0);
    await forward.click();
    await eventually(arrows, [1, 1]);
    // It goes on by less than what is seen: something of it stays.
    await eventually(async () => (await inWindow())[0] > 0, true);
    await view.page.waitForTimeout(600);
    const second = await inWindow();
    assert.ok(first.includes(second[0]), `${first} and then ${second}`);
    await eventually(async () => {
      // It can go as it is pressed: the end is reached then.
      if ((await forward.count()) > 0)
        await forward.click({ timeout: 1_000 }).catch(() => undefined);
      return (await inWindow()).at(-1);
    }, 7);
    await eventually(arrows, [1, 0]);
    // Another one joins it, and what one looks at stays where it is.
    const seen = await inWindow();
    await say(view, sent('nine'));
    await eventually(() => group.locator('[data-image-tile]').count(), 9);
    await eventually(arrows, [1, 1]);
    assert.deepEqual(await inWindow(), seen);
    await eventually(async () => {
      // It can go as it is pressed: the end is reached then.
      if ((await back.count()) > 0) await back.click({ timeout: 1_000 }).catch(() => undefined);
      return (await inWindow())[0];
    }, 0);
    await eventually(arrows, [0, 1]);
  });

  const wrapped = {
    at,
    settings: { compactImageAttachmentMessages: true, wrapCompactImageAttachmentMessages: true },
  };
  check('in lines they are all in sight, without arrows', wrapped, async (view) => {
    const { group } = await eightInAGroup(view);
    const outside = await group.evaluate((all) => {
      const { left, right } = all.getBoundingClientRect();
      return [...all.querySelectorAll('[data-image-tile]')].filter((one) => {
        const box = one.getBoundingClientRect();
        return box.left < left - 1 || box.right > right + 1;
      }).length;
    });
    assert.equal(outside, 0);
    assert.equal(await group.getByRole('button', { name: /^Scroll / }).count(), 0);
  });

  check('a text file has its name above it and its lines numbered', { at }, async (view) => {
    const { over } = view;
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const long = `${'A very long name '.repeat(20)}.txt`;
    const lines = (count) => Array.from({ length: count }, (_, index) => `Tide ${index + 1}`);
    server.has('few', Buffer.from(lines(9).join('\n')), 'text/plain');
    server.has('many', Buffer.from(lines(1200).join('\n')), 'text/plain');
    const file = (name, body) =>
      message(name, {
        msgtype: 'm.file',
        body,
        url: mxc(name),
        info: { mimetype: 'text/plain', size: 34 },
      });
    await say(view, file('few', 'few.txt'), file('many', long));
    const text = over.locator('pre');
    /** The room at the left of the text, in which the numbers stand. */
    const gutter = () => text.evaluate((one) => parseFloat(getComputedStyle(one).paddingLeft));
    await rowOf(view, 'few').getByRole('button', { name: 'Open File' }).click();
    await over.locator('header').getByText('few.txt', { exact: true }).waitFor();
    const narrow = await gutter();
    await over.getByRole('button', { name: 'Close', exact: true }).click();
    await text.waitFor({ state: 'detached' });
    await rowOf(view, 'many').getByRole('button', { name: 'Open File' }).click();
    await over.locator('header').getByText(long.trim(), { exact: true }).waitFor();
    assert.ok((await gutter()) > narrow + 5, 'more room for longer numbers');
    // Whatever the name, the button beside it stays in the window.
    await view.sees(over.getByRole('button', { name: 'Copy All', exact: true }));
    await view.sees(over.getByRole('button', { name: 'Close', exact: true }));
  });

  check('a text file is read in the app', { at }, async (view) => {
    const { over } = view;
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    server.has('notes', Buffer.from('Low tide at six.\n<b>No picture</b>'), 'text/plain');
    const file = (name) =>
      message(name, {
        msgtype: 'm.file',
        body: `${name}.txt`,
        url: mxc(name),
        info: { mimetype: 'text/plain', size: 34 },
      });
    await say(view, file('notes'), file('lost'));
    const open = (name) => rowOf(view, name).getByRole('button', { name: 'Open File' });
    await open('notes').click();
    await over.getByText('Low tide at six.').waitFor();
    await over.getByText('<b>No picture</b>').waitFor();
    await Promise.all([
      over.getByRole('button', { name: 'Copied', exact: true }).waitFor(),
      over.getByRole('button', { name: 'Copy All', exact: true }).click(),
    ]);
    await view.copies('Low tide at six.\n<b>No picture</b>');
    // Said for a moment, and not where the browser refuses to copy.
    await over.getByRole('button', { name: 'Copy All', exact: true }).waitFor();
    await view.page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('Refused'));
      document.execCommand = () => false;
    });
    await over.getByRole('button', { name: 'Copy All', exact: true }).click();
    await view.page.getByText('Could not copy the text.').first().waitFor();
    assert.equal(await over.getByRole('button', { name: 'Copied', exact: true }).count(), 0);
    await view.page.keyboard.press('Escape');
    await over.getByText('Low tide at six.').waitFor({ state: 'detached' });
    // The focus goes back to what opened it, and only then on to the next button.
    const hasFocus = (button) => button.evaluate((one) => one === document.activeElement);
    await eventually(() => hasFocus(open('notes')), true);
    // Why nothing opened stands there whatever the pointer does, and a screen reader says it.
    await open('lost').press('Enter');
    const why = rowOf(view, 'lost').getByRole('status').getByText('Couldn’t load the file.');
    await why.waitFor();
    server.has('lost', Buffer.from('Found again.'), 'text/plain');
    // The button still has the focus: the same key tries again.
    await view.page.keyboard.press('Enter');
    await over.getByText('Found again.').waitFor();
    await why.waitFor({ state: 'detached' });
  });
});
