// Pictures, films and files in messages, in the whole app on the mock backend:
// what a person sees before, while and after they load, and what they can do
// when one does not. The files are made in `support/mediaFiles.mjs`, which
// also plays the homeserver that has them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

  check('the end of a file name shows, however long it is', { at }, async (view) => {
    await view.message(TIDES).waitFor();
    const file = (name, body) =>
      message(name, {
        msgtype: 'm.file',
        body,
        url: mxc(name),
        info: { mimetype: 'application/pdf', size: 1000 },
      });
    const long = `Harbor plans.pdf ${'and pier plans '.repeat(12)}2024.txt`;
    await say(
      view,
      file('long', long),
      file('blank', `Harbor plans.pdf${' \u2003'.repeat(90)}.txt`),
      file('short', 'Harbor plans.pdf')
    );
    const row = rowOf(view, 'long');
    const part = await row.getByText('.txt', { exact: true }).boundingBox();
    const below = await row.getByRole('button', { name: /^Download/ }).boundingBox();
    assert.ok(part.width > 10 && part.x + part.width <= below.x + below.width + 1);
    assert.equal(await rowOf(view, 'short').getByText('.pdf', { exact: true }).count(), 0);
    const kind = (name, ending) => rowOf(view, name).getByText(ending, { exact: true }).waitFor();
    await Promise.all([kind('long', 'txt'), kind('blank', 'txt'), kind('short', 'pdf')]);
    await rowOf(view, 'blank').getByText('Harbor plans.pdf .txt', { exact: true }).waitFor();
  });

  check('a file name stands as it is written, in any script', { at }, async (view) => {
    await view.message(TIDES).waitFor();
    // Each is long and has room: letters from the right, joined ones, accents
    // beside their letters, and an emoji of several parts.
    const names = {
      hebrew: 'תוכנית הנמל והמזח לשנה הבאה 24.pdf',
      arabic: 'خطة الميناء والرصيف للسنة القادمة.pdf',
      accents: 'Photos des fe\u0302tes d’e\u0301te\u0301 au port.pdf',
      family: 'Harbor plans of us all 👩‍👩‍👧‍👦 .pdf',
      version: 'Release notes for the harbor 2.0',
    };
    const written = (name, body) =>
      message(name, {
        msgtype: 'm.file',
        body,
        url: mxc(name),
        info: { mimetype: 'application/pdf', size: 1000 },
      });
    const cut = `${names.hebrew.slice(0, -4)} ${names.hebrew}`;
    await say(
      view,
      ...Object.entries(names).map(([name, body]) => written(name, body)),
      written('cut', cut)
    );
    for (const [name, body] of Object.entries(names)) {
      const line = rowOf(view, name).getByText(body, { exact: true });
      // One text, all of it in sight, where the browser puts each letter.
      const [pieces, needs, has] = await line.evaluate((one) => [
        one.childNodes.length,
        one.scrollWidth,
        one.clientWidth,
      ]);
      assert.equal(pieces, 1, name);
      assert.ok(needs <= has, `${name}: ${needs} in ${has}`);
      assert.equal(await line.evaluate((one) => one.parentElement.textContent), body, name);
      await rowOf(view, name).getByText('pdf', { exact: true }).waitFor();
    }
    // One without room keeps its text, and its ending stands after it.
    const row = rowOf(view, 'cut');
    const [text, ending] = await Promise.all([
      row.getByText(cut, { exact: true }).boundingBox(),
      row.getByText('.pdf', { exact: true }).boundingBox(),
    ]);
    assert.ok(ending.x >= text.x + text.width - 1);
    // What is copied is the name, once.
    const copied = await row.getByText(cut, { exact: true }).evaluate((one) => {
      window.getSelection().selectAllChildren(one.parentElement);
      return window.getSelection().toString().trim();
    });
    assert.equal(copied, cut);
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
      /** Whether what is seen there never stays the same for a second. */
      const moves = async (seen) => {
        let last = await seen.screenshot();
        let same = 0;
        for (let look = 0; look < 40; look += 1) {
          // Not in step with the picture, which begins again every 300 ms.
          await page.waitForTimeout(50 + ((look * 70) % 280));
          const now = await seen.screenshot();
          same = now.equals(last) ? same + 1 : 0;
          if (same === 10) return false;
          last = now;
        }
        return true;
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

  check('a very large film waits to be asked for, however short it is', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('large', recordedFilm(), 'video/webm');
    // The page sees an answer that says it is this long.
    await page.evaluate(() => {
      const real = window.fetch.bind(window);
      window.fetch = async (...asked) => {
        const answer = await real(...asked);
        if (!/\/large(\?|$)/.test(answer.url)) return answer;
        const headers = new Headers(answer.headers);
        headers.set('Content-Length', String(65 * 1024 * 1024));
        return new Response(answer.body, { status: answer.status, headers });
      };
    });
    await say(view, message('large', film('large', { duration: 1000 })));
    const row = rowOf(view, 'large');
    await row.getByRole('button', { name: 'Watch', exact: true }).click();
    await eventually(
      () => row.locator('video').evaluateAll((all) => all.map((one) => [one.paused, one.muted])),
      [[false, false]],
      'with its sound, as another one that waited'
    );
    assert.deepEqual(server.asked, ['large', 'large']);

    // One whose message says so is not asked for before.
    server.has('said', recordedFilm(), 'video/webm');
    await say(view, message('said', film('said', { duration: 1000, size: 65 * 1024 * 1024 })));
    const said = rowOf(view, 'said');
    const watch = said.getByRole('button', { name: 'Watch', exact: true });
    await watch.waitFor();
    await page.waitForTimeout(200);
    assert.deepEqual(server.asked, ['large', 'large']);
    await watch.click();
    await eventually(
      () => said.locator('video').evaluateAll((all) => all.map((one) => [one.paused, one.muted])),
      [[false, false]]
    );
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
    // Why nothing opened stands there whatever the pointer does, and a screen reader says it.
    await open('lost').press('Enter');
    const why = rowOf(view, 'lost').getByRole('status').getByText('Failed to load file!');
    await why.waitFor();
    server.has('lost', Buffer.from('Found again.'), 'text/plain');
    // The button still has the focus: the same key tries again.
    await view.page.keyboard.press('Enter');
    await over.getByText('Found again.').waitFor();
    await why.waitFor({ state: 'detached' });
  });
});
