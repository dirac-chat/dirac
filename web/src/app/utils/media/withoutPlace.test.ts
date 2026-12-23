/* eslint-disable no-bitwise */
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareAvatarMedia } from './prepareAvatarMedia';
import { preparePackMedia } from './preparePackMedia';
import { withoutPlace } from './withoutPlace';

const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const text = (value: string) => new Uint8Array(Buffer.from(value, 'latin1'));
const u16 = (n: number) => Uint8Array.of((n >>> 8) & 255, n & 255);
const u32 = (n: number) => concat(u16(n >>> 16), u16(n & 0xffff));
const le32 = (n: number) => u32(n).reverse();

// Invented coordinates: 12 degrees, 34 minutes, 56 seconds.
const PLACE = concat(...[12, 1, 34, 1, 56, 1].map(u32));
const XMP_PLACE = '12,34.5678N';
const CAMERA = 'Example Camera\0';

const entry = (tag: number, type: number, count: number, value: number) =>
  concat(u16(tag), u16(type), u32(count), u32(value));

/** EXIF with a camera, an XMP packet when given, and the place. */
const exif = (packet = '') => {
  const tags = packet ? 3 : 2;
  const camera = 8 + 2 + tags * 12 + 4;
  const xmp = camera + CAMERA.length;
  const gps = xmp + packet.length;
  return concat(
    text('MM'),
    u16(42),
    u32(8),
    u16(tags),
    entry(0x010f, 2, CAMERA.length, camera),
    ...(packet ? [entry(0x02bc, 1, packet.length, xmp)] : []),
    entry(0x8825, 4, 1, gps),
    u32(0),
    text(CAMERA),
    text(packet),
    u16(1),
    entry(0x0002, 5, 3, gps + 2 + 12 + 4),
    u32(0),
    PLACE
  );
};

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description
  exif:GPSLatitude="${XMP_PLACE}" drone-dji:GpsLatitude='${XMP_PLACE}' xmp:Rating="5">
  <exif:GPSLongitude>${XMP_PLACE}</exif:GPSLongitude>
  <Iptc4xmpExt:LocationShown><rdf:Bag>${XMP_PLACE}</rdf:Bag></Iptc4xmpExt:LocationShown>
</rdf:Description></x:xmpmeta>`;

const segment = (marker: number, data: Uint8Array) =>
  concat(Uint8Array.of(0xff, marker), u16(data.length + 2), data);
const jpeg = () =>
  concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe1, concat(text('Exif\0\0'), exif())),
    Uint8Array.of(0xff), // a fill byte
    segment(0xe1, text(`http://ns.adobe.com/xap/1.0/\0${XMP}`)),
    segment(0xc0, concat(Uint8Array.of(8), u16(8), u16(8), Uint8Array.of(1, 1, 0x11, 0))),
    segment(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0)),
    text('pixels'),
    Uint8Array.of(0xff, 0xd9)
  );

// The checksums are not looked at here.
const chunk = (type: string, data: Uint8Array) =>
  concat(u32(data.length), text(type), data, u32(0));
const png = (...metadata: Uint8Array[]) =>
  concat(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', concat(u32(8), u32(8), Uint8Array.of(8, 2, 0, 0, 0))),
    ...metadata,
    chunk('IDAT', text('pixels')),
    chunk('IEND', new Uint8Array())
  );

const riff = (type: string, data: Uint8Array) =>
  concat(text(type), le32(data.length), data, new Uint8Array(data.length % 2));
const webp = (before = '') => {
  const body = concat(
    text('WEBP'),
    riff('VP8X', concat(Uint8Array.of(0x0c, 0, 0, 0), Uint8Array.of(7, 0, 0, 7, 0, 0))),
    riff('VP8 ', text('pixels')),
    riff('EXIF', concat(text(before), exif())),
    riff('XMP ', text(XMP))
  );
  return concat(text('RIFF'), le32(body.length), body);
};

const box = (type: string, ...data: Uint8Array[]) => {
  const payload = concat(...data);
  return concat(u32(payload.length + 8), text(type), payload);
};
/** Both metadata items in two pieces each, in the file or in the `idat` box. */
const heic = (brand = 'heic', inIdat = false) => {
  const items = [concat(u32(6), text('Exif\0\0'), exif()), text(XMP)];
  const data = concat(...items);
  const meta = (start: number) => {
    let at = start;
    const locations = items.map((item, index) => {
      const half = item.length >> 1;
      const pieces = concat(u32(at), u32(half), u32(at + half), u32(item.length - half));
      at += item.length;
      return concat(u16(index + 1), u16(inIdat ? 1 : 0), u16(0), u16(2), pieces);
    });
    return box(
      'meta',
      u32(0),
      box(
        'iinf',
        u32(0),
        u16(2),
        box('infe', u32(0x02000000), u16(1), u16(0), text('Exif\0')),
        box('infe', u32(0x02000000), u16(2), u16(0), text('mime\0application/rdf+xml\0'))
      ),
      box('iloc', u32(0x01000000), Uint8Array.of(0x44, 0), u16(2), ...locations),
      ...(inIdat ? [box('idat', data)] : [])
    );
  };
  const type = box('ftyp', text(brand), u32(0), text('mif1'));
  if (inIdat) return concat(type, meta(0), box('mdat', text('pixels')));
  return concat(type, meta(type.length + meta(0).length + 8), box('mdat', data, text('pixels')));
};

const pictures: [string, string, Uint8Array][] = [
  ['jpeg', 'image/jpeg', jpeg()],
  [
    'png',
    'image/png',
    png(chunk('eXIf', exif()), chunk('iTXt', text(`XML:com.adobe.xmp\0\0\0\0\0${XMP}`))),
  ],
  ['webp', 'image/webp', webp()],
  ['webp with the header of a JPEG', 'image/webp', webp('Exif\0\0')],
  ['heic', 'image/heic', heic()],
  ['heic with its data in the header', 'image/heic', heic('heic', true)],
  ['avif', 'image/avif', heic('avif')],
  ['tiff', 'image/tiff', concat(exif(XMP), text('pixels'))],
];

const placed = (bytes: Uint8Array) => {
  const buffer = Buffer.from(bytes);
  return buffer.includes(PLACE) || buffer.includes(XMP_PLACE);
};
const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());
const { signal } = new AbortController();

pictures.forEach(([name, type, bytes]) => {
  const check = async (file: File) => {
    const left = Buffer.from(await bytesOf(file));
    assert.equal(placed(left), false, 'the place is gone');
    assert.ok(left.includes(CAMERA), 'the camera stays');
    assert.ok(left.includes('pixels'), 'the picture stays');
  };

  test(`a ${name} loses its place, whatever type it came with`, async () => {
    assert.ok(placed(bytes));
    await Promise.all(
      [type, '', 'application/octet-stream'].map(async (given) => {
        const file = await withoutPlace(new File([bytes as BlobPart], 'a', { type: given }));
        assert.equal(file.type, given);
        await check(file);
        assert.equal(await withoutPlace(file), file, 'nothing is left to take out');
      })
    );
  });

  test(`a ${name} kept as it is for a profile, a room or a pack loses its place`, async () => {
    const file = () => new File([bytes as BlobPart], 'a', { type });
    // No picture can be encoded here, so each is kept as it came.
    const prepared = await Promise.all([
      prepareAvatarMedia(file(), { optimize: true, signal }),
      prepareAvatarMedia(file(), { optimize: false, signal }),
      preparePackMedia(file(), { optimize: true, signal }),
      preparePackMedia(file(), { optimize: false, usage: 'avatar', signal }),
    ]);
    await Promise.all(prepared.map((media) => check(media.file)));
    prepared.forEach((media) => {
      assert.equal(media.outcome, 'original');
      assert.equal(media.info.size, media.file.size);
    });
  });
});

test('a picture over the preparation budget loses its place too', async () => {
  const file = new File([jpeg() as BlobPart, new Uint8Array(64 * 1024 * 1024)], 'a.jpg');
  const { file: kept, reason } = await preparePackMedia(file, { optimize: true, signal });
  assert.equal(reason, 'File exceeds preparation budget');
  assert.equal(placed((await bytesOf(kept)).subarray(0, 4096)), false);
});

test('a PNG drops metadata in text it cannot look into, and keeps other text', async () => {
  const file = new File(
    [
      png(
        chunk('zTXt', text('Raw profile type exif\0\0packed')),
        chunk('iTXt', text('XML:com.adobe.xmp\0\x01\0\0\0packed')),
        chunk('tEXt', text('exif:GPSLatitude\0packed')),
        chunk('tEXt', text('parameters\0a drawing'))
      ) as BlobPart,
    ],
    'a.png'
  );
  const left = Buffer.from(await bytesOf(await withoutPlace(file)));
  assert.equal(left.includes('packed'), false);
  assert.ok(left.includes('a drawing'));
});

test('other files are handed on as they are, and only their first bytes are read', async () => {
  const type = box('ftyp', text('isom'), u32(0), text('mp42'));
  await Promise.all(
    [type, text('%PDF-1.7'), new Uint8Array(), box('ftyp', text('isom'))].map(async (bytes) => {
      const file = new File([bytes as BlobPart], 'a');
      file.arrayBuffer = () => Promise.reject(new Error('read as a whole'));
      assert.equal(await withoutPlace(file), file);
    })
  );
});

test('a damaged picture is handed on', async () => {
  await Promise.all(
    pictures.map(async ([, , bytes]) => {
      const cut = new File([bytes.slice(0, 40) as BlobPart], 'a');
      assert.equal((await withoutPlace(cut)).size, 40);
    })
  );
});
