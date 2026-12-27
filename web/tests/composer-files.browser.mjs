// The files a person gives the message box, in the whole app on the mock
// backend: chosen, pasted or dropped, how they stand on the board above it,
// what can be done to them there, and what of them is sent.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode } from 'blurhash';
import { TRAIL, composerSuite, eventually, picture, words } from './support/composer.mjs';

/** A picture that no format makes small: about three bytes a pixel. */
const noise = (name, width, height) =>
  picture(name, width, height, (x, y) => {
    const mixed = Math.imul(x * 7919 + y * 104729 + 13, 2654435761) >>> 0;
    // Gray: Firefox keeps every color of a JPEG of this quality, and saves little.
    const light = Math.imul(mixed ^ (mixed >>> 15), 2246822519) >>> 24;
    return [light, light, light];
  });

/** Pictures are asked about from 50 KB on, or compressed unasked from `auto` MiB on. */
const compressing = (auto = null) => ({
  settings: {
    imageCompression: {
      categories: { lossless: { enabled: true, askAboveMib: 0.05, autoAboveMib: auto } },
    },
  },
});
const LARGE = () => noise('large.png', 700, 500);

const askedAbout = (view) => view.over.getByText('Compress this image?');

/** Only Chromium lets a test drag files of the machine into the page. */
const disk = { chromium: 'files dragged in from the disk' };

composerSuite((check) => {
  check('several files are chosen at once, and more after them', {}, async (composer, view) => {
    await composer.open('Attic');
    const asked = composer.page.waitForEvent('filechooser');
    await view.button('Attach').click();
    const chooser = await asked;
    assert.ok(chooser.isMultiple());
    await chooser.setFiles([words('beams.txt'), picture('roof.png')]);
    await composer.has('beams.txt', 'roof.png');
    await composer.attach(words('nails.txt'));
    await composer.has('beams.txt', 'roof.png', 'nails.txt');
    // Numbered in the order they go out, each with its size.
    assert.deepEqual(await composer.staged(), [
      ['1', 'beams.txt', '0.0 KB'],
      ['2', 'roof.png', 'Spoiler', '0.1 KB'],
      ['3', 'nails.txt', '0.0 KB'],
    ]);
    assert.deepEqual(await composer.went(), []);
    await composer.send();
    await composer.sent(
      ['!attic:example.org', 'beams.txt'],
      ['!attic:example.org', 'roof.png'],
      ['!attic:example.org', 'nails.txt']
    );
    assert.equal(await composer.board.count(), 0);
  });

  check('a file is sent as it is, whatever it is', {}, async (composer) => {
    await composer.open('Attic');
    const long = `${'plank '.repeat(40)}.txt`;
    await composer.attach(
      words('empty.txt', ''),
      words('untyped', 'no type', ''),
      words(long),
      words('page.html', '<b>bold</b>', 'text/html'),
      words('song.ogg', 'la', 'audio/ogg')
    );
    // One alone and one twice: the same name says nothing of the file.
    await composer.attach(words('empty.txt', 'not empty'));
    await composer.has('empty.txt', 'untyped', long.trim(), 'page.html', 'song.ogg', 'empty.txt');
    await composer.send();
    await eventually(
      async () =>
        (
          await composer.files()
        ).map(({ filename, mimeType, text, size, content }) => [
          filename,
          mimeType,
          text,
          size,
          content.msgtype,
          content.info,
        ]),
      [
        ['empty.txt', 'text/plain', '', 0, 'm.file', { mimetype: 'text/plain', size: 0 }],
        [
          'untyped',
          'application/octet-stream',
          'no type',
          7,
          'm.file',
          { mimetype: 'application/octet-stream', size: 7 },
        ],
        [
          long,
          'text/plain',
          `What ${long} says`.slice(0, 80),
          long.length + 10,
          'm.file',
          { mimetype: 'text/plain', size: long.length + 10 },
        ],
        [
          'page.html',
          'text/html',
          '<b>bold</b>',
          11,
          'm.file',
          { mimetype: 'text/html', size: 11 },
        ],
        ['song.ogg', 'audio/ogg', 'la', 2, 'm.audio', { mimetype: 'audio/ogg', size: 2 }],
        ['empty.txt', 'text/plain', 'not empty', 9, 'm.file', { mimetype: 'text/plain', size: 9 }],
      ]
    );
  });

  check('files are pasted, with the words that come along', {}, async (composer) => {
    await composer.open('Attic');
    await composer.paste([picture('image.png'), words('list.txt')]);
    await composer.has('image.png', 'list.txt');
    assert.equal(await composer.written(), '');
    await composer.paste([words('cells.txt')], 'one two');
    await composer.has('image.png', 'list.txt', 'cells.txt');
    await composer.holds('one two');
    await composer.paste([], ' three');
    await composer.holds('one two three');
    await composer.has('image.png', 'list.txt', 'cells.txt');
  });

  check('files are dropped anywhere on the room', {}, async (composer, view) => {
    await composer.open('Attic');
    const hint = view.over.getByText('Drop Files in "Attic"');
    await composer.drag([words('a.txt')], view.timeline, ['dragenter', 'dragover']);
    await hint.waitFor();
    await composer.drag([words('a.txt')], view.timeline, ['dragleave']);
    await hint.waitFor({ state: 'detached' });
    await composer.drag([words('a.txt')], view.timeline, ['dragenter']);
    await hint.waitFor();
    // Taken elsewhere, the page hears nothing more of it.
    await composer.page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await hint.waitFor({ state: 'detached' });

    assert.deepEqual(
      await composer.drag([words('a.txt'), words('b.txt')], view.timeline),
      [false, true, true],
      'the browser leaves both to the page'
    );
    await composer.has('a.txt', 'b.txt');
    assert.equal(await hint.count(), 0);
    await composer.drag([words('c.txt')], composer.box);
    await composer.has('a.txt', 'b.txt', 'c.txt');
    assert.equal(await composer.written(), '');
  });

  check('a file dropped beside the room does not take its place', disk, async (composer, view) => {
    const { page } = composer;
    await composer.open('Attic');
    await composer.write('Still here');
    const place = mkdtempSync(join(tmpdir(), 'dirac-files-'));
    const beams = join(place, 'beams.txt');
    writeFileSync(beams, 'oak');
    const address = page.url();
    await composer.dropFromDisk([beams], view.row('Trail Notes'));
    await page.waitForTimeout(500);
    assert.equal(page.url(), address);
    assert.equal(view.context.pages().length, 1);
    await composer.holds('Still here');
    assert.equal(await composer.board.count(), 0);
    // The room takes it as before.
    await composer.dropFromDisk([beams]);
    await composer.has('beams.txt');
    rmSync(place, { recursive: true });
  });

  check('what is dragged without files is none of its business', {}, async (composer, view) => {
    await composer.open('Attic');
    assert.deepEqual(await composer.drag([], view.timeline, ['dragenter', 'dragover']), [
      false,
      false,
    ]);
    assert.equal(await view.over.getByText('Drop Files in "Attic"').count(), 0);
    assert.equal(await composer.board.count(), 0);
  });

  check('a folder, or what cannot be read, takes no other file along', disk, async (composer) => {
    const { page } = composer;
    await composer.open('Attic');
    const place = mkdtempSync(join(tmpdir(), 'dirac-files-'));
    const plans = join(place, 'plans');
    const beams = join(place, 'beams.txt');
    const nails = join(place, 'nails.txt');
    const lost = join(place, 'lost');
    mkdirSync(plans);
    mkdirSync(lost);
    writeFileSync(beams, 'oak');
    writeFileSync(nails, 'iron');
    const refused = (names) =>
      page.getByText(
        `Couldn’t attach these items. They’re folders or Dirac couldn’t read them. ${names}`
      );
    await composer.dropFromDisk([beams, plans]);
    await composer.has('beams.txt');
    await refused('plans').waitFor();
    // Not every browser tells a folder from a file. It cannot be read, as a
    // file that is gone meanwhile cannot.
    await page.evaluate(() => {
      Reflect.deleteProperty(DataTransferItem.prototype, 'webkitGetAsEntry');
    });
    await composer.dropFromDisk([lost, nails]);
    await composer.has('beams.txt', 'nails.txt');
    await refused('lost').waitFor();
    // Nothing but a folder leaves the board as it is.
    await composer.dropFromDisk([plans]);
    await refused('plans').first().waitFor();
    await composer.has('beams.txt', 'nails.txt');
    await composer.send();
    await eventually(async () => (await composer.files()).map(({ text }) => text), ['oak', 'iron']);
    rmSync(place, { recursive: true });
  });

  check('a room to read only takes no files', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.openRoom('Notices');
    await composer.page.getByText('You do not have permission to post in this room').waitFor();
    await composer.drag([words('a.txt')], view.timeline, ['dragenter', 'dragover']);
    assert.equal(await view.over.getByText('Drop Files in "Notices"').count(), 0);
    await composer.drag([words('a.txt')], view.timeline, ['drop']);
    await view.openRoom('Attic');
    await composer.open('Attic');
    assert.equal(await composer.board.count(), 0);
  });

  check('a file is taken off, or all of them', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.write('Without files');
    await composer.attach(words('a.txt'), words('b.txt'), words('c.txt'));
    await composer.has('a.txt', 'b.txt', 'c.txt');
    await composer.card('b.txt').getByRole('button', { name: 'Cancel Upload' }).click();
    await composer.has('a.txt', 'c.txt');
    await view.button('Remove All').click();
    await composer.board.waitFor({ state: 'detached' });
    await composer.attach(words('d.txt'));
    await composer.has('d.txt');
    await view.button('Remove').click();
    await composer.board.waitFor({ state: 'detached' });
    await composer.holds('Without files');
    await composer.send();
    await composer.sent(['!attic:example.org', 'Without files']);
  });

  check('the board closes to its foot, and opens for new files', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await view.button('Files').click();
    await eventually(() => composer.staged(), []);
    await composer.board.getByRole('button', { name: 'Send' }).waitFor();
    // Nothing is uploaded before it is sent, so nothing says how far it is.
    assert.match(await composer.board.innerText(), /^Files\s+Send$/);
    await composer.attach(words('c.txt'));
    await composer.has('a.txt', 'b.txt', 'c.txt');
    await view.button('Files').click();
    await composer.board.getByRole('button', { name: 'Send' }).click();
    await composer.sent(
      ['!attic:example.org', 'a.txt'],
      ['!attic:example.org', 'b.txt'],
      ['!attic:example.org', 'c.txt']
    );
  });

  check('the board follows its newest file', {}, async (composer) => {
    await composer.open('Attic');
    const notes = (from, to) =>
      Array.from({ length: to - from + 1 }, (_, index) => words(`note-${from + index}.txt`));
    const shown = (name) =>
      composer.board.getByText(name, { exact: true }).evaluate((label) => {
        const { top, bottom, left } = label.getBoundingClientRect();
        const found = document.elementFromPoint(left + 2, (top + bottom) / 2);
        return found === label || label.contains(found);
      });
    await composer.attach(...notes(1, 12));
    await eventually(() => shown('note-12.txt'), true);
    assert.equal(await shown('note-1.txt'), false);
    await composer.attach(...notes(13, 14));
    await eventually(() => shown('note-14.txt'), true);
    // Taking one off, or moving one, leaves the list where it is.
    await composer.board.getByText('note-1.txt', { exact: true }).scrollIntoViewIfNeeded();
    await composer.card('note-2.txt').getByRole('button', { name: 'Cancel Upload' }).click();
    await composer.board.getByText('note-2.txt').waitFor({ state: 'detached' });
    assert.ok(await shown('note-1.txt'));
  });

  check('files change places, and go out as they stand', {}, async (composer) => {
    await composer.open('Attic');
    const button = (file, name) => composer.card(file).getByRole('button', { name });
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    assert.equal(await button('a.txt', 'Move up').count(), 0, 'one alone has no place');
    await composer.attach(words('b.txt'), words('c.txt'), words('d.txt'));
    await composer.has('a.txt', 'b.txt', 'c.txt', 'd.txt');
    assert.ok(await button('a.txt', 'Move up').isDisabled());
    assert.ok(await button('d.txt', 'Move down').isDisabled());
    await button('b.txt', 'Move up').click();
    await composer.has('b.txt', 'a.txt', 'c.txt', 'd.txt');
    await button('b.txt', 'Move down').click();
    await button('b.txt', 'Move down').click();
    await composer.has('a.txt', 'c.txt', 'b.txt', 'd.txt');

    // With a mouse: from its handle to below the last.
    const from = await button('a.txt', 'Drag to reorder').boundingBox();
    const to = await composer.card('d.txt').boundingBox();
    const { mouse } = composer.page;
    await mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await mouse.down();
    await mouse.move(from.x + from.width / 2, from.y + 30, { steps: 4 });
    await mouse.move(to.x + 40, to.y + to.height - 4, { steps: 8 });
    await mouse.move(to.x + 42, to.y + to.height - 3, { steps: 2 });
    await mouse.up();
    await composer.has('c.txt', 'b.txt', 'd.txt', 'a.txt');
    await composer.send();
    await eventually(
      async () => (await composer.went()).map(([, name]) => name),
      ['c.txt', 'b.txt', 'd.txt', 'a.txt']
    );
  });

  check('the keys alone do all of it', {}, async (composer, view) => {
    const { keys, page } = composer;
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    await composer.open('Attic');
    const asked = page.waitForEvent('filechooser');
    await view.button('Attach').focus();
    await keys.press('Enter');
    await (await asked).setFiles([words('a.txt'), words('b.txt'), words('c.txt')]);
    await composer.has('a.txt', 'b.txt', 'c.txt');
    // The handle stays under the finger, however often the arrow is pressed.
    await composer.card('a.txt').getByRole('button', { name: 'Drag to reorder' }).focus();
    await keys.press('ArrowDown');
    await composer.has('b.txt', 'a.txt', 'c.txt');
    assert.equal(await focused(), 'Drag to reorder');
    await keys.press('ArrowDown');
    await keys.press('ArrowDown');
    await composer.has('b.txt', 'c.txt', 'a.txt');
    await keys.press('ArrowUp');
    await composer.has('b.txt', 'a.txt', 'c.txt');
    // At an end the button for that way is off, and the other one takes over.
    await composer.card('a.txt').getByRole('button', { name: 'Move up' }).focus();
    await keys.press('Enter');
    await composer.has('a.txt', 'b.txt', 'c.txt');
    await eventually(focused, 'Move down');
    await keys.press('Enter');
    await composer.has('b.txt', 'a.txt', 'c.txt');
    await composer.card('b.txt').getByRole('button', { name: 'Cancel Upload' }).focus();
    await keys.press('Enter');
    await composer.has('a.txt', 'c.txt');
    // Letters go to the box from wherever they are typed.
    await keys.type('Two notes');
    await composer.holds('Two notes');
    await keys.press('Enter');
    await composer.sent(
      ['!attic:example.org', 'a.txt'],
      ['!attic:example.org', 'c.txt'],
      ['!attic:example.org', 'Two notes']
    );
  });

  check('pictures show, and are covered as a spoiler', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(
      picture('roof.png', 300, 200),
      { ...words('broken.png', 'no picture'), mimeType: 'image/png' },
      { ...words('broken.mp4', 'no film'), mimeType: 'video/mp4' },
      words('a.txt')
    );
    await composer.has('roof.png', 'broken.png', 'broken.mp4', 'a.txt');
    const roof = composer.card('roof.png').getByRole('img', { name: 'roof.png' });
    await eventually(() => roof.evaluate(({ naturalWidth }) => naturalWidth), 300);
    // What cannot be drawn is not drawn broken.
    await eventually(() => composer.board.locator('img').count(), 1);
    const spoiler = (file) => composer.card(file).getByRole('button', { name: 'Spoiler' });
    await spoiler('broken.mp4').waitFor();
    assert.equal(await spoiler('a.txt').count(), 0);
    await eventually(() => spoiler('broken.png').count(), 0);

    assert.equal(await roof.evaluate((img) => getComputedStyle(img).filter), 'none');
    await spoiler('roof.png').click();
    await eventually(() => spoiler('roof.png').getAttribute('aria-pressed'), 'true');
    assert.equal(await roof.evaluate((img) => getComputedStyle(img).filter), 'blur(44px)');
    await spoiler('broken.mp4').click();
    await spoiler('broken.mp4').click();
    await composer.send();
    const covered = async () =>
      (await composer.files()).map(({ filename, content }) => [
        filename,
        content.msgtype,
        content['page.codeberg.everypizza.msc4193.spoiler'],
      ]);
    await eventually(covered, [
      ['roof.png', 'm.image', true],
      ['broken.png', 'm.image', false],
      ['broken.mp4', 'm.video', false],
      ['a.txt', 'm.file', undefined],
    ]);
  });

  check('a picture of any shape is sent, with its colors', {}, async (composer) => {
    await composer.open('Attic');
    // Red on the left or at the top, blue on the right or at the bottom.
    const halves = (name, width, height) =>
      picture(name, width, height, (x, y) =>
        x * height + y * width < width * height ? [220, 30, 30] : [30, 30, 220]
      );
    const shapes = [
      halves('wide.png', 900, 600),
      halves('strip.png', 2, 4000),
      halves('line.png', 4000, 2),
      halves('dot.png', 1, 1),
    ];
    await composer.attach(...shapes);
    await composer.has('wide.png', 'strip.png', 'line.png', 'dot.png');
    await composer.send();
    await eventually(async () => (await composer.files()).length, 4);
    const infos = (await composer.files()).map(({ content }) => content.info);
    assert.deepEqual(
      infos.map(({ w, h }) => [w, h]),
      [
        [900, 600],
        [2, 4000],
        [4000, 2],
        [1, 1],
      ]
    );
    // What shows until the picture is loaded has its colors where they are.
    infos.slice(0, 3).forEach((info) => {
      const drawn = decode(info['xyz.amorgan.blurhash'], 8, 8);
      const [first, last] = [drawn.slice(0, 3), drawn.slice(-4, -1)];
      assert.ok(first[0] > 150 && first[2] < 100, `red first: ${first}`);
      assert.ok(last[2] > 150 && last[0] < 100, `blue last: ${last}`);
    });
  });

  check('a picture says its size, and a large one brings a small one', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(noise('large.png', 1000, 500), picture('small.png', 60, 90));
    await composer.has('large.png', 'small.png');
    await composer.send();
    await eventually(async () => (await composer.files()).length, 2);
    const [large, small] = await composer.files();
    assert.equal(large.content.info.w, 1000);
    assert.equal(large.content.info.h, 500);
    assert.equal(large.content.info.size, large.size);
    assert.equal(large.content.info.is_animated, false);
    assert.equal(typeof large.content.info['xyz.amorgan.blurhash'], 'string');
    assert.deepEqual([large.thumbnail.width, large.thumbnail.height], [800, 400]);
    assert.ok(large.thumbnail.size > 0 && large.thumbnail.size < large.size);
    assert.deepEqual([small.content.info.w, small.content.info.h], [60, 90]);
    assert.equal(small.thumbnail, undefined);
  });

  check(
    'a large picture is compressed when the person wants it',
    compressing(),
    async (composer, view) => {
      await composer.open('Attic');
      const { buffer } = LARGE();
      await composer.write('Look');
      await composer.attach(LARGE());
      await askedAbout(view).waitFor();
      await view.over.getByText('large.png').waitFor();
      // Enter takes the first answer, the next one sends.
      await composer.keys.press('Enter');
      await askedAbout(view).waitFor({ state: 'detached' });
      await composer
        .card('large.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      assert.deepEqual(await composer.went(), []);
      await view.button('Undo compression').click();
      await composer
        .card('large.png')
        .getByText(/^Original · /)
        .waitFor();
      await view.button('Compress').click();
      await composer
        .card('large.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      await composer.send();
      await eventually(async () => (await composer.files()).length, 1);
      const [file] = await composer.files();
      assert.equal(file.mimeType, 'image/jpeg');
      assert.equal(file.content.body, 'Look');
      assert.ok(file.size < buffer.length * 0.8);
    }
  );

  check('or goes as it is', compressing(), async (composer, view) => {
    await composer.open('Attic');
    const { buffer } = LARGE();
    await composer.attach(LARGE(), noise('second.png', 700, 500), words('a.txt'));
    await view.over.getByText('Image 1 of 2').waitFor();
    await composer.has('large.png', 'second.png', 'a.txt');
    await view.choose('Use the original this time');
    await view.over.getByText('second.png').waitFor();
    await composer.keys.press('Escape');
    await askedAbout(view).waitFor({ state: 'detached' });
    await composer.send();
    await eventually(
      async () => (await composer.files()).map(({ filename, size }) => [filename, size]),
      [
        ['large.png', buffer.length],
        ['second.png', noise('second.png', 700, 500).buffer.length],
        ['a.txt', 16],
      ].map(([name, size]) => [name, name === 'a.txt' ? words('a.txt').buffer.length : size])
    );
  });

  check('or is compressed unasked', compressing(0.1), async (composer, view) => {
    await composer.open('Attic');
    await composer.holdCompressing();
    await composer.attach(LARGE());
    await composer.has('large.png');
    // Until it is done, nothing goes out, and not the large one either.
    await composer.send();
    await composer.page.waitForTimeout(200);
    assert.deepEqual(await composer.went(), []);
    await composer.has('large.png');
    await composer.letCompress();
    await composer
      .card('large.jpg')
      .getByText(/^Compressed · /)
      .waitFor();
    assert.equal(await askedAbout(view).count(), 0);
    await composer.send();
    await eventually(
      async () => (await composer.files()).map(({ mimeType }) => mimeType),
      ['image/jpeg']
    );
  });

  check('a question left open waits in its room', compressing(), async (composer, view) => {
    await composer.open('Attic');
    await composer.attach(LARGE());
    await askedAbout(view).waitFor();
    // The Back of the browser leaves without an answer.
    await composer.page.evaluate((room) => {
      window.location.hash = `#/home/${room}/`;
    }, TRAIL);
    await eventually(() => view.title.innerText(), 'Trail Notes');
    assert.equal(await askedAbout(view).count(), 0);
    assert.equal(await composer.board.count(), 0);
    await composer.write('Only words');
    await composer.send();
    await composer.sent([TRAIL, 'Only words']);
    await composer.page.goBack();
    await askedAbout(view).waitFor();
    await composer.keys.press('Enter');
    await composer
      .card('large.jpg')
      .getByText(/^Compressed · /)
      .waitFor();
    await composer.sent([TRAIL, 'Only words']);
  });

  check(
    'a file over the limit holds the message until it is gone',
    { start: { uploadLimit: 1000 } },
    async (composer, view) => {
      await composer.open('Attic');
      await composer.write('Two files');
      await composer.attach(words('large.txt', 'x'.repeat(2048)), words('small.txt'));
      await composer.has('large.txt', 'small.txt');
      await composer
        .card('large.txt')
        .getByText('This file is 2.0 KB. The upload limit is 1.0 KB.')
        .waitFor();
      await composer.send();
      await composer.board.getByRole('button', { name: 'Send' }).click();
      await composer.page.waitForTimeout(200);
      assert.deepEqual(await composer.went(), []);
      await composer.has('large.txt', 'small.txt');
      await composer.holds('Two files');
      // With the board closed, trying to send shows what is in the way.
      await view.button('Files').click();
      await eventually(() => composer.staged(), []);
      await composer.send();
      await composer
        .card('large.txt')
        .getByText(/The upload limit is/)
        .waitFor();
      assert.deepEqual(await composer.went(), []);
      await composer.card('large.txt').getByRole('button', { name: 'Cancel Upload' }).click();
      await composer.send();
      await composer.sent(['!attic:example.org', 'small.txt']);
      const [small] = await composer.files();
      assert.equal(small.content.body, 'Two files');
    }
  );

  check(
    'a file of exactly the limit is sent',
    { start: { uploadLimit: 1000 } },
    async (composer) => {
      await composer.open('Attic');
      await composer.attach(words('full.txt', 'x'.repeat(1000)));
      await composer.has('full.txt');
      assert.equal(await composer.board.getByText(/The upload limit is/).count(), 0);
      await composer.send();
      await composer.sent(['!attic:example.org', 'full.txt']);
      await composer.attach(words('over.txt', 'x'.repeat(1001)));
      await composer.board.getByText(/The upload limit is/).waitFor();
    }
  );

  check(
    'a homeserver that names 0 as its limit takes any file',
    { start: { uploadLimit: 0 } },
    async (composer) => {
      await composer.open('Attic');
      await composer.attach(words('any.txt'));
      await composer.has('any.txt');
      assert.equal(await composer.board.getByText(/The upload limit is/).count(), 0);
      await composer.send();
      await composer.sent(['!attic:example.org', 'any.txt']);
    }
  );

  check(
    'a picture over the limit can be compressed to fit',
    { ...compressing(), start: { uploadLimit: 800_000 } },
    async (composer, view) => {
      await composer.open('Attic');
      await composer.attach(LARGE());
      await askedAbout(view).waitFor();
      await view.choose('Use the original this time');
      await composer
        .card('large.png')
        .getByText(/The upload limit is/)
        .waitFor();
      await view.button('Compress to send').click();
      await composer
        .card('large.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      assert.equal(await composer.board.getByText(/The upload limit is/).count(), 0);
      await composer.send();
      await eventually(async () => (await composer.files()).length, 1);
      assert.ok((await composer.file(0)).size < 800_000);
    }
  );

  check('on a phone a sheet asks what to attach', { phone: true }, async (composer, view) => {
    const { page } = composer;
    const sheet = page.getByRole('dialog');
    await view.button('Attach').and(page.locator(':enabled')).waitFor();
    const choose = async (item) => {
      await view.button('Attach').tap();
      const asked = page.waitForEvent('filechooser');
      await sheet.getByRole('button', { name: item, exact: true }).tap();
      const chooser = await asked;
      assert.ok(chooser.isMultiple());
      const accept = await chooser.element().getAttribute('accept');
      await sheet.waitFor({ state: 'detached' });
      return { chooser, accept };
    };
    const films = await choose('Photos & videos');
    assert.equal(films.accept, 'image/*,video/*');
    await films.chooser.setFiles([picture('roof.png')]);
    await composer.has('roof.png');
    const any = await choose('Files');
    assert.equal(any.accept, '*');
    await any.chooser.setFiles([words('a.txt')]);
    await composer.has('roof.png', 'a.txt');
    // A finger scrolls the board: files are moved with the buttons.
    assert.equal(await view.button('Drag to reorder').count(), 0);
    await composer.card('a.txt').getByRole('button', { name: 'Move up' }).tap();
    await composer.has('a.txt', 'roof.png');
    await view.button('Attach').tap();
    await sheet.getByRole('button', { name: 'Create poll' }).waitFor();
  });
});
