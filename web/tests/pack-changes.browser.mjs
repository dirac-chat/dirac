// What the pack pages write to the homeserver: the exact content of a room's
// pack, of the personal pack and of the packs enabled everywhere after each
// kind of change, what is read before it and how many requests it takes, on
// the harness of pack-management. Run it through
// `node tests/harness-suites.mjs pack-changes`, or with a dev server:
//
//   PACK_TEST_URL=http://127.0.0.1:8082 node tests/pack-changes.browser.mjs
//
// PACK_ONLY runs the checks whose names contain it. How a control is found is
// in `controls` alone: the checks below it name what is done and written.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/homeserver.mjs';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';

const base = process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082';
const browserName = process.env.PACK_TEST_BROWSER ?? 'msedge';
const PATIENCE = { timeout: 15_000 };

const ROOM = '!packs:example.org';
const OTHER = '!other:example.org';
const ROOM_PACK = 'im.ponies.room_emotes';
const USER_PACK = 'im.ponies.user_emotes';
const FAVORITES = 'im.ponies.emote_rooms';
const CONFLICT = 'changed while you were editing. Reopen the pack';

/** Where the pages have each control, and how it is worked. */
const controls = (page) => {
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const press = (within, name) => button(within, name).click(PATIENCE);
  /** The innermost card that has `text` as a text of its own. */
  const card = (text) =>
    page
      .locator('[class*="SequenceCard"]')
      .filter({ has: page.getByText(text, { exact: true }) })
      .last();
  const field = (name) => page.locator(`[name="${name}"]`);
  /** The drop-down is named by what it sets, then the value it shows. */
  const pickUsage = async (within, title, usage) => {
    await within
      .getByRole('button', { name: new RegExp(`^${title} (Emoji|Sticker|Both)$`) })
      .click(PATIENCE);
    await button(page, usage).last().click(PATIENCE);
  };
  const choose = async (press_, files) => {
    const chooser = page.waitForEvent('filechooser', PATIENCE);
    await press_();
    await (await chooser).setFiles(files);
  };
  return {
    says: (text) => page.getByText(text, { exact: false }).first().waitFor(PATIENCE),
    apply: () => press(page, 'Apply Changes'),
    canApply: () => button(page, 'Apply Changes').isEnabled(PATIENCE),
    reset: () => press(page, 'Reset'),
    nothingPending: () => button(page, 'Apply Changes').waitFor({ state: 'detached', ...PATIENCE }),
    createPack: async (name) => {
      await field('nameInput').fill(name, PATIENCE);
      await press(page, 'Create');
    },
    typedPackName: () => field('nameInput').inputValue(),
    openProfile: () => press(card('Images Usage').locator('xpath=preceding-sibling::*[1]'), 'Edit'),
    /** @param {{ name?: string, attribution?: string }} typed */
    typeProfile: async ({ name, attribution }) => {
      if (name !== undefined) await field('nameInput').fill(name, PATIENCE);
      if (attribution !== undefined) await field('attributionTextArea').fill(attribution);
    },
    removeAvatar: () => press(page, 'Remove'),
    uploadAvatar: (file) => choose(() => press(page, 'Upload'), file),
    avatarThere: () => button(page, 'Upload').waitFor(PATIENCE),
    saveProfile: () => press(page, 'Save'),
    packUsage: (usage) => pickUsage(card('Images Usage'), 'Images Usage', usage),
    openImage: (shortcode) => press(card(shortcode), 'Edit'),
    /** @param {{ shortcode?: string, body?: string, usage?: string }} typed */
    typeImage: async ({ shortcode, body, usage }) => {
      const form = page.locator('form').filter({ has: field('shortcodeInput') });
      if (shortcode !== undefined) await field('shortcodeInput').fill(shortcode, PATIENCE);
      if (body !== undefined) await field('bodyInput').fill(body, PATIENCE);
      if (usage !== undefined) await pickUsage(form, 'Usage', usage);
    },
    saveImage: () => press(page, 'Save'),
    /** Marks an image for deletion. */
    deleteImage: async (shortcode) => {
      await press(card(shortcode), 'Delete');
      await button(card(shortcode), 'Undo').waitFor(PATIENCE);
    },
    keepImage: (shortcode) => press(card(shortcode), 'Undo'),
    imageThere: (shortcode) => button(card(shortcode), 'Edit').waitFor(PATIENCE),
    uploadImages: (files) => choose(() => press(card('Upload Images'), 'Select'), files),
    retryUpload: () => press(page, 'Retry'),
    toggleOptimizing: () =>
      page.getByRole('switch', { name: 'Optimize emojis & stickers' }).first().click(PATIENCE),
    openChooser: () => press(card('Select Pack'), 'Select'),
    choosePack: (name) => card(name).getByRole('checkbox').click(PATIENCE),
    saveChosen: () => press(page, 'Save'),
    dropFavorite: (name) => press(card(name), 'Remove from favorites'),
    keepFavorite: (name) => press(card(name), 'Undo removal'),
    listed: (name) => page.getByText(name, { exact: true }).first().waitFor(PATIENCE),
  };
};

const browser = await openHarnessBrowser(browserName);
const errors = [];

/** Opens a page of the packs; `seed` is what the homeserver has. */
const open = async (mode, seed, shows) => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 1100 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/pack-management.html`);
  await page.waitForFunction(() => window.packManagement, null, PATIENCE);
  const run = (method, ...args) =>
    page.evaluate(([name, values]) => window.packManagement[name](...values), [method, args]);
  await run('mount', mode, true, seed);
  await page.getByTestId('power').filter({ hasText: '100' }).waitFor(PATIENCE);
  const ui = controls(page);
  await ui.listed(shows);
  // Text in its own font moves the buttons beside it.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  let seen = 0;
  /**
   * What the page asked of the homeserver since the last look, once `count`
   * of it are there: `[method, what it is about, content]`. The packs of the
   * rooms, read once for the chooser, are not the user's doing.
   */
  const asked = async (count) => {
    await page.waitForFunction(
      (wanted) =>
        window.packManagement.calls().filter(({ method }) => method !== 'room.getState').length >=
        wanted,
      seen + count,
      PATIENCE
    );
    // One too many would follow at once.
    await page.waitForTimeout(60);
    const calls = (await run('calls')).filter(({ method }) => method !== 'room.getState');
    const fresh = calls.slice(seen);
    seen = calls.length;
    return fresh.map(({ method, params }) => {
      if (method === 'raw.request') {
        const path = params.path.replace('/_matrix/client/v3', '');
        return [params.method, decodeURIComponent(path)];
      }
      if (method === 'room.setState') {
        assert.equal(params.type, ROOM_PACK);
        return ['write', `${params.roomId} ${params.stateKey}`, params.content];
      }
      if (method === 'account.setData') return ['write', params.type, params.content];
      return [method, params];
    });
  };
  const nothing = async (what) => assert.deepEqual(await asked(0), [], what);
  const done = async () => {
    assert.deepEqual(await run('unhandled'), []);
    await page.close();
  };
  return { page, ui, run, asked, nothing, done };
};

const readRoom = (key) => ['GET', `/rooms/${ROOM}/state/${ROOM_PACK}/${key}`];
const readAccount = (type) => ['GET', `/user/@me:example.org/account_data/${type}`];

const cat = { url: 'mxc://example.org/cat', body: 'A cat', info: { w: 48, h: 48 }, 'x.own': 1 };
const dog = { url: 'mxc://example.org/dog', usage: ['sticker'] };
/** A pack with fields this app does not know, which every change keeps. */
const PACK = {
  pack: {
    display_name: 'Animals',
    attribution: 'By someone',
    avatar_url: 'mxc://example.org/avatar',
    'x.own': 'kept',
  },
  images: { cat, dog },
  'x.own': { kept: true },
};
const roomPack = () => open('room', { packs: { '': PACK } }, 'Animals');

const picture = async (name) => ({
  name,
  mimeType: 'image/png',
  buffer: await readFile(new URL('./fixtures/pack-media/small.png', import.meta.url)),
});

/** The checks, each on a page of its own. */
const CHECKS = {
  'a new pack is one write with its name, under a key nothing has': async () => {
    const { ui, run, asked, nothing, done } = await open(
      'list',
      { packs: { 'Two-words': {}, dogs: PACK } },
      'Animals'
    );
    await ui.createPack('   ');
    await nothing('a blank name creates nothing');
    await ui.createPack('  My new\tpack ');
    assert.deepEqual(await asked(1), [
      ['write', `${ROOM} My-new-pack`, { pack: { display_name: 'My new\tpack' } }],
    ]);
    await ui.listed('My new pack');
    // A deleted pack keeps its key.
    await ui.createPack('Two words');
    assert.deepEqual(await asked(1), [
      ['write', `${ROOM} Two-words1`, { pack: { display_name: 'Two words' } }],
    ]);
    await run('fail', 'Refused');
    await ui.createPack('Refused');
    await ui.says('Simulated failure: Refused');
    assert.equal(await ui.typedPackName(), 'Refused', 'a name that failed stays');
    await done();
  },

  'a room pack’s name, attribution and usage change alone': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.openProfile();
    await ui.typeProfile({ name: '  Beasts ', attribution: ' By me ' });
    await ui.saveProfile();
    await ui.packUsage('Emoji');
    await nothing('nothing is written before it is applied');
    await ui.apply();
    const pack = {
      ...PACK.pack,
      display_name: 'Beasts',
      attribution: 'By me',
      usage: ['emoticon'],
    };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, { ...PACK, pack }]]);
    await ui.nothingPending();
    await ui.packUsage('Both');
    await ui.apply();
    const both = { ...PACK, pack: { ...pack, usage: ['sticker', 'emoticon'] } };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, both]]);
    await done();
  },

  'a pack’s avatar is taken away or uploaded': async () => {
    const { ui, run, asked, done } = await roomPack();
    await ui.openProfile();
    await ui.removeAvatar();
    await ui.saveProfile();
    await ui.apply();
    const { avatar_url: before, ...bare } = PACK.pack;
    assert.ok(before);
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, pack: bare }],
    ]);
    await ui.nothingPending();
    await ui.openProfile();
    await ui.toggleOptimizing();
    await ui.uploadAvatar(await picture('face.png'));
    await ui.avatarThere();
    await ui.saveProfile();
    const [upload] = await asked(1);
    assert.equal(upload[0], 'media.upload');
    const [{ url }] = await run('uploads');
    await ui.apply();
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, pack: { ...bare, avatar_url: url } }],
    ]);
    await done();
  },

  'an image’s shortcode, text and usage change, and the rest of it stays': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.openImage('cat');
    await ui.typeImage({ shortcode: ' big  cat ', body: '  Tom ', usage: 'Sticker' });
    await ui.saveImage();
    await ui.imageThere('big--cat');
    await nothing('nothing is written before it is applied');
    await ui.apply();
    const renamed = { ...cat, body: 'Tom', usage: ['sticker'] };
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { dog, 'big--cat': renamed } }],
    ]);
    await ui.nothingPending();
    // A name another image has gets a number; the usage the pack has itself
    // is not written, and neither is an empty text.
    await ui.openImage('big--cat');
    await ui.typeImage({ shortcode: 'dog', body: ' ', usage: 'Both' });
    await ui.saveImage();
    await ui.imageThere('dog1');
    await ui.apply();
    const { body, ...plain } = cat;
    assert.ok(body);
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { dog, dog1: plain } }],
    ]);
    await done();
  },

  'deleted images go, and what was undone or reset is not written': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.deleteImage('cat');
    await ui.deleteImage('dog');
    await ui.keepImage('cat');
    await ui.apply();
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { cat } }],
    ]);
    await ui.nothingPending();
    await ui.deleteImage('cat');
    await ui.reset();
    await ui.nothingPending();
    await nothing('a reset writes nothing');
    await done();
  },

  'a photo in a pack or as its picture does not say where it was taken': async () => {
    const { page, ui, done } = await roomPack();
    await ui.toggleOptimizing();
    await ui.uploadImages([PLACED_PHOTO]);
    await ui.imageThere('photo');
    await ui.openProfile();
    await ui.removeAvatar();
    await ui.uploadAvatar({ ...PLACED_PHOTO, mimeType: '' });
    await ui.avatarThere();
    // The new picture shows as soon as it is picked, its upload comes after.
    await eventually(async () => (await uploadsTell(page)).length === 2);
    assert.deepEqual(await uploadsTell(page), Array(2).fill({ camera: true, place: false }));
    await done();
  },

  'uploaded images are in the pack once it is applied': async () => {
    const { ui, run, asked, done } = await roomPack();
    await ui.toggleOptimizing();
    await run('fail', 'upload');
    await ui.uploadImages([await picture('my bird.png')]);
    await ui.says('Simulated upload failure');
    // An upload that failed leaves nothing to apply.
    await ui.nothingPending();
    await run('fail');
    await ui.retryUpload();
    await ui.imageThere('my-bird');
    await ui.uploadImages([await picture('cat.png')]);
    await ui.imageThere('cat1');
    const uploads = await run('uploads');
    // The same picture is uploaded once while the pack stays open.
    assert.equal(uploads.length, 1);
    const [{ url, size, type }] = uploads;
    assert.equal(type, 'image/png');
    assert.deepEqual(
      (await asked(2)).map(([method]) => method),
      ['media.upload', 'media.upload'],
      'the upload that failed and its retry'
    );
    await ui.apply();
    const [read, write] = await asked(2);
    assert.deepEqual(read, readRoom(''));
    const { 'my-bird': bird, cat1, ...rest } = write[2].images;
    assert.deepEqual({ ...write[2], images: rest }, PACK);
    assert.equal(bird.url, url);
    assert.equal(bird.info.mimetype, 'image/png');
    assert.equal(bird.info.size, size);
    assert.ok(bird.info.w > 0 && bird.info.h > 0);
    assert.deepEqual(Object.keys(bird).sort(), ['info', 'url']);
    assert.deepEqual(cat1, bird);
    await done();
  },

  'changes made elsewhere meanwhile are kept, or stop the write': async () => {
    const { ui, run, asked, nothing, done } = await roomPack();
    const fox = { url: 'mxc://example.org/fox' };
    await ui.openImage('cat');
    await ui.typeImage({ body: 'Mine' });
    await ui.saveImage();
    const elsewhere = {
      ...PACK,
      pack: { ...PACK.pack, display_name: 'Named elsewhere' },
      images: { cat, fox },
    };
    await run('putPack', '', elsewhere, false);
    await ui.apply();
    const merged = { ...elsewhere, images: { fox, cat: { ...cat, body: 'Mine' } } };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, merged]]);
    await ui.nothingPending();

    await ui.openImage('cat');
    await ui.typeImage({ body: 'Mine again' });
    await ui.saveImage();
    const theirs = { ...merged, images: { fox, cat: { ...cat, body: 'Theirs' } } };
    await run('putPack', '', theirs, false);
    await ui.apply();
    await ui.says(CONFLICT);
    assert.deepEqual(await asked(1), [readRoom('')], 'a conflict writes nothing');

    await run('putPack', '', {}, false);
    await ui.apply();
    await ui.says('it was deleted or reset');
    assert.deepEqual(await asked(1), [readRoom('')], 'a deleted pack is not made again');
    await nothing('and nothing follows');
    await done();
  },

  'a room pack too large for an event is not sent': async () => {
    const images = { cat, big: { url: 'mxc://example.org/big', body: 'x'.repeat(59 * 1024) } };
    const { ui, asked, done } = await open(
      'room',
      { packs: { '': { ...PACK, images } } },
      'Animals'
    );
    await ui.openImage('cat');
    await ui.typeImage({ body: 'y'.repeat(2048) });
    await ui.saveImage();
    await ui.apply();
    await ui.says('This pack is too large to save.');
    assert.deepEqual(await asked(1), [readRoom('')]);
    await done();
  },

  'without the permission any more a pack’s changes stay unsent': async () => {
    const { page, ui, run, nothing, done } = await roomPack();
    await ui.deleteImage('cat');
    assert.equal(await ui.canApply(), true);
    await run('deny');
    await page.getByTestId('power').filter({ hasText: /^0$/ }).waitFor(PATIENCE);
    assert.equal(await ui.canApply(), false);
    await nothing('nothing was sent');
    await done();
  },

  'the personal pack is account data, also when there was none': async () => {
    const first = await open('personal', { personal: null }, 'Upload Images');
    await first.ui.toggleOptimizing();
    await first.ui.uploadImages([await picture('bird.png')]);
    await first.ui.imageThere('bird');
    await first.ui.apply();
    const [, read, write] = await first.asked(3);
    assert.deepEqual(read, readAccount(USER_PACK));
    assert.deepEqual(write.slice(0, 2), ['write', USER_PACK]);
    assert.deepEqual(write[2].pack, {});
    assert.deepEqual(Object.keys(write[2].images), ['bird']);
    await first.done();

    const { ui, run, asked, done } = await open('personal', { personal: PACK }, 'Animals');
    await ui.openProfile();
    await ui.typeProfile({ name: 'Mine', attribution: '' });
    await ui.saveProfile();
    await run('putAccount', USER_PACK, { ...PACK, images: { cat } }, false);
    await run('fail', USER_PACK);
    await ui.apply();
    await ui.says('Simulated account failure');
    const pack = { ...PACK.pack, display_name: 'Mine', attribution: '' };
    const request = [
      readAccount(USER_PACK),
      ['write', USER_PACK, { ...PACK, pack, images: { cat } }],
    ];
    assert.deepEqual(await asked(2), request);
    await run('fail');
    await ui.apply();
    assert.deepEqual(await asked(2), request, 'trying again reads again');
    await ui.nothingPending();
    await done();
  },

  'favorites are added and removed in one write that keeps the rest': async () => {
    const favorites = {
      rooms: { [ROOM]: { '': { 'x.own': 1 } }, '!gone:example.org': { old: {} } },
      'x.own': 'kept',
    };
    const { ui, run, asked, nothing, done } = await open(
      'favorites',
      {
        packs: { '': PACK, dogs: { pack: { display_name: 'Dogs' }, images: { dog } } },
        otherPacks: { birds: { pack: { display_name: 'Birds' }, images: { cat } } },
        favorites,
      },
      'Animals'
    );
    await ui.openChooser();
    await ui.choosePack('Dogs');
    await ui.choosePack('Birds');
    await ui.saveChosen();
    await ui.dropFavorite('Animals');
    await nothing('nothing is written before it is applied');
    // Another device enabled one more meanwhile.
    const now = {
      ...favorites,
      rooms: { ...favorites.rooms, '!new:example.org': { fresh: {} } },
    };
    await run('putAccount', FAVORITES, now, false);
    await run('fail', FAVORITES);
    await ui.apply();
    await ui.says('Failed to apply changes! Please try again.');
    const request = [
      readAccount(FAVORITES),
      [
        'write',
        FAVORITES,
        { ...now, rooms: { ...now.rooms, [ROOM]: { dogs: {} }, [OTHER]: { birds: {} } } },
      ],
    ];
    assert.deepEqual(await asked(2), request);
    await run('fail');
    await ui.apply();
    assert.deepEqual(await asked(2), request);
    await ui.nothingPending();

    await ui.dropFavorite('Dogs');
    await ui.keepFavorite('Dogs');
    await ui.nothingPending();
    await ui.dropFavorite('Birds');
    await ui.reset();
    await ui.nothingPending();
    await nothing('what was undone or reset is not written');
    await done();
  },

  'the first favorite makes the list': async () => {
    const { ui, asked, done } = await open(
      'favorites',
      { packs: { '': PACK }, favorites: null },
      'Select Pack'
    );
    await ui.openChooser();
    await ui.choosePack('Animals');
    await ui.saveChosen();
    await ui.apply();
    assert.deepEqual(await asked(2), [
      readAccount(FAVORITES),
      ['write', FAVORITES, { rooms: { [ROOM]: { '': {} } } }],
    ]);
    await done();
  },

  'whether uploads are optimized is kept on this device': async () => {
    const { page, ui, nothing, done } = await roomPack();
    const stored = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('settings') ?? '{}').optimizePackImages);
    assert.notEqual(await stored(), false, 'on at first');
    await ui.toggleOptimizing();
    assert.equal(await stored(), false);
    await ui.toggleOptimizing();
    assert.equal(await stored(), true);
    await nothing('the homeserver is not told');
    await done();
  },
};

try {
  const failed = [];
  const only = process.env.PACK_ONLY ?? '';
  const names = Object.keys(CHECKS).filter((name) => name.includes(only));
  // Several pages at once: each check has a page and a homeserver of its own.
  const worker = async () => {
    for (let name = names.shift(); name !== undefined; name = names.shift()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await CHECKS[name]();
        console.log(`ok: ${name}`);
      } catch (error) {
        failed.push(name);
        console.error(`FAILED: ${name}\n${error.stack}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  assert.deepEqual(failed, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
