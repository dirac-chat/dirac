// The button that copies an emoji or a sticker into the user's own pack, on
// the mock backend: what is written, how it shows that a picture is there
// already or looks like one, what other devices change meanwhile, what goes
// wrong, and each view that has the button. Run it through
// `node tests/harness-suites.mjs own-pack`, or with a dev server:
//
//   OWN_PACK_TEST_URL=http://127.0.0.1:8099 node tests/own-pack.browser.mjs
//
// OWN_PACK_ONLY runs the checks whose names contain it.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { encodePng } from './support/png.mjs';

const base = process.env.OWN_PACK_TEST_URL ?? 'http://127.0.0.1:8099';
const only = process.env.OWN_PACK_ONLY ?? '';
const browser = await openHarnessBrowser(process.env.OWN_PACK_TEST_BROWSER ?? 'msedge');
const failures = [];

const COPIED_FROM = 'chat.dirac.copied_from';
const theirs = (name) => `mxc://elsewhere.example/${name}`;
const mine = (name) => `mxc://example.org/${name}`;

/** A face on white, `wide` pixels wide; the faces differ in the mouth alone. */
const face = (wide, mouth = 'open') =>
  encodePng(wide, wide, (column, row) => {
    const [x, y] = [column, row].map((at) => (at + 0.5) / wide);
    const within = (left, top, radius) => Math.hypot(x - left, y - top) < radius;
    const dark =
      within(0.35, 0.4, 0.07) ||
      within(0.65, 0.4, 0.07) ||
      (mouth === 'open'
        ? within(0.5, 0.68, 0.14)
        : Math.abs(y - 0.68) < 0.03 && Math.abs(x - 0.5) < 0.18);
    if (dark) return [40, 30, 30];
    return within(0.5, 0.5, 0.45) ? [250, 200, 60] : [255, 255, 255];
  });
const smile = face(128);
/** What is at each address, by the last part of it. */
const PICTURES = {
  smile,
  'smile-again': smile,
  'smile-small': face(64),
  'other-mouth': face(128, 'line'),
  bird: encodePng(160, 120, (x, y) => (x > y ? [30, 90, 200] : [220, 235, 255])),
  parrot: await readFile(new URL('./fixtures/pack-media/animation.gif', import.meta.url)),
};
const cat = { url: mine('cat'), body: 'A cat', 'org.example.kept': 1 };
const PACK = { pack: { display_name: 'Mine' }, images: { cat }, 'org.example.other': true };
const withImages = (images) => ({ ...PACK, images: { cat, ...images } });

/** Runs one check on a page of its own, so that a failure leaves the others to run. */
const check = async (name, body, { phone = false, pack = PACK } = {}) => {
  if (!name.includes(only)) return;
  const viewport = phone ? { width: 390, height: 844 } : { width: 1000, height: 800 };
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const asked = [];
  /** The files of pictures wait for it; their thumbnails do not. */
  let files = Promise.resolve();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/__media/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const picture = decodeURIComponent(pathname.split('/').at(-1));
    asked.push(`${picture}${search}`);
    if (!search) await files;
    const image = PICTURES[picture] ?? PICTURES.bird;
    return route.fulfill({
      contentType: image === PICTURES.parrot ? 'image/gif' : 'image/png',
      body: image,
    });
  });
  const run = (method, ...args) =>
    page.evaluate(([method, args]) => window.ownPack[method](...args), [method, args]);
  const button = (label) => page.getByRole('button', { name: label, exact: true });
  const nameField = page.getByRole('textbox', { name: 'Name in your pack' });
  const ui = {
    page,
    run,
    asked,
    button,
    nameField,
    offer: button('Add to your pack'),
    says: (text) => page.getByText(text, { exact: true }).first().waitFor(),
    /** Shows a view and presses the button of its first picture. */
    begin: async (view) => {
      await run('show', view);
      if (view === 'message') await button('View emojis').click();
      await button('Add to your pack').first().click();
      await nameField.waitFor();
    },
    /** Keeps the files of pictures back until what it answers is called. */
    holdFiles: () => {
      let release = () => undefined;
      files = new Promise((resolve) => {
        release = resolve;
      });
      return () => release();
    },
    images: async () => (await run('writes')).at(-1)?.images,
    /** Waits until `count` uploads or more were asked for. */
    uploading: (count) =>
      page.waitForFunction(
        (wanted) =>
          window.mockBackend.calls().filter(({ method }) => method === 'media.upload').length >=
          wanted,
        count
      ),
  };
  try {
    await page.goto(`${base}/tests/own-pack.html${phone ? '?phone' : ''}`);
    await page.waitForFunction(() => window.ownPack);
    await run('setPack', pack);
    await body(ui);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(error);
  } finally {
    await context.close();
  }
};

try {
  await check('a picture is copied, and the pack is as it was otherwise', async (ui) => {
    await ui.run('syncing', false);
    await ui.begin('reactions');
    assert.equal(await ui.nameField.inputValue(), 'smile');
    await ui.button('Add').click();
    // Before the device is told of the pack, and after.
    await ui.says('Saved to your pack');
    await ui.run('syncing', true);
    await ui.says('Saved to your pack');
    const writes = await ui.run('writes');
    assert.equal(writes.length, 1);
    const { smile: added, ...others } = writes[0].images;
    assert.deepEqual({ ...writes[0], images: others }, PACK);
    const uploads = await ui.run('uploads');
    assert.ok(
      uploads.some(({ url }) => url === added.url),
      'it is the file that was uploaded'
    );
    assert.equal(added[COPIED_FROM], theirs('smile'));
    assert.deepEqual(added.usage, ['emoticon']);
    assert.equal('body' in added, false);
    assert.ok(added.info.w > 0 && added.info.h > 0 && added.info.mimetype, 'with what it is');
    const calls = await ui.page.evaluate(() =>
      window.mockBackend.calls().map(({ method, params }) => [method, JSON.stringify(params)])
    );
    const write = calls.findIndex(([name]) => name === 'account.setData');
    assert.match(calls[write - 1][1], /account_data.*user_emotes/, 'read right before');
  });

  await check(
    'one copied before is known from the start, on any device',
    async (ui) => {
      await ui.run('show', 'reactions');
      await ui.says('Saved to your pack as :yay:');
      assert.equal(await ui.offer.count(), 0);
      await ui.page.getByRole('tab').nth(1).click();
      await ui.offer.waitFor();
      // Another device adds it while the view is open.
      const parrot = { url: mine('parrot'), [COPIED_FROM]: theirs('parrot') };
      await ui.run('setPack', withImages({ parrot }));
      await ui.says('Saved to your pack');
      await ui.page.getByRole('tab').first().click();
      await ui.offer.waitFor();
    },
    { pack: withImages({ yay: { url: mine('yay'), [COPIED_FROM]: theirs('smile') } }) }
  );

  await check(
    'a name that is taken gives way to a free one',
    async (ui) => {
      await ui.begin('reactions');
      assert.equal(await ui.nameField.inputValue(), 'smile-2');
      await ui.says('The name :smile: is already in use.');
      await ui.nameField.fill('cat');
      await ui.says('That name is taken. Choose another.');
      assert.equal(await ui.button('Add').isEnabled(), false);
      await ui.nameField.fill('big smile');
      await ui.button('Add').click();
      await ui.says('Saved to your pack as :big-smile:');
      assert.deepEqual(Object.keys(await ui.images()), ['cat', 'smile', 'big-smile']);
    },
    { pack: withImages({ smile: { url: mine('other-mouth') } }) }
  );

  await check('what another device changed meanwhile is not lost', async (ui) => {
    const dog = { url: mine('dog') };
    await ui.run('hold');
    await ui.begin('reactions');
    await ui.button('Add').click();
    await ui.uploading(1);
    // This device is not told of it.
    await ui.run('setPack', { ...PACK, images: { dog } }, false);
    await ui.run('release');
    await ui.says('Saved to your pack');
    const { smile: added, ...others } = await ui.images();
    assert.deepEqual(others, { dog });
    assert.equal(added[COPIED_FROM], theirs('smile'));
  });

  await check('a name taken on another device meanwhile is not overwritten', async (ui) => {
    await ui.run('hold');
    await ui.begin('reactions');
    await ui.button('Add').click();
    await ui.uploading(1);
    await ui.run('setPack', withImages({ smile: { url: mine('other-mouth') } }), false);
    await ui.run('release');
    await ui.says('That name is taken. Choose another.');
    assert.deepEqual(await ui.run('writes'), []);
    await ui.nameField.fill('grin');
    await ui.button('Add').click();
    await ui.says('Saved to your pack as :grin:');
    assert.deepEqual(Object.keys(await ui.images()), ['cat', 'smile', 'grin']);
  });

  await check('the same picture added on another device meanwhile is there once', async (ui) => {
    await ui.run('hold');
    await ui.begin('reactions');
    await ui.button('Add').click();
    await ui.uploading(1);
    const copy = { url: mine('copy'), [COPIED_FROM]: theirs('smile') };
    await ui.run('setPack', withImages({ hello: copy }), false);
    await ui.run('release');
    await ui.says('Saved to your pack as :hello:');
    assert.deepEqual(await ui.run('writes'), []);
  });

  await check('of two added at once, both are kept', async (ui) => {
    await ui.run('syncing', false);
    await ui.run('hold');
    await ui.begin('message');
    // The one that is left; the first shows its name.
    await ui.offer.click();
    for (const one of [0, 1]) await ui.button('Add').nth(one).click();
    await ui.uploading(2);
    await ui.run('release');
    await ui.page.getByText('Saved to your pack', { exact: true }).nth(1).waitFor();
    assert.deepEqual(Object.keys(await ui.images()).sort(), ['cat', 'parrot', 'smile']);
  });

  await check(
    'a full pack says so, and nothing is uploaded',
    async (ui) => {
      await ui.begin('reactions');
      await ui.button('Add').click();
      await ui.says(
        'Your pack is full. In Settings → Emojis & Stickers, remove some items and save.'
      );
      assert.deepEqual(await ui.run('uploads'), []);
      assert.deepEqual(await ui.run('writes'), []);
    },
    {
      pack: withImages(
        Object.fromEntries(
          Array.from({ length: 61 }, (_, at) => [
            `long-${at}`,
            { url: mine('other-mouth'), body: 'x'.repeat(960) },
          ])
        )
      ),
    }
  );

  await check('a failure is told where it was pressed, and can be tried again', async (ui) => {
    await ui.run('fail', 'write');
    await ui.begin('reactions');
    await ui.button('Add').click();
    await ui.says('The homeserver did not answer.');
    const { length } = await ui.run('uploads');
    await ui.run('fail');
    await ui.button('Add').click();
    await ui.says('Saved to your pack');
    assert.equal((await ui.run('uploads')).length, length, 'nothing is uploaded a second time');
  });

  await check('a failure after the view was closed is still told', async (ui) => {
    await ui.run('hold');
    await ui.begin('reactions');
    await ui.button('Add').click();
    await ui.uploading(1);
    await ui.run('show');
    await ui.nameField.waitFor({ state: 'detached' });
    await ui.run('fail', 'upload');
    await ui.run('release');
    await ui.page.waitForFunction(() => window.ownPack.notices().length > 0);
    assert.deepEqual(await ui.run('notices'), [
      'Couldn’t add :smile: to your pack. The homeserver did not answer.',
    ]);
  });

  await check(
    'one that looks the same is shown beside it',
    async (ui) => {
      await ui.begin('reactions');
      await ui.says('You have a similar image in your pack.');
      const hint = ui.page.getByRole('status');
      assert.match(await hint.innerText(), /pack\.\s+:grin:$/, 'and only that one');
      await ui.button('Add').click();
      await ui.says('Saved to your pack');
    },
    { pack: withImages({ grin: { url: mine('smile-small') }, line: { url: mine('other-mouth') } }) }
  );
  await check(
    'one that is the same file is called the same',
    async (ui) => {
      await ui.begin('reactions');
      await ui.says('This image is already in your pack.');
    },
    { pack: withImages({ grin: { url: mine('smile-again') } }) }
  );
  // It is told once the files were compared, which can be as Add is pressed.
  for (const { where, view, phone } of [
    { where: 'in a window', view: 'sticker', phone: false },
    { where: 'among the reactions', view: 'reactions', phone: false },
    { where: 'in a sheet', view: 'sticker', phone: true },
    { where: 'in the sheet of the reactions', view: 'reactions', phone: true },
  ]) {
    await check(
      `what looks like it moves nothing, ${where}`,
      async (ui) => {
        const release = ui.holdFiles();
        await ui.begin(view);
        const add = ui.button('Add');
        // Once the window or the sheet is at rest.
        const place = () => add.evaluate((one) => JSON.stringify(one.getBoundingClientRect()));
        let before;
        for (let last; before === undefined || before !== last; ) {
          last = before;
          before = await place();
          await ui.page.waitForTimeout(200);
        }
        const { x, y, width, height } = await add.boundingBox();
        await ui.page.mouse.move(x + width / 2, y + height / 2);
        await ui.page.mouse.down();
        release();
        await ui.says('This image is already in your pack.');
        await ui.page.waitForTimeout(300);
        assert.equal(await place(), before, 'Add is where it was');
        await ui.page.mouse.up();
        await ui.says('Saved to your pack');
      },
      {
        phone,
        pack: withImages({ grin: { url: mine(view === 'sticker' ? 'bird' : 'smile-again') } }),
      }
    );
  }
  await check(
    'one with another mouth is not taken for it',
    async (ui) => {
      await ui.begin('reactions');
      // Once the last one has been looked at.
      while (!ui.asked.includes('bird?small')) await ui.page.waitForTimeout(50);
      await ui.page.waitForTimeout(500);
      assert.equal(await ui.page.getByRole('status').innerText(), '');
    },
    { pack: withImages({ line: { url: mine('other-mouth') }, zebra: { url: mine('bird') } }) }
  );

  await check('an animated picture stays animated', async (ui) => {
    await ui.run('show', 'message');
    await ui.button('View emojis').click();
    await ui.offer.nth(1).click();
    assert.equal(await ui.nameField.inputValue(), 'parrot');
    await ui.button('Add').click();
    await ui.says('Saved to your pack');
    const { parrot } = await ui.images();
    assert.equal(parrot.info.is_animated, true, JSON.stringify(parrot.info));
  });

  await check('a sticker is added as one, from its menu', async (ui) => {
    await ui.run('show', 'sticker');
    await ui.offer.click();
    await ui.nameField.waitFor();
    await ui.says('Sticker');
    assert.equal(await ui.nameField.inputValue(), 'A-small-bird');
    await ui.button('Add').click();
    await ui.says('Saved to your pack');
    const { 'A-small-bird': bird } = await ui.images();
    assert.deepEqual(bird.usage, ['sticker']);
    assert.equal(bird.body, 'A small bird');
    await ui.page.keyboard.press('Escape');
    await ui.button('Close emojis').waitFor({ state: 'detached' });
    assert.equal(await ui.page.getByTestId('menu').getByRole('button').count(), 0, 'no row for it');
  });

  await check('a sticker that is hidden is not offered', async (ui) => {
    const row = ui.page.getByTestId('menu').getByRole('button');
    // The row comes a moment after the menu, where it comes.
    const offered = async (view) => {
      await ui.run('show', view);
      await ui.page.getByTestId('menu').waitFor({ state: 'attached' });
      return row.waitFor({ timeout: 1000 }).then(
        () => true,
        () => false
      );
    };
    assert.equal(await offered('sticker'), true, 'one that shows');
    assert.equal(await offered('encrypted'), false, 'an encrypted one');
    assert.equal(await offered('spoiler'), false, 'a spoiler');
    await ui.run('hide', `revealed:media:${theirs('bird')}`);
    await row.waitFor();
    // A spoiler that was opened can be added.
    await row.click();
    await ui.nameField.waitFor();
    await ui.page.keyboard.press('Escape');
    await ui.run('unhide', `revealed:media:${theirs('bird')}`);
    await row.waitFor({ state: 'detached' });
    assert.equal(await offered('sticker'), true);
    await ui.run('hide', 'user:@ada:example.org');
    await row.waitFor({ state: 'detached' });
    await ui.run('unhide', 'user:@ada:example.org');
    await row.waitFor();
    await ui.run('hide', `media:${theirs('bird')}`);
    await row.waitFor({ state: 'detached' });
  });

  const item = (ui, name) => ui.page.locator(`[data-emoji-data="${theirs(name)}"]`).first();
  const sheet = (ui) => ui.page.locator('[data-vaul-drawer]');

  await check('board: a right click opens a window over it', async (ui) => {
    await ui.run('show', 'board');
    for (const close of ['escape', 'beside', 'cross']) {
      await item(ui, 'parrot').click({ button: 'right' });
      await ui.button('Close emojis').waitFor();
      assert.equal(await sheet(ui).count(), 0, 'no sheet');
      if (close === 'escape') await ui.page.keyboard.press('Escape');
      if (close === 'beside') await ui.page.mouse.click(990, 790);
      if (close === 'cross') await ui.button('Close emojis').click();
      await ui.button('Close emojis').waitFor({ state: 'detached' });
      assert.equal(await item(ui, 'parrot').isVisible(), true, `the board stays: ${close}`);
    }
    await item(ui, 'parrot').click({ button: 'right' });
    await ui.offer.click();
    await ui.button('Add').click();
    await ui.says('Saved to your pack');
    assert.deepEqual(Object.keys(await ui.images()), ['cat', 'parrot']);
    assert.deepEqual(await ui.run('picked'), []);
  });

  await check('board: a sticker is looked at as one', async (ui) => {
    await ui.run('show', 'stickers');
    await item(ui, 'bird').click({ button: 'right' });
    await ui.offer.click();
    await ui.button('Add').click();
    await ui.says('Saved to your pack');
    const { bird } = await ui.images();
    assert.deepEqual([bird.usage, bird.body], [['sticker'], 'A small bird']);
  });

  /** A finger on an item for so long, as every browser tells of it; then what it clicks. */
  const touch = (target, ms) =>
    target.evaluate(async (element, held) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      const [clientX, clientY] = [left + width / 2, top + height / 2];
      const send = (type, touches) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: touches });
        element.dispatchEvent(event);
      };
      send('touchstart', [{ identifier: 0, target: element, clientX, clientY }]);
      await new Promise((resolve) => {
        setTimeout(resolve, held);
      });
      send('touchend', []);
      const init = { bubbles: true, cancelable: true, detail: 1, pointerType: 'touch' };
      element.dispatchEvent(new PointerEvent('click', init));
    }, ms);

  await check(
    'board on a phone: a finger held on a picture opens a sheet over it',
    async (ui) => {
      await ui.run('show', 'board');
      await item(ui, 'parrot').scrollIntoViewIfNeeded();
      await ui.page.waitForTimeout(600);
      await touch(item(ui, 'parrot'), 650);
      await ui.offer.waitFor();
      assert.equal(await sheet(ui).count(), 2, 'a sheet over that of the board');
      assert.deepEqual(await ui.run('picked'), [], 'it is not picked as well');
      await ui.button('Close emojis').click();
      await ui.button('Close emojis').waitFor({ state: 'detached' });
      assert.equal(await item(ui, 'parrot').isVisible(), true, 'the board stays');
      // An emoji of every device has nothing to look at: held or not, it is picked.
      await ui.page.waitForTimeout(600);
      await touch(ui.page.locator('[data-emoji-type="emoji"]').first(), 650);
      await ui.page.waitForFunction(() => window.ownPack.picked().length === 1);
      assert.equal(await ui.offer.count(), 0);
    },
    { phone: true }
  );
} finally {
  await browser.close();
}
assert.deepEqual(failures, [], `failed: ${failures.join(', ')}`);
