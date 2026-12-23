// Sound and films in messages, played in the whole app on the mock backend:
// what a person sees and does from Play to the end, and when a file cannot be
// played. The sound is the page's own player's, which the checks read as the
// ears would. The files are made in `support/mediaFiles.mjs`.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, message, mxc, recording, rowOf, say, sound } from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

const audio = (name, info = {}) =>
  message(name, {
    msgtype: 'm.audio',
    body: `${name}.wav`,
    url: mxc(name),
    info: { mimetype: 'audio/wav', ...info },
  });

const film = (name, info = {}) =>
  message(name, {
    msgtype: 'm.video',
    body: `${name}.webm`,
    url: mxc(name),
    info: { mimetype: 'video/webm', w: 320, h: 180, size: 20_000, ...info },
  });

/** A sound's row, with what a person finds in it. */
const player = (view, name) => {
  const row = rowOf(view, name);
  const button = (label) => row.getByRole('button', { name: label, exact: true });
  return {
    row,
    play: button('Play'),
    pause: button('Pause'),
    retry: button('Retry'),
    position: row.getByRole('slider', { name: 'Position' }),
    /** Where it is and how long it is, as written: "0:01 / 0:04". */
    time: async () => {
      const text = await row.innerText();
      return /[\d-]+:[\d-]+ \/ [\d-]+:[\d-]+/.exec(text)?.[0];
    },
  };
};

await mainViewSuite((check) => {
  check('a sound that cannot be played says so and can be tried again', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('broken', Buffer.from('This is no sound.'), 'audio/wav');
    await say(view, audio('broken', { duration: 4000 }), audio('gone', { duration: 4000 }));
    for (const name of ['broken', 'gone']) {
      const { play, pause, retry, row, time } = player(view, name);
      const { height } = await row.boundingBox();
      await play.click();
      await retry.waitFor();
      assert.equal(await play.count(), 0, `${name}: it does not look as if nothing had happened`);
      assert.equal((await row.boundingBox()).height, height, `${name}: the row keeps its height`);
      await retry.hover();
      await view.over.getByText('Failed to load audio!').waitFor();
      // Still broken: the same again.
      await retry.click();
      await retry.waitFor();

      server.has(name, sound(4), 'audio/wav');
      await retry.click();
      await pause.waitFor();
      await eventually(time, '0:01 / 0:04');
      await pause.click();
    }
  });

  check('a film that cannot be played says so and can be tried again', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    const recorded = await recording(page);
    server.has('broken', Buffer.from('This is no film.'), 'video/webm');
    server.has('itself', Buffer.from('This is no film.'), 'video/webm');
    await say(
      view,
      film('broken', { duration: 60_000 }),
      film('gone', { duration: 60_000 }),
      film('itself', { duration: 1000 })
    );
    for (const name of ['broken', 'gone', 'itself']) {
      const row = rowOf(view, name);
      const retry = row.getByRole('button', { name: 'Retry', exact: true });
      const video = row.locator('video');
      const { height } = await row.boundingBox();
      // The short one started by itself.
      if (name !== 'itself') await row.getByRole('button', { name: 'Watch', exact: true }).click();
      await retry.waitFor();
      assert.equal(await video.count(), 0, `${name}: no empty player`);
      await retry.click();
      await retry.waitFor();
      server.has(name, recorded, 'video/webm');
      await retry.click();
      await eventually(() => video.evaluateAll((all) => all.map((one) => !one.paused)), [true]);
      assert.equal(await retry.count(), 0);
      assert.equal((await row.boundingBox()).height, height, `${name}: the row keeps its height`);
    }
  });

  check('a sound starts where its slider was put before', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('tone', sound(9), 'audio/wav');
    await say(view, audio('tone', { duration: 9000 }));
    const { play, pause, position, time } = player(view, 'tone');
    assert.equal(await time(), '0:00 / 0:09');
    await position.focus();
    for (let press = 0; press < 5; press += 1) await page.keyboard.press('ArrowRight');
    assert.equal(await time(), '0:05 / 0:09');
    assert.equal(await position.getAttribute('aria-valuenow'), '5');
    assert.deepEqual(server.asked, [], 'moving it loads nothing');
    await play.click();
    await pause.waitFor();
    await eventually(time, '0:06 / 0:09');
    // Put back while it plays: it plays on from there.
    await position.focus();
    await page.keyboard.press('PageDown');
    await eventually(time, '0:00 / 0:09');
    await eventually(time, '0:01 / 0:09');
  });

  check('one sound or film stops the other, but not a muted one', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    const recorded = await recording(page, { seconds: 2 });
    ['one', 'two'].forEach((name) => server.has(name, sound(30), 'audio/wav'));
    ['asked', 'itself'].forEach((name) => server.has(name, recorded, 'video/webm'));
    // A short film plays by itself, muted, over and over.
    await say(
      view,
      audio('one', { duration: 30_000 }),
      audio('two', { duration: 30_000 }),
      film('asked', { duration: 60_000 }),
      film('itself', { duration: 2000 })
    );
    const one = player(view, 'one');
    const two = player(view, 'two');
    const playing = (name) =>
      rowOf(view, name)
        .locator('video')
        .evaluateAll((all) => all.map((video) => !video.paused));
    await eventually(() => playing('itself'), [true]);
    await one.play.click();
    await one.pause.waitFor();
    await two.play.click();
    await two.pause.waitFor();
    await one.play.waitFor();
    await rowOf(view, 'asked').getByRole('button', { name: 'Watch', exact: true }).click();
    await eventually(() => playing('asked'), [true]);
    await two.play.waitFor();
    await one.play.click();
    await one.pause.waitFor();
    assert.deepEqual(await playing('asked'), [false]);
    assert.deepEqual(await playing('itself'), [true], 'nobody hears it');
    // Its sound turned on, it is heard.
    await rowOf(view, 'itself')
      .locator('video')
      .evaluate((video) => {
        // eslint-disable-next-line no-param-reassign
        video.muted = false;
      });
    await one.play.waitFor();
    assert.deepEqual(await playing('itself'), [true]);
  });

  check('a recording that does not say how long it is', { at }, async (view) => {
    const { page } = view;
    // Browsers read the length of a recording as endless while they play it.
    await page.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', { get: () => Infinity });
    });
    await page.reload();
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('told', sound(3), 'audio/wav');
    server.has('untold', sound(3), 'audio/wav');
    await say(view, audio('told', { duration: 3000 }), audio('untold'));
    const told = player(view, 'told');
    await told.play.click();
    await eventually(told.time, '0:01 / 0:03');
    assert.equal(await told.position.getAttribute('aria-valuemax'), '3');
    await told.pause.click();
    const untold = player(view, 'untold');
    await untold.play.click();
    await eventually(untold.time, '0:01 / 0:01');
    await untold.play.waitFor();
    assert.equal(await untold.time(), '0:03 / 0:03');
  });
});
