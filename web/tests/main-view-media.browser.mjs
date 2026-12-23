// Pictures, films and files in messages, in the whole app on the mock backend:
// what a person sees before, while and after they load, and what they can do
// when one does not. The files are made in `support/mediaFiles.mjs`, which
// also plays the homeserver that has them.

import assert from 'node:assert/strict';
import { mainViewSuite } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  mxc,
  picture,
  pictureContent,
  rowOf,
  say,
} from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
/** A window that shows many messages at once. */
const tall = { viewport: { width: 1280, height: 4200 } };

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
});
