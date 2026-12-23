// What the pages of the settings that hold packs write to the homeserver: the exact content of a room's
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
const CONFLICT = 'was changed elsewhere while you were changing it';

/** Where the pages have each control, and how it is worked. */
const controls = (page) => {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const press = (name) => button(name).click(PATIENCE);
  const box = (name) => page.getByRole('textbox', { name, exact: true });
  const save = button('Save');
  const choose = async (name, files) => {
    const chooser = page.waitForEvent('filechooser', PATIENCE);
    await press(name);
    await (await chooser).setFiles(files);
  };
  /** Opens the fields of a picture, unless they show. */
  const openImage = async (shortcode) => {
    const pencil = button(`Name and details of ${shortcode}`);
    if ((await pencil.getAttribute('aria-expanded', PATIENCE)) !== 'true') await pencil.click();
  };
  const everywhere = (name) => page.getByRole('switch', { name: `Use ${name} everywhere` });
  return {
    says: (text) => page.getByText(text, { exact: false }).first().waitFor(PATIENCE),
    save: () => save.click(PATIENCE),
    canSave: () => save.isEnabled(PATIENCE),
    discard: () => press('Discard'),
    /** Without changes there is nothing to save, and nothing that would. */
    nothingPending: () => save.waitFor({ state: 'detached', ...PATIENCE }),
    createPack: async (name) => {
      await box('Name of the new pack').fill(name, PATIENCE);
      await press('Create');
    },
    typedPackName: () => box('Name of the new pack').inputValue(),
    /** @param {{ name?: string, attribution?: string }} typed */
    typeProfile: async ({ name, attribution }) => {
      if (name !== undefined) await box('Name of the pack').fill(name, PATIENCE);
      if (attribution !== undefined) await box('Credits').fill(attribution, PATIENCE);
    },
    removeAvatar: (of) => press(`Remove the picture of ${of}`),
    uploadAvatar: (of, file) => choose(`Change the picture of ${of}`, file),
    avatarThere: (of) => button(`Remove the picture of ${of}`).waitFor(PATIENCE),
    packUsage: (usage) =>
      page
        .getByRole('radiogroup', { name: 'The pack is used as' })
        .getByRole('radio', { name: usage, exact: true })
        .click(PATIENCE),
    /**
     * Its name last: the fields are named by it.
     * @param {string} of
     * @param {{ shortcode?: string, body?: string, usage?: string }} typed
     */
    typeImage: async (of, { shortcode, body, usage }) => {
      await openImage(of);
      if (body !== undefined) await box(`Description of ${of}`).fill(body, PATIENCE);
      if (usage !== undefined) {
        await page.getByRole('button', { name: new RegExp(`^${of} is used as`) }).click(PATIENCE);
        await page.getByRole('menuitemradio', { name: usage, exact: true }).click(PATIENCE);
      }
      if (shortcode !== undefined) await box(`Name of ${of}`).fill(shortcode, PATIENCE);
    },
    /** Of several pictures of a name, the last. */
    renameLast: (from, to) => box(`Name of ${from}`).last().fill(to, PATIENCE),
    deleteImage: async (shortcode) => {
      await press(`Take ${shortcode} out`);
      await button(`Keep ${shortcode}`).waitFor(PATIENCE);
    },
    keepImage: (shortcode) => press(`Keep ${shortcode}`),
    imageThere: (shortcode) => page.getByText(`:${shortcode}:`, { exact: true }).waitFor(PATIENCE),
    uploadImages: (files) => choose('Add pictures', files),
    retryUpload: (name) => press(`Try ${name} again`),
    favorite: (name) => everywhere(name).click(PATIENCE),
    isFavorite: async (name) => (await everywhere(name).getAttribute('aria-checked')) === 'true',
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
  await ui.says(shows);
  // Text in its own font moves the buttons beside it.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  let seen = 0;
  /**
   * What the page asked of the homeserver since the last look, once `count`
   * of it are there: `[method, what it is about, content]`. The packs of the
   * rooms, read once for the list of them, and how large a file may be, asked
   * once before the first upload, are not told.
   */
  const asked = async (count) => {
    const told = async () =>
      (await run('calls')).filter(
        ({ method, params }) =>
          !method.startsWith('room.getState') && !params?.path?.endsWith('/media/config')
      );
    const until = Date.now() + PATIENCE.timeout;
    while ((await told()).length < seen + count) {
      assert.ok(Date.now() < until, `${count} requests, not ${(await told()).length - seen}`);
      await page.waitForTimeout(30);
    }
    // One too many would follow at once.
    await page.waitForTimeout(60);
    const calls = await told();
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
    await ui.says('A pack needs a name.');
    await nothing('a blank name creates nothing');
    await ui.createPack('  My new\tpack ');
    // Whether somebody has just made one there is asked first.
    const [free, [, place, made]] = await asked(2);
    assert.deepEqual(free, readRoom('My-new-pack'));
    assert.equal(place, `${ROOM} My-new-pack`);
    assert.match(made.pack.display_name, /^My new\s?pack$/);
    // It opens; the way back leads to the list.
    await ui.says('No pictures yet');
    await run('go', 'list');
    // A deleted pack keeps its key.
    await ui.createPack('Two words');
    assert.deepEqual(await asked(2), [
      readRoom('Two-words1'),
      ['write', `${ROOM} Two-words1`, { pack: { display_name: 'Two words' } }],
    ]);
    await ui.says('No pictures yet');
    await run('go', 'list');
    await run('fail', 'Refused');
    await ui.createPack('Refused');
    await ui.says('Simulated failure: Refused');
    assert.equal(await ui.typedPackName(), 'Refused', 'a name that failed stays');
    await done();
  },

  'a room pack’s name, credits and usage change alone': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.typeProfile({ name: '  Beasts ', attribution: ' By me ' });
    await ui.packUsage('Emojis');
    await nothing('nothing is written before it is saved');
    await ui.save();
    const pack = {
      ...PACK.pack,
      display_name: 'Beasts',
      attribution: 'By me',
      usage: ['emoticon'],
    };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, { ...PACK, pack }]]);
    await ui.nothingPending();
    await ui.packUsage('Both');
    await ui.save();
    const both = { ...PACK, pack: { ...pack, usage: ['emoticon', 'sticker'] } };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, both]]);
    await done();
  },

  'a pack’s picture is taken away or uploaded': async () => {
    const { ui, run, asked, done } = await roomPack();
    await ui.removeAvatar('Animals');
    await ui.save();
    const { avatar_url: before, ...bare } = PACK.pack;
    assert.ok(before);
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, pack: bare }],
    ]);
    await ui.nothingPending();
    await ui.uploadAvatar('Animals', await picture('face.png'));
    await ui.avatarThere('Animals');
    const [upload] = await asked(1);
    assert.equal(upload[0], 'media.upload');
    const [{ url }] = await run('uploads');
    await ui.save();
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, pack: { ...bare, avatar_url: url } }],
    ]);
    await done();
  },

  'a picture’s name, text and usage change, and the rest of it stays': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.typeImage('cat', { shortcode: ' big  cat', body: '  Tom ', usage: 'Stickers' });
    await ui.imageThere('big--cat');
    await nothing('nothing is written before it is saved');
    await ui.save();
    const renamed = { ...cat, body: 'Tom', usage: ['sticker'] };
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { dog, 'big--cat': renamed } }],
    ]);
    await ui.nothingPending();
    // A name another picture has holds it back. The usage of the pack is not
    // written, and neither is an empty text.
    await ui.typeImage('big--cat', { body: ' ', usage: 'Like the pack', shortcode: 'dog' });
    await ui.says('Two pictures have this name.');
    assert.equal(await ui.canSave(), false);
    await ui.renameLast('dog', 'dog-2');
    await ui.save();
    const { body, ...plain } = cat;
    assert.ok(body);
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { dog, 'dog-2': plain } }],
    ]);
    await done();
  },

  'pictures taken out go, and what was undone or discarded is not written': async () => {
    const { ui, asked, nothing, done } = await roomPack();
    await ui.deleteImage('cat');
    await ui.deleteImage('dog');
    await ui.keepImage('cat');
    await ui.save();
    assert.deepEqual(await asked(2), [
      readRoom(''),
      ['write', `${ROOM} `, { ...PACK, images: { cat } }],
    ]);
    await ui.nothingPending();
    await ui.deleteImage('cat');
    await ui.discard();
    await ui.nothingPending();
    await nothing('what is discarded writes nothing');
    await done();
  },

  'a photo in a pack or as its picture does not say where it was taken': async () => {
    const { page, ui, run, done } = await roomPack();
    await ui.uploadImages([PLACED_PHOTO]);
    await ui.imageThere('photo');
    await ui.removeAvatar('Animals');
    await ui.uploadAvatar('Animals', { ...PLACED_PHOTO, mimeType: '' });
    await ui.avatarThere('Animals');
    // The picture in the pack goes with a smaller one for the lists.
    // They show as soon as they are picked, and go to the server after.
    await eventually(async () => (await run('uploads')).length === 3);
    assert.deepEqual(
      (await uploadsTell(page)).map(({ place }) => place),
      [false, false, false]
    );
    await done();
  },

  'uploaded pictures are in the pack once it is saved': async () => {
    const { ui, run, asked, done } = await roomPack();
    await run('fail', 'upload');
    await ui.uploadImages([await picture('my bird.png')]);
    await ui.says('Simulated upload failure');
    // An upload that failed leaves nothing to save.
    assert.equal(await ui.canSave(), false);
    await run('fail');
    await ui.retryUpload('my bird.png');
    await ui.imageThere('my-bird');
    await ui.uploadImages([await picture('cat.png')]);
    await ui.imageThere('cat-2');
    const uploads = await run('uploads');
    // The same picture is uploaded once while the pack stays open.
    assert.equal(uploads.length, 1);
    const [{ url, size, type }] = uploads;
    assert.deepEqual(
      (await asked(2)).map(([method]) => method),
      ['media.upload', 'media.upload'],
      'the upload that failed and its retry'
    );
    await ui.save();
    const [read, write] = await asked(2);
    assert.deepEqual(read, readRoom(''));
    const { 'my-bird': bird, 'cat-2': second, ...rest } = write[2].images;
    assert.deepEqual({ ...write[2], images: rest }, PACK);
    assert.equal(bird.url, url);
    assert.equal(bird.info.mimetype, type);
    assert.equal(bird.info.size, size);
    assert.ok(bird.info.w > 0 && bird.info.h > 0);
    assert.deepEqual(Object.keys(bird).sort(), ['info', 'url']);
    assert.deepEqual(second, bird);
    await done();
  },

  'changes made elsewhere meanwhile are kept, or stop the write': async () => {
    const { ui, run, asked, nothing, done } = await roomPack();
    const fox = { url: 'mxc://example.org/fox' };
    await ui.typeImage('cat', { body: 'Mine' });
    const elsewhere = {
      ...PACK,
      pack: { ...PACK.pack, display_name: 'Named elsewhere' },
      images: { cat, fox },
    };
    await run('putPack', '', elsewhere, false);
    await ui.save();
    const merged = { ...elsewhere, images: { fox, cat: { ...cat, body: 'Mine' } } };
    assert.deepEqual(await asked(2), [readRoom(''), ['write', `${ROOM} `, merged]]);
    await ui.nothingPending();

    await ui.typeImage('cat', { body: 'Mine again' });
    const theirs = { ...merged, images: { fox, cat: { ...cat, body: 'Theirs' } } };
    await run('putPack', '', theirs, false);
    await ui.save();
    await ui.says(CONFLICT);
    assert.deepEqual(await asked(1), [readRoom('')], 'a conflict writes nothing');

    await run('putPack', '', {}, false);
    await ui.save();
    await ui.says('was deleted elsewhere');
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
    await ui.typeImage('cat', { body: 'y'.repeat(2048) });
    await ui.save();
    await ui.says('This pack is too large to save.');
    assert.deepEqual(await asked(1), [readRoom('')]);
    await done();
  },

  'without the right any more a pack’s changes stay unsent': async () => {
    const { page, ui, run, nothing, done } = await roomPack();
    await ui.deleteImage('cat');
    assert.equal(await ui.canSave(), true);
    await run('deny');
    await page.getByTestId('power').filter({ hasText: /^0$/ }).waitFor(PATIENCE);
    await ui.nothingPending();
    await nothing('nothing was sent');
    await done();
  },

  'the account’s own pack is account data, also when there was none': async () => {
    const first = await open('personal', { personal: null }, 'No pictures yet');
    await first.ui.uploadImages([await picture('bird.png')]);
    await first.ui.imageThere('bird');
    await first.ui.save();
    const [, read, write] = await first.asked(3);
    assert.deepEqual(read, readAccount(USER_PACK));
    assert.deepEqual(write.slice(0, 2), ['write', USER_PACK]);
    assert.deepEqual(write[2].pack, {});
    assert.deepEqual(Object.keys(write[2].images), ['bird']);
    await first.done();

    const { ui, run, asked, done } = await open('personal', { personal: PACK }, ':cat:');
    await ui.typeProfile({ name: 'Mine', attribution: '' });
    await run('putAccount', USER_PACK, { ...PACK, images: { cat } }, false);
    await run('fail', USER_PACK);
    await ui.save();
    await ui.says('Simulated account failure');
    const { attribution, ...pack } = { ...PACK.pack, display_name: 'Mine' };
    assert.ok(attribution);
    const request = [
      readAccount(USER_PACK),
      ['write', USER_PACK, { ...PACK, pack, images: { cat } }],
    ];
    assert.deepEqual(await asked(2), request);
    await run('fail');
    await ui.save();
    assert.deepEqual(await asked(2), request, 'trying again reads again');
    await ui.nothingPending();
    await done();
  },

  'packs are taken along and left, each in one write that keeps the rest': async () => {
    const favorites = {
      rooms: { [ROOM]: { '': { 'x.own': 1 } }, '!gone:example.org': { old: {} } },
      'x.own': 'kept',
    };
    const { ui, run, asked, done } = await open(
      'favorites',
      {
        packs: { '': PACK, dogs: { pack: { display_name: 'Dogs' }, images: { dog } } },
        otherPacks: { birds: { pack: { display_name: 'Birds' }, images: { cat } } },
        favorites,
      },
      'Animals'
    );
    assert.equal(await ui.isFavorite('Animals'), true);
    assert.equal(await ui.isFavorite('Birds'), false);
    // Another device took one more along meanwhile.
    const now = {
      ...favorites,
      rooms: { ...favorites.rooms, '!new:example.org': { fresh: {} } },
    };
    await run('putAccount', FAVORITES, now, false);
    await run('fail', FAVORITES);
    await ui.favorite('Birds');
    await ui.says('Simulated account failure');
    const birds = { ...now, rooms: { ...now.rooms, [OTHER]: { birds: {} } } };
    const request = [readAccount(FAVORITES), ['write', FAVORITES, birds]];
    assert.deepEqual(await asked(2), request);
    assert.equal(await ui.isFavorite('Birds'), false, 'one refused is off again');
    await run('fail');
    await ui.favorite('Birds');
    assert.deepEqual(await asked(2), request);
    assert.equal(await ui.isFavorite('Birds'), true);

    // Two at once are one after the other, and neither undoes the other.
    await ui.favorite('Dogs');
    await ui.favorite('Animals');
    const both = await asked(4);
    assert.deepEqual(both, [
      readAccount(FAVORITES),
      [
        'write',
        FAVORITES,
        { ...birds, rooms: { ...birds.rooms, [ROOM]: { '': { 'x.own': 1 }, dogs: {} } } },
      ],
      readAccount(FAVORITES),
      ['write', FAVORITES, { ...birds, rooms: { ...birds.rooms, [ROOM]: { dogs: {} } } }],
    ]);
    await done();
  },

  'the first pack taken along makes the list': async () => {
    const { ui, asked, done } = await open(
      'favorites',
      { packs: { '': PACK }, favorites: null },
      'Animals'
    );
    await ui.favorite('Animals');
    assert.deepEqual(await asked(2), [
      readAccount(FAVORITES),
      ['write', FAVORITES, { rooms: { [ROOM]: { '': {} } } }],
    ]);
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
