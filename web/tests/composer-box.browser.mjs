// What stands around the text of the message box, in the whole app on the
// mock backend: its buttons, the message that is answered, the emoji board,
// what the room is told while one writes, words that come from elsewhere, and
// what becomes of a picture on its way to the board.
import assert from 'node:assert/strict';
import {
  ATTIC,
  HARBOR,
  TRAIL,
  composerSuite,
  eventually,
  inHarbor,
  picture,
  words,
} from './support/composer.mjs';
import { PLACED_FILM, PLACED_PHOTO, tells } from './support/placedPicture.mjs';

const ADA = '@ada:example.org';
const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';

/** The message box with all that stands on it and around it. */
const around = (view) => view.page.locator('[data-room-composer]');
/** Everything the box says beside its own text, line by line. */
const says = async (view) =>
  (await around(view).innerText())
    .split('\n')
    .map((line) => line.replaceAll('\uFEFF', '').trim())
    .filter((line) => line !== '');
/** The buttons of the box from left to right, those that are off with a mark. */
const buttons = (view) =>
  around(view).evaluate((box) =>
    Array.from(box.querySelectorAll('button[aria-label]'), (one) => {
      const off = one.disabled || one.getAttribute('aria-disabled') === 'true';
      return `${one.getAttribute('aria-label')}${off ? ' (off)' : ''}`;
    })
  );
const writes = (composer) => composer.box.evaluate((box) => box === document.activeElement);
/** The search field of the emoji board that is open over the page. */
const search = (view) => view.over.getByPlaceholder('Search');
const told = async (view) =>
  (await view.asked('room.setTyping')).map(({ roomId, typing }) => [roomId, typing]);

/** A picture that no format makes small: about three bytes a pixel. */
const noise = (name, seed = 13) =>
  picture(name, 700, 500, (x, y) => {
    const mixed = Math.imul(x * 7919 + y * 104729 + seed, 2654435761) >>> 0;
    const light = Math.imul(mixed ^ (mixed >>> 15), 2246822519) >>> 24;
    return [light, light, light];
  });
const ASKING = {
  settings: {
    imageCompression: {
      categories: { lossless: { enabled: true, askAboveMib: 0.05, autoAboveMib: null } },
    },
  },
};
const question = (view) => view.over.getByText('Compress this image?');
/** From now on this device cannot draw a picture anew. */
const breakCompressing = (page) =>
  page.evaluate(() => {
    window.createImageBitmap = async () => {
      throw new Error('No room for it');
    };
  });

composerSuite((check) => {
  check('the box has the buttons it has room for', {}, async (composer, view) => {
    const { page } = composer;
    await composer.open('Attic');
    const wide = ['Attach', 'Poll', 'Formatting', 'Stickers', 'Emoji', 'Send'];
    assert.deepEqual(await buttons(view), wide);
    // Without the width of a computer, polls are in the sheet of Attach.
    await page.setViewportSize({ width: 700, height: 800 });
    await eventually(() => buttons(view), ['Attach', 'Formatting', 'Stickers', 'Emoji', 'Send']);
    // On a phone, stickers are a tab of the emoji board.
    await page.setViewportSize({ width: 390, height: 800 });
    await eventually(() => buttons(view), ['Attach', 'Formatting', 'Emoji', 'Send']);
    await page.setViewportSize({ width: 1280, height: 800 });
    await eventually(() => buttons(view), wide);
  });

  check('no poll is offered where one may not start one', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.box.click();
    await composer.keys.type('/poll');
    await composer.keys.press('Tab');
    await composer.keys.type('Which day?');
    await view.world(
      'change',
      ATTIC,
      {},
      {
        powerLevels: {
          users: { [ADA]: 100 },
          users_default: 0,
          events_default: 0,
          state_default: 50,
          events: { 'org.matrix.msc3381.poll.start': 100, 'm.poll.start': 100 },
        },
        ownPowerLevel: 0,
      }
    );
    await eventually(async () => (await buttons(view)).includes('Poll'), false);
    // Refused before anything leaves: the words and the file stay.
    await composer.keys.press('Enter');
    await view.page.getByText('You are not allowed to start a poll in this room.').waitFor();
    await composer.has('a.txt');
    assert.match(await composer.written(), /Which day\?/);
    assert.deepEqual(await composer.went(), []);
  });

  check('the buttons leave the writing where it is', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.write('On my way');
    await view.button('Formatting').click();
    await view.button('Bold').waitFor();
    assert.equal(await view.button('Formatting').getAttribute('aria-expanded'), 'true');
    assert.ok(await writes(composer), 'after Formatting');
    await view.button('Formatting').click();
    await view.button('Bold').waitFor({ state: 'detached' });
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    assert.ok(await writes(composer), 'after Attach');
    await around(view).getByRole('button', { name: 'Send' }).last().click();
    await composer.sent([ATTIC, 'a.txt']);
    assert.ok(await writes(composer), 'after Send');
    await composer.keys.type('Next');
    await composer.holds('Next');
  });

  check('it says which message is answered', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press(TIDES, 'Reply');
    await view.button('Cancel reply').waitFor();
    assert.deepEqual((await says(view)).slice(0, 2), ['Ada Quill', TIDES]);
    await eventually(() => writes(composer), true, 'one writes at once');
    // Another one takes its place, and the words stay.
    await composer.write('Both');
    await view.press('Two berths need planks', 'Reply');
    await eventually(
      async () => (await says(view)).slice(0, 2),
      ['Bram Tenfold', 'Two berths need planks']
    );
    await composer.holds('Both');
    assert.equal(await view.button('Cancel reply').count(), 1);
    // One for a thread says so.
    await view.act(TIDES, 'Reply in Thread');
    await eventually(async () => (await says(view)).slice(0, 3), ['Thread', 'Ada Quill', TIDES]);
    await view.button('Cancel reply').click();
    await view.button('Cancel reply').waitFor({ state: 'detached' });
    await composer.holds('Both');
    await composer.send();
    await composer.sent([HARBOR, 'Both']);
    const [plain] = await view.asked('timeline.send');
    assert.equal(plain.replyTo, undefined);
    assert.deepEqual(plain.focus, { t: 'live' });
    assert.deepEqual(plain.content, { msgtype: 'm.text', body: 'Both', 'm.mentions': {} });
  });

  check('a reply mentions whom it answers, but never oneself', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press(TIDES, 'Reply');
    await view.button('Cancel reply').waitFor();
    await composer.write('Fine');
    await composer.send();
    await eventually(async () => (await view.asked('timeline.send')).length, 1);
    await view.press(PIER, 'Reply');
    await view.button('Cancel reply').waitFor();
    await composer.write('Or later');
    await composer.send();
    await eventually(async () => (await view.asked('timeline.send')).length, 2);
    const sent = (await view.asked('timeline.send')).map(({ content, replyTo }) => ({
      replyTo,
      ...content,
    }));
    const text = { msgtype: 'm.text', format: 'org.matrix.custom.html' };
    assert.deepEqual(sent, [
      {
        ...text,
        replyTo: '$tides',
        body: 'Fine',
        formatted_body: 'Fine',
        'm.mentions': { user_ids: [ADA] },
      },
      {
        ...text,
        replyTo: '$pier',
        body: 'Or later',
        formatted_body: 'Or later',
        'm.mentions': {},
      },
    ]);
  });

  check('nothing shows of someone who is ignored since', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press(TIDES, 'Reply');
    await view.button('Cancel reply').waitFor();
    await view.world('setAccountData', 'm.ignored_user_list', { ignored_users: { [ADA]: {} } });
    await eventually(async () => (await says(view)).slice(0, 2), ['Reply', 'Message unavailable']);
  });

  check(
    'a spoiler in the message that is answered is covered',
    inHarbor,
    async (composer, view) => {
      await composer.open('Harbor Plans');
      await view.world('push', HARBOR, {
        id: '$ending',
        sender: ADA,
        body: {
          t: 'message',
          eventType: 'm.room.message',
          content: {
            msgtype: 'm.text',
            body: 'It ends well',
            format: 'org.matrix.custom.html',
            formatted_body: 'It ends <span data-mx-spoiler>well</span>',
          },
        },
      });
      await view.timeline.getByText('It ends').last().hover();
      const reply = view.timeline.getByRole('button', { name: 'Reply', exact: true });
      await reply.last().click();
      await view.button('Cancel reply').waitFor();
      // Its place is told of, and what is in it cannot be read.
      await around(view).getByRole('img', { name: 'Spoiler', exact: true }).waitFor();
      const shown = await around(view).innerText();
      assert.match(shown, /It ends/);
      assert.doesNotMatch(shown, /well/);
    }
  );

  check('the room hears that one writes, and stops', {}, async (composer, view) => {
    await composer.open('Attic');
    assert.deepEqual(await told(view), []);
    await composer.write('Hold on');
    await eventually(() => told(view), [[ATTIC, true]]);
    await composer.send();
    await eventually(
      () => told(view),
      [
        [ATTIC, true],
        [ATTIC, false],
      ]
    );
    // Taken back letter by letter it ends as well.
    await composer.write('ab');
    await eventually(async () => (await told(view)).length, 3);
    await composer.keys.press('Backspace');
    await composer.keys.press('Backspace');
    await eventually(
      async () => (await told(view)).slice(2),
      [
        [ATTIC, true],
        [ATTIC, false],
      ]
    );
    // Its key is asked for ahead of the message.
    const asked = await view.asked('room.prepareToEncrypt');
    assert.ok(asked.length > 0 && asked.every(({ roomId }) => roomId === ATTIC));
  });

  check('who writes while the room opens is heard once it is open', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    await view.openRoom('Trail Notes');
    await eventually(() => view.title.innerText(), 'Trail Notes');
    const prepared = async () =>
      (await view.asked('room.prepareToEncrypt')).filter(({ roomId }) => roomId === TRAIL).length;
    await composer.box.focus();
    await composer.keys.insertText('Early');
    await composer.page.waitForTimeout(100);
    assert.deepEqual([await told(view), await prepared()], [[], 0]);
    await view.world('releaseRoom', TRAIL);
    // Without another key.
    await eventually(prepared, 1);
    await eventually(() => told(view), [[TRAIL, true]]);
  });

  check('and has its key asked for with the focus alone', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    await view.openRoom('Trail Notes');
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await composer.box.focus();
    await view.world('releaseRoom', TRAIL);
    await eventually(
      async () => (await view.asked('room.prepareToEncrypt')).some((one) => one.roomId === TRAIL),
      true
    );
    assert.deepEqual(await told(view), []);
  });

  check(
    'unless that is not to be told',
    { settings: { hideActivity: true } },
    async (composer, view) => {
      await composer.open('Attic');
      await composer.write('Unheard');
      await composer.send();
      await composer.sent([ATTIC, 'Unheard']);
      assert.deepEqual(await told(view), []);
    }
  );

  check('an emoji goes where the caret is', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.write('ab');
    await composer.keys.press('ArrowLeft');
    await view.button('Emoji').click();
    await search(view).waitFor();
    const pressed = (name) => around(view).getByLabel(name, { exact: true });
    assert.equal(await pressed('Emoji').getAttribute('aria-pressed'), 'true');
    assert.equal(await pressed('Stickers').getAttribute('aria-pressed'), 'false');
    await composer.keys.type('thumbs up');
    await view.over.getByRole('button', { name: 'thumbs up emoji', exact: true }).first().click();
    await search(view).waitFor({ state: 'detached' });
    await eventually(() => writes(composer), true, 'one writes on');
    await composer.keys.type('!');
    await composer.keys.press('Enter');
    await eventually(
      async () => (await view.asked('timeline.send')).map(({ content }) => content.body),
      ['a👍!b']
    );
  });

  check('Escape closes the board and nothing else', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press(TIDES, 'Reply');
    await view.button('Cancel reply').waitFor();
    await composer.write('Still here');
    await view.button('Stickers').click();
    await search(view).waitFor();
    assert.equal(await view.button('Stickers').getAttribute('aria-pressed'), 'true');
    await composer.keys.press('Escape');
    await search(view).waitFor({ state: 'detached' });
    await eventually(() => writes(composer), true, 'one writes on');
    await composer.holds('Still here');
    assert.equal(await view.button('Cancel reply').count(), 1);
  });

  check('an Escape with nothing to do is not left to the browser', {}, async (composer) => {
    await composer.open('Attic');
    await composer.box.click();
    await composer.page.evaluate(() => {
      const { preventDefault } = Event.prototype;
      Event.prototype.preventDefault = function prevent() {
        if (this instanceof KeyboardEvent && this.type === 'keydown') {
          document.documentElement.dataset.prevented = this.key;
        }
        preventDefault.call(this);
      };
    });
    await composer.keys.press('Escape');
    assert.equal(
      await composer.page.evaluate(() => document.documentElement.dataset.prevented),
      'Escape'
    );
  });

  check(
    'Escape closes a dialog over the board on a phone, then the board',
    { ...inHarbor, phone: true },
    async (composer, view) => {
      const { page } = composer;
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      const field = around(view).getByPlaceholder('Search');
      await around(view).getByLabel('Emoji', { exact: true }).tap();
      await field.waitFor();
      await view.button('Attach').tap();
      await page.getByText('Create poll', { exact: true }).tap();
      const dialog = page.locator('[data-dialog-frame]').filter({ hasText: /poll/i });
      await dialog.waitFor();
      await composer.keys.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await view.sees(field, 'the board stays');
      await composer.keys.press('Escape');
      await field.waitFor({ state: 'detached' });
    }
  );

  check(
    'on a phone the board stands in place of the keyboard',
    { ...inHarbor, phone: true },
    async (composer, view) => {
      const { page } = composer;
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      await composer.box.tap();
      await composer.keys.type('Look ');
      const box = () => around(view).boundingBox();
      const before = await box();
      const board = around(view).locator('[data-emoji-type="emoji"]').first();
      // The line at the bottom of the board can cover its first emoji.
      const field = around(view).getByPlaceholder('Search');
      // The board has a tab of that name too.
      const emoji = around(view).getByLabel('Emoji', { exact: true });
      await emoji.tap();
      await board.waitFor();
      assert.equal(await emoji.getAttribute('aria-pressed'), 'true');
      // Below the box, as high as a keyboard, from edge to edge.
      await eventually(async () => Math.round((await box()).height - before.height), 280);
      // Several go in, one after the other, and the board stays.
      await board.tap();
      await board.tap();
      await eventually(async () => (await composer.written()).length > 'Look '.length, true);
      assert.ok(await view.inSight(field), 'the board stays');
      // The same button closes it, and so does Back.
      await emoji.tap();
      await board.waitFor({ state: 'detached' });
      await emoji.tap();
      await board.waitFor();
      const address = page.url();
      await page.goBack();
      await board.waitFor({ state: 'detached' });
      assert.equal(page.url(), address);
      // A press on an emoji in the text only moves the place to write at. One
      // beside the words brings the keyboard back, and the board goes.
      await emoji.tap();
      await board.waitFor();
      await composer.box.getByText('😀').last().tap();
      await page.waitForTimeout(700);
      assert.ok(await view.inSight(field), 'the board stays');
      const { width, height } = await composer.box.boundingBox();
      await composer.box.tap({ position: { x: width - 8, y: height / 2 } });
      await board.waitFor({ state: 'detached' });
      assert.ok(await writes(composer));
      assert.match(await composer.written(), /^Look /);
    }
  );

  check(
    'the board stays a moment for the keyboard that takes its place',
    { ...inHarbor, phone: true },
    async (composer, view) => {
      const { page } = composer;
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      const field = around(view).getByPlaceholder('Search');
      const emoji = around(view).getByLabel('Emoji', { exact: true });
      /** How long the board is there after `close` reached the page, in milliseconds. */
      const stays = async (close) => {
        await field.waitFor();
        await page.evaluate(() => {
          let began = 0;
          const start = () => {
            began ||= performance.now();
          };
          window.addEventListener('focusin', start, { capture: true, once: true });
          window.addEventListener('keydown', start, { capture: true, once: true });
          delete document.documentElement.dataset.stayed;
          const watch = new MutationObserver(() => {
            if (document.querySelector('[data-room-composer] input[placeholder="Search"]')) return;
            watch.disconnect();
            document.documentElement.dataset.stayed = String(performance.now() - began);
          });
          watch.observe(document.body, { childList: true, subtree: true });
        });
        await close();
        await field.waitFor({ state: 'detached' });
        assert.ok(await writes(composer));
        return page.evaluate(() => Number(document.documentElement.dataset.stayed));
      };
      // The text can get the focus by itself, as when a reply is begun.
      const write = () => composer.box.evaluate((box) => box.focus());
      await emoji.tap();
      assert.ok((await stays(write)) >= 450, 'after a finger');
      await emoji.click();
      assert.ok((await stays(write)) >= 450, 'after a mouse');
      await emoji.tap();
      assert.ok((await stays(() => page.keyboard.press('Escape'))) < 450, 'by Escape');
    }
  );

  check('shared words join what is written', {}, async (composer, view) => {
    const { page } = composer;
    const share = (roomId, text, files) =>
      page.evaluate((given) => window.share(given.roomId, given.text, given.files), {
        roomId,
        text,
        files,
      });
    await composer.open('Attic');
    await share(ATTIC, 'https://example.org/one');
    await composer.holds('https://example.org/one');
    await share(ATTIC, 'https://example.org/two');
    await composer.holds('https://example.org/one https://example.org/two');
    // It leaves the focus alone.
    assert.equal(await writes(composer), false);
    // Between two words it keeps clear of both.
    await composer.box.click();
    await composer.keys.press('ControlOrMeta+A');
    await composer.keys.press('Backspace');
    await composer.write('beforeafter');
    for (let step = 0; step < 'after'.length; step += 1) await composer.keys.press('ArrowLeft');
    await share(ATTIC, 'middle');
    await composer.holds('before middle after');
    await composer.keys.type('!');
    await composer.holds('before middle! after');
    // Those for another room wait there, with their files.
    await share(TRAIL, 'For the trail', ['map.txt', 'list.txt']);
    await composer.holds('before middle! after');
    assert.equal(await composer.board.count(), 0);
    await composer.open('Trail Notes');
    await composer.holds('For the trail');
    await composer.has('map.txt', 'list.txt');
    // Taken in once.
    await composer.open('Attic');
    await composer.open('Trail Notes');
    await composer.holds('For the trail');
    await composer.has('map.txt', 'list.txt');
    assert.deepEqual(await composer.went(), []);
    assert.equal(await view.button('Cancel reply').count(), 0);
  });

  check(
    'what waits is written down as every version reads it',
    inHarbor,
    async (composer, view) => {
      const { page } = composer;
      const kept = () =>
        page.evaluate(() =>
          Object.fromEntries(
            Object.entries(localStorage).filter(
              ([key, value]) => key.startsWith('dirac.draft.') && value !== '[]'
            )
          )
        );
      await composer.open('Harbor Plans');
      await view.press(TIDES, 'Reply');
      await view.button('Cancel reply').waitFor();
      await composer.write('Not yet');
      await composer.open('Attic');
      const key = `"@robin:example.org" ["${HARBOR}",null,"sign-in-1"]`;
      const stored = await kept();
      assert.deepEqual(Object.keys(stored).sort(), [
        `dirac.draft.reply:${key}`,
        `dirac.draft.text:${key}`,
      ]);
      assert.deepEqual(JSON.parse(stored[`dirac.draft.text:${key}`]), [
        { type: 'paragraph', children: [{ text: 'Not yet' }] },
      ]);
      assert.deepEqual(JSON.parse(stored[`dirac.draft.reply:${key}`]), {
        userId: ADA,
        eventId: '$tides',
        body: TIDES,
      });
    }
  );

  check('no file says where it was taken', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(PLACED_PHOTO, {
      name: 'film.mp4',
      mimeType: 'video/mp4',
      buffer: PLACED_FILM,
    });
    await composer.has('photo.jpg', 'film.mp4');
    await composer.send();
    await eventually(async () => (await composer.files()).length, 2);
    const taken = await composer.page.evaluate(() => window.mockBackend.staged());
    assert.ok(taken.length >= 2);
    assert.ok(taken.every((bytes) => !tells(bytes).place));
    // Nothing else is taken out of them.
    assert.equal(taken.filter((bytes) => tells(bytes).camera).length, 2);
  });

  check('a HEIC that cannot be converted goes as a file', {}, async (composer) => {
    await composer.open('Attic');
    const head = Buffer.from([0, 0, 0, 24]);
    const buffer = Buffer.concat([
      head,
      Buffer.from('ftypheic\0\0\0\0heicmif1', 'latin1'),
      Buffer.from('nothing that is a picture'),
    ]);
    await composer.attach({ name: 'IMG_1.HEIC', mimeType: 'image/heic', buffer });
    await composer.has('IMG_1.HEIC');
    await eventually(async () => {
      await composer.send();
      return (await composer.files()).map(({ filename, mimeType, size, content }) => [
        filename,
        mimeType,
        size,
        content.msgtype,
      ]);
    }, [['IMG_1.HEIC', 'application/octet-stream', buffer.length, 'm.file']]);
  });

  check(
    'an answer about compressing holds for the next picture',
    ASKING,
    async (composer, view) => {
      await composer.open('Attic');
      await composer.attach(noise('one.png'));
      await question(view).waitFor();
      await view.over.getByText(/^Auto-compress at/).click();
      await question(view).waitFor({ state: 'detached' });
      await composer
        .card('one.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      // The next one is compressed unasked.
      await composer.attach(noise('two.png', 17));
      await composer
        .card('two.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      assert.equal(await question(view).count(), 0);
    }
  );

  check('or that this kind is never compressed', ASKING, async (composer, view) => {
    await composer.open('Attic');
    await composer.attach(noise('one.png'));
    await question(view).waitFor();
    await view.over.getByText('Never compress this type').click();
    await question(view).waitFor({ state: 'detached' });
    await composer.has('one.png');
    await composer.attach(noise('two.png', 17));
    await composer.has('one.png', 'two.png');
    await composer.page.waitForTimeout(300);
    assert.equal(await question(view).count(), 0);
    await composer.send();
    await composer.sent([ATTIC, 'one.png'], [ATTIC, 'two.png']);
  });

  check('a picture that cannot be compressed is asked about', ASKING, async (composer, view) => {
    await composer.open('Attic');
    await breakCompressing(composer.page);
    await composer.attach(noise('one.png'), noise('two.png', 17));
    await view.over.getByTestId('compression-failed').waitFor();
    // It never goes out in its place unasked.
    assert.deepEqual(await view.over.getByRole('button').allInnerTexts(), [
      'Keep it as it is',
      'Remove it',
    ]);
    await composer.keys.press('Enter');
    await view.over.getByText('two.png').waitFor();
    await view.over.getByTestId('compression-failed').waitFor();
    await view.choose('Remove it');
    await question(view).waitFor({ state: 'detached' });
    await composer.has('one.png');
    await composer.send();
    await composer.sent([ATTIC, 'one.png']);
  });

  check(
    'one that is over the limit as well can only be removed',
    { ...ASKING, start: { uploadLimit: 100_000 } },
    async (composer, view) => {
      await composer.open('Attic');
      await breakCompressing(composer.page);
      await composer.attach(noise('one.png'));
      await view.over.getByTestId('compression-over-limit').waitFor();
      assert.deepEqual(await view.over.getByRole('button').allInnerTexts(), ['Remove it']);
      await composer.keys.press('Escape');
      await question(view).waitFor({ state: 'detached' });
      // Left on the board it says why it cannot go, and nothing is offered.
      await composer
        .card('one.png')
        .getByText(/The upload limit is.*This device can’t compress it\./)
        .waitFor();
      assert.equal(await view.button('Compress to send').count(), 0);
      await composer.send();
      await composer.page.waitForTimeout(200);
      assert.deepEqual(await composer.went(), []);
    }
  );

  check('what is on the board stays there while it changes', {}, async (composer, view) => {
    const { page } = composer;
    await composer.open('Attic');
    await composer.attach(picture('roof.png', 300, 200), words('a.txt'));
    await composer.has('roof.png', 'a.txt');
    const roof = composer.card('roof.png').getByRole('img', { name: 'roof.png' });
    await eventually(() => roof.evaluate(({ naturalWidth }) => naturalWidth), 300);
    // From now on, whether the picture goes, or is another one, in any frame.
    await page.evaluate(() => {
      const first = document.querySelector('[data-testid="upload-board"] img');
      const { src } = first;
      const seen = document.documentElement.dataset;
      const look = () => {
        const now = document.querySelector('[data-testid="upload-board"] img');
        if (now !== first) seen.pictureLost = 'another element';
        else if (now.src !== src || now.naturalWidth !== 300) seen.pictureLost = 'not drawn';
        if (!seen.pictureLost) requestAnimationFrame(look);
      };
      look();
    });
    await composer.card('roof.png').getByRole('button', { name: 'Move down' }).click();
    await composer.has('a.txt', 'roof.png');
    await composer.card('roof.png').getByRole('button', { name: 'Spoiler' }).click();
    await composer.card('a.txt').getByRole('button', { name: 'Cancel Upload' }).click();
    await composer.has('roof.png');
    await composer.attach(words('b.txt'));
    await composer.has('roof.png', 'b.txt');
    await composer.write('Words beside it');
    await view.world('push', ATTIC, { id: '$new', sender: ADA, text: 'Something else' });
    await view.message('Something else').waitFor();
    await view.world('change', ATTIC, { name: 'Loft' });
    await eventually(() => view.title.innerText(), 'Loft');
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.pictureLost),
      undefined
    );
  });
});
