// Sound and films in messages, played in the whole app on the mock backend:
// what a person sees and does from Play to the end, and when a file cannot be
// played. The sound is the page's own player's, which the checks read as the
// ears would. The files are made in `support/mediaFiles.mjs`.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  mxc,
  recordedFilm,
  rowOf,
  say,
  sealed,
  sound,
} from './support/mediaFiles.mjs';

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
    position: row.getByRole('slider', { name: 'Playback position' }),
    /** Where it is and how long it is, as written: "0:01 / 0:04". */
    time: async () => {
      const text = await row.innerText();
      return /[\d-]+:[\d-]+ \/ [\d-]+:[\d-]+/.exec(text)?.[0];
    },
  };
};

await mainViewSuite((check) => {
  check('a sound from Play to its end, and its volume', { at, sound: true }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    const hidden = sealed(sound(2), mxc('hidden'));
    server.has('hidden', hidden.bytes, 'application/octet-stream');
    const { body, ...rest } = audio('hidden', { duration: 2000 });
    const content = { ...body.content, url: undefined, file: hidden.file };
    await say(view, { ...rest, body: { ...body, content } });
    const { row, play, pause, position, time } = player(view, 'hidden');
    assert.equal(await time(), '0:00 / 0:02');
    assert.deepEqual(server.asked, [], 'nothing is loaded before Play');
    const { height } = await row.boundingBox();
    await play.click();
    await pause.click();
    await play.waitFor();
    await play.click();
    await pause.waitFor();
    // At its end it can be played again.
    await play.waitFor();
    await eventually(time, '0:02 / 0:02');
    await play.click();
    await pause.waitFor();
    await eventually(time, '0:01 / 0:02');
    assert.deepEqual(server.asked, ['hidden'], 'loaded once');
    assert.equal((await row.boundingBox()).height, height);

    const mute = row.getByRole('button', { name: 'Mute', exact: true });
    await mute.click();
    await eventually(() => mute.getAttribute('aria-pressed'), 'true');
    await mute.click();
    await eventually(() => mute.getAttribute('aria-pressed'), 'false');
    const volume = row.getByRole('slider', { name: 'Volume' });
    assert.equal(await volume.getAttribute('aria-valuenow'), '1');
    await volume.focus();
    await page.keyboard.press('ArrowLeft');
    await eventually(() => volume.getAttribute('aria-valuenow'), '0.9');
    assert.equal(await position.getAttribute('aria-valuemax'), '2');
  });

  check('a sound ends when one leaves its room', { at, sound: true }, async (view) => {
    const { page } = view;
    await page.addInitScript(() => {
      const players = new Set();
      const { play } = HTMLMediaElement.prototype;
      HTMLMediaElement.prototype.play = function played() {
        players.add(this);
        return play.call(this);
      };
      Object.assign(window, { heard: () => [...players].some((one) => !one.paused) });
    });
    await page.reload();
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('long', sound(30), 'audio/wav');
    await say(view, audio('long', { duration: 30_000 }));
    const { play, pause, time } = player(view, 'long');
    await play.click();
    await pause.click();
    await play.click();
    await pause.waitFor();
    const heard = () => page.evaluate('heard()');
    assert.equal(await heard(), true);
    await view.openRoom('Trail Notes');
    await eventually(heard, false);
    await view.openRoom('Harbor Plans');
    await play.waitFor();
    assert.equal(await time(), '0:00 / 0:30', 'from the beginning');
  });

  check(
    'a sound that cannot be played says so and can be tried again',
    { at, sound: true },
    async (view) => {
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
        // A pointer that rests where Play was is told of no other button.
        await page.mouse.move(5, 5);
        await retry.hover();
        await view.over.getByText('Couldn’t load the audio.').waitFor();
        // Still broken: the same again.
        await retry.click();
        await retry.waitFor();

        server.has(name, sound(4), 'audio/wav');
        await retry.click();
        await pause.waitFor();
        await eventually(time, '0:01 / 0:04');
        await pause.click();
      }
    }
  );

  check('a film that cannot be played says so and can be tried again', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    const recorded = recordedFilm();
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

  check('a sound starts where its slider was put before', { at, sound: true }, async (view) => {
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

  check('the sliders of a sound, by pointer and by keys', { at, sound: true }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('tone', sound(9), 'audio/wav');
    const release = server.holds('tone');
    await say(view, audio('tone', { duration: 9000 }));
    const { row, play, pause, position, time } = player(view, 'tone');
    const volume = row.getByRole('slider', { name: 'Volume' });
    const now = (slider) => slider.getAttribute('aria-valuenow');
    /** Presses a slider at a part of its width. */
    const press = async (slider, part) => {
      const { x, y, width, height } = await slider.boundingBox();
      // Half of the thumb reaches over each end.
      await page.mouse.click(x + 6 + (width - 12) * part, y + height / 2);
    };
    // A whole second, a whole tenth.
    await press(position, 0.52);
    assert.equal(await time(), '0:05 / 0:09');
    await press(volume, 0.33);
    await eventually(() => now(volume), '0.3');
    for (const [key, value] of [
      ['ArrowDown', '0.2'],
      ['ArrowRight', '0.3'],
      ['PageDown', '0'],
      ['PageUp', '1'],
      ['ArrowLeft', '0.9'],
    ]) {
      await volume.press(key);
      await eventually(() => now(volume), value, key);
    }
    // Muted, it can be made quieter and stays muted.
    const mute = row.getByRole('button', { name: 'Mute', exact: true });
    await mute.click();
    await volume.press('ArrowLeft');
    await eventually(() => now(volume), '0.8');
    assert.equal(await mute.getAttribute('aria-pressed'), 'true');

    await play.click();
    await eventually(() => play.isDisabled(), true, 'while it is on its way');
    release();
    await pause.waitFor();
    await eventually(time, '0:06 / 0:09');
    // A slider takes no words: they go where messages are written.
    await position.focus();
    await page.keyboard.type('kept');
    await eventually(() => view.composer.innerText(), 'kept');
  });

  check(
    'the keyboard finds the volume where the card cuts it off',
    { at, phone: true, settings: { messageLayout: 1 } },
    async (view) => {
      await view.message(TIDES).waitFor();
      await say(view, audio('narrow', { duration: 65_000 }));
      const { row } = player(view, 'narrow');
      const volume = row.getByRole('slider', { name: 'Volume' });
      /** How much of the end of the slider, where its thumb is, the card cuts off. */
      const cut = () =>
        volume.evaluate((slider) => {
          let card = slider.parentElement;
          while (card && window.getComputedStyle(card).overflowX === 'visible')
            card = card.parentElement;
          const end = card?.getBoundingClientRect().right ?? 0;
          return slider.getBoundingClientRect().right - end;
        });
      assert.ok((await cut()) > 0);
      await row.getByRole('button', { name: 'Mute', exact: true }).focus();
      await view.page.keyboard.press('Tab');
      await eventually(() => volume.evaluate((one) => one === document.activeElement), true);
      await eventually(async () => (await cut()) <= 1, true, 'the thumb is in sight');
    }
  );

  check(
    'one sound or film stops the other, but not a muted one',
    { at, sound: true },
    async (view) => {
      const { page } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      const recorded = recordedFilm(2);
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
    }
  );

  check('a recording that does not say how long it is', { at, sound: true }, async (view) => {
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
