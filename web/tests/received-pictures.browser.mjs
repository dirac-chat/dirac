// Received pictures are told by their bytes, not by the type they came with:
// pictures made of pixels show, also under a wrong type; an SVG is offered as
// a file to download and never handed to the browser to decode, wherever it
// would have shown. A picture of more pixels than the page may decode is refused
// before it is decoded.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.RECEIVED_PICTURES_TEST_BROWSER ?? 'msedge');
const base = process.env.RECEIVED_PICTURES_TEST_URL ?? 'http://127.0.0.1:8082';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="37" height="23"><rect width="37" height="23"/></svg>';
/** A black PNG of the given size. */
const blackPng = (width, height) => {
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};
const heic = await readFile(new URL('./fixtures/share/gradient.heic', import.meta.url));
/** The HEIC with another size stated in it, of the pictures it holds. */
const statedHeic = (width, height) => {
  const bytes = Buffer.from(heic);
  for (let at = bytes.indexOf('ispe'); at >= 0; at = bytes.indexOf('ispe', at + 4)) {
    bytes.writeUInt32BE(width, at + 8);
    bytes.writeUInt32BE(height, at + 12);
  }
  return bytes;
};
const LATE_SVG = `<?xml version="1.0"?><!-- ${'a picture '.repeat(100)} -->${SVG}`;

try {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('about:blank');
  const png = Buffer.from(
    await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(48, 32);
      const context = canvas.getContext('2d');
      context.fillStyle = 'teal';
      context.fillRect(0, 0, 48, 32);
      const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
      return btoa(String.fromCharCode(...bytes));
    }),
    'base64'
  );

  /** What the homeserver has, by media ID: the type it names and the bytes. */
  const files = {
    svg: ['image/svg+xml', SVG],
    'svg-as-png': ['image/png', SVG],
    'svg-as-bytes': ['application/octet-stream', SVG],
    'svg-late': ['image/svg+xml', LATE_SVG],
    'svg-thumb': ['image/png', SVG],
    png: ['image/png', png],
    'png-in-text': ['image/png', png],
    'png-in-text-2': ['image/png', png],
    'png-as-html': ['text/html', png],
    'png-as-svg': ['image/svg+xml', png],
    'png-large': ['image/png', blackPng(12_000, 10_000)],
    'png-too-large': ['image/png', blackPng(16_000, 8_001)],
    heic: ['image/heic', heic],
    'heic-too-large': ['image/heic', statedHeic(8_001, 8_000)],
  };
  await page.route('**/_matrix/client/v1/media/**', async (route) => {
    const [contentType, body] = files[new URL(route.request().url()).pathname.split('/').pop()];
    await route.fulfill({ contentType, body });
  });

  await page.goto(`${base}/tests/received-pictures.html`);
  await page.waitForFunction(() => window.receivedPictureTests);
  const seen = () => page.evaluate(() => window.receivedPictureTests.seen());
  const until = async (what, holds) => {
    const end = Date.now() + 15_000;
    for (;;) {
      const now = await seen();
      if (holds(now)) return now;
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify(now)}`);
      await page.waitForTimeout(50);
    }
  };
  /** Shows a picture message of the file `id` that says it is a `mimetype`. */
  const message = (id, mimetype, thumbnail) =>
    page.evaluate(
      ([file, type, thumb]) =>
        window.receivedPictureTests.message({
          msgtype: 'm.image',
          body: 'drawing',
          url: `mxc://fixture/${file}`,
          info: {
            w: 48,
            h: 32,
            size: 900,
            mimetype: type,
            ...(thumb
              ? {
                  thumbnail_url: `mxc://fixture/${thumb}`,
                  thumbnail_info: { mimetype: 'image/png' },
                }
              : {}),
          },
        }),
      [id, mimetype, thumbnail]
    );

  // Offered as a file, whatever type its message and the homeserver name.
  for (const [id, mimetype] of [
    ['svg', 'image/svg+xml'],
    ['svg', 'image/png'],
    ['svg-as-png', 'image/png'],
    ['svg-as-bytes', undefined],
    ['svg-late', 'image/webp'],
    ['svg', 'image/heic'],
  ]) {
    await message(id, mimetype);
    const file = await until(`${id} as ${mimetype}`, ({ download }) => download);
    assert.match(file.text, /drawing/, 'the file is named');
    assert.deepEqual(file.pictures, [], `${id} as ${mimetype}: no picture`);
  }

  // Pictures show, also under a wrong type.
  for (const [id, mimetype] of [
    ['png', 'image/png'],
    ['png-as-html', 'image/png'],
    ['png-as-svg', undefined],
  ]) {
    await message(id, mimetype);
    await until(`${id} as ${mimetype}`, ({ pictures }) => pictures[0] === 48);
  }
  // An SVG with a small picture of itself shows that, and a picture whose
  // thumbnail is none shows itself.
  await message('svg', 'image/svg+xml', 'png');
  await until('an SVG with a thumbnail', ({ pictures }) => pictures[0] === 48);
  await message('png', 'image/png', 'svg-thumb');
  await until('a thumbnail that is no picture', ({ pictures }) => pictures[0] === 48);

  // By the size its file states, whatever its message says of it.
  for (const [id, mimetype] of [
    ['png-too-large', 'image/png'],
    ['heic-too-large', 'image/heic'],
  ]) {
    await message(id, mimetype);
    const refused = await until(id, ({ text }) => /Too large to preview/.test(text));
    assert.deepEqual(refused.pictures, [], id);
  }
  await message('heic', 'image/heic');
  await until('a HEIC after one too large', ({ pictures }) => pictures[0] > 0);
  await message('png-large', 'image/png');
  await until('a large picture', ({ pictures }) => pictures[0] > 0);
  await page.evaluate(() => window.receivedPictureTests.emoji('mxc://fixture/png-large'));
  await page.waitForTimeout(1500);
  assert.deepEqual((await seen()).pictures, [], 'an emoji of too many pixels');

  // A picture within the text of a message follows the setting for media that
  // loads by itself, and is held to the same limits.
  const asked = [];
  page.on('request', (request) => {
    if (request.url().includes('/media/')) asked.push(request.url());
  });
  const text = (id, autoLoad) =>
    page.evaluate(
      ([src, auto]) =>
        window.receivedPictureTests.text(`<p>Look <img src="${src}" alt="a tree"></p>`, auto),
      [`mxc://fixture/${id}`, autoLoad]
    );
  await text('png-in-text', false);
  await page.waitForTimeout(700);
  assert.deepEqual((await seen()).pictures, [], 'a picture in a text waits');
  assert.deepEqual(asked, [], 'and is not asked for');
  await page.getByRole('button', { name: 'Load a tree' }).click();
  await until('a picture in a text, once pressed', ({ pictures }) => pictures[0] === 48);
  await text('png-in-text-2', true);
  await until('a picture in a text, by itself', ({ pictures }) => pictures[0] === 48);
  for (const id of ['svg', 'png-large']) {
    await text(id, true);
    await page.waitForTimeout(1200);
    const refused = await seen();
    assert.deepEqual(refused.pictures, [], `${id} in a text`);
    assert.match(refused.text, /Look a tree/);
  }

  // Custom emoji and avatars: the name or the letter stays.
  for (const id of ['svg', 'svg-as-png']) {
    await page.evaluate((file) => window.receivedPictureTests.emoji(`mxc://fixture/${file}`), id);
    await page.waitForTimeout(700);
    assert.deepEqual((await seen()).pictures, [], `${id} as an emoji`);
    await page.evaluate((file) => window.receivedPictureTests.avatar(`mxc://fixture/${file}`), id);
    await page.waitForTimeout(700);
    const avatar = await seen();
    assert.deepEqual(avatar.pictures, [], `${id} as an avatar`);
    assert.match(avatar.text, /T/);
  }
  await page.evaluate(() => window.receivedPictureTests.emoji('mxc://fixture/png'));
  await until('a picture as an emoji', ({ pictures }) => pictures[0] === 48);
  await page.evaluate(() => window.receivedPictureTests.avatar('mxc://fixture/png'));
  await until('a picture as an avatar', ({ pictures }) => pictures[0] === 48);

  // Avatars and the icons of power tags come from the homeserver's media only:
  // for any other address the letter, or nothing, shows and nothing is asked.
  const elsewhere = [];
  await page.route(
    ({ pathname }) => pathname.startsWith('/not-media/'),
    async (route) => {
      elsewhere.push(route.request().url());
      await route.fulfill({ contentType: 'image/png', body: png });
    }
  );
  for (const address of [
    'https://elsewhere.test/not-media/a.png',
    '//elsewhere.test/not-media/b.png',
    '/not-media/c.png',
  ]) {
    await page.evaluate((src) => window.receivedPictureTests.avatar(src), address);
    await page.waitForTimeout(400);
    const avatar = await seen();
    assert.deepEqual(avatar.pictures, [], `an avatar at ${address}`);
    assert.match(avatar.text, /T/);
    await page.evaluate((key) => window.receivedPictureTests.tagIcon(key), address);
    await page.waitForTimeout(200);
    assert.deepEqual((await seen()).pictures, [], `an icon at ${address}`);
  }
  assert.deepEqual(elsewhere, []);
  await page.evaluate(() => window.receivedPictureTests.tagIcon('mxc://fixture/png'));
  await until('a picture as an icon', ({ pictures }) => pictures[0] === 48);
  // Its role's name stands beside it: a screen reader reads that alone.
  const described = () => page.getByTestId('view').getByRole('img').count();
  assert.equal(await described(), 0);
  await page.evaluate(() => window.receivedPictureTests.tagIcon('mxc://fixture/png', 'Captain'));
  await page.getByRole('img', { name: 'Captain', exact: true }).waitFor();
  await page.evaluate(() => window.receivedPictureTests.tagIcon('🌻'));
  await until('an emoji as an icon', ({ text }) => text.includes('🌻'));
  assert.equal(await page.getByTestId('view').locator('[aria-hidden="true"]').innerText(), '🌻');
  await page.evaluate(() => window.receivedPictureTests.tagIcon('🌻', 'Gardener'));
  await page.getByRole('img', { name: 'Gardener', exact: true }).waitFor();

  assert.deepEqual(
    await page.evaluate(() => window.receivedPictureTests.documents()),
    [],
    'no SVG was given an address to decode it from'
  );
  assert.deepEqual(errors, []);
  console.log('received pictures: ok');
} finally {
  await browser.close();
}
