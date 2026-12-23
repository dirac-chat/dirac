// A photo and a film that say where they were taken, for the suites of the
// screens that upload them. The place is an invented name, in the photo in the
// EXIF's GPS directory.

import { readFile } from 'node:fs/promises';

const PLACE = 'Example Island';
const CAMERA = 'Example Camera\0';

const segment = (tags) => {
  const entry = ([tag, type, count, value]) => {
    const bytes = Buffer.alloc(12);
    bytes.writeUInt16BE(tag, 0);
    bytes.writeUInt16BE(type, 2);
    bytes.writeUInt32BE(count, 4);
    bytes.writeUInt32BE(value, 8);
    return bytes;
  };
  const count = Buffer.alloc(2);
  count.writeUInt16BE(tags.length);
  return Buffer.concat([count, ...tags.map(entry), Buffer.alloc(4)]);
};

const photo = async () => {
  const picture = await readFile(new URL('../fixtures/pack-media/photo.jpg', import.meta.url));
  const camera = 8 + 30;
  const gps = camera + CAMERA.length;
  const exif = Buffer.concat([
    Buffer.from('Exif\0\0MM\0*\0\0\0\x08', 'latin1'),
    segment([
      [0x0110, 2, CAMERA.length, camera],
      [0x8825, 4, 1, gps],
    ]),
    Buffer.from(CAMERA, 'latin1'),
    segment([[0x001c, 7, PLACE.length, gps + 18]]),
    Buffer.from(PLACE, 'latin1'),
  ]);
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(exif.length + 2, 4);
  return Buffer.concat([head, exif, picture.subarray(2)]);
};

/** The photo as a file for a file chooser. */
export const PLACED_PHOTO = { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: await photo() };

const film = async () => {
  const box = (type, content) => {
    const bytes = Buffer.alloc(8 + content.length);
    bytes.writeUInt32BE(bytes.length, 0);
    bytes.write(type, 4, 'latin1');
    bytes.set(content, 8);
    return bytes;
  };
  // An iPhone names the place in a list of its own. Android blanks the short
  // form of it before an app that may not know places reads a film, not this.
  const count = (/** @type {number} */ n) => Buffer.from([0, 0, 0, n]);
  const value = Buffer.concat([count(1), count(0), Buffer.from(PLACE)]);
  const named = [
    box('hdlr', Buffer.alloc(24)),
    box(
      'keys',
      Buffer.concat([
        count(0),
        count(1),
        box('mdta', Buffer.from('com.apple.quicktime.location.ISO6709')),
      ])
    ),
    box('ilst', box('\0\0\0\x01', box('data', value))),
  ];
  const about = [box('\xa9mod', Buffer.from(CAMERA)), box('\xa9xyz', Buffer.from(PLACE))];
  return Buffer.concat([
    await readFile(new URL('../fixtures/share/pattern.mp4', import.meta.url)),
    box('udta', Buffer.concat(about)),
    box('meta', Buffer.concat(named)),
  ]);
};

/** The film's bytes. */
export const PLACED_FILM = await film();

/** Of a file's bytes: whether they still name the camera and the place. */
export const tells = (bytes) => ({
  camera: Buffer.from(bytes).includes('Example Camera'),
  place: Buffer.from(bytes).includes(PLACE),
});

/** What the files the page handed to the backend to upload still tell. */
export const uploadsTell = async (page) =>
  (await page.evaluate(() => window.mockBackend.staged())).map(tells);
