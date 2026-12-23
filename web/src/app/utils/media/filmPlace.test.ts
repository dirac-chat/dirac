/* eslint-disable no-bitwise */
import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 as zlibCrc32 } from 'node:zlib';
import { HOST_PART, HostFile } from '../../../backend/hostFile';
import { withoutPlace } from './withoutPlace';

const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const text = (value: string) => new Uint8Array(Buffer.from(value, 'latin1'));
const u16 = (n: number) => Uint8Array.of((n >>> 8) & 255, n & 255);
const u32 = (n: number) => concat(u16(n >>> 16), u16(n & 0xffff));
const u64 = (n: number) => concat(u32(Math.floor(n / 2 ** 32)), u32(n % 2 ** 32));
const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());
const fileOf = (bytes: Uint8Array, name = 'a') => new File([bytes as BlobPart], name);
const cleaned = async (bytes: Uint8Array) =>
  Buffer.from(await bytesOf(await withoutPlace(fileOf(bytes))));

// Invented coordinates.
const PLACE = '+12.5822+021.7181/';
const XMP = `<rdf:Description exif:GPSLatitude="${PLACE}" xmp:Rating="5"/>`;

const box = (type: string, ...data: Uint8Array[]) => {
  const payload = concat(...data);
  return concat(u32(payload.length + 8), text(type), payload);
};
const count = (list: unknown[]) => u32(list.length);

type Track = { format: string; about?: string; samples: Uint8Array[] };

/** Two samples in the first chunk, one in each other. */
const track = ({ format, about = '', samples }: Track, chunkAt: number[]) =>
  box(
    'trak',
    box('tkhd', new Uint8Array(84)),
    box(
      'mdia',
      box(
        'minf',
        box(
          'stbl',
          box('stsd', u32(0), u32(1), box(format, text(about))),
          box('stsz', u32(0), u32(0), count(samples), ...samples.map((s) => u32(s.length))),
          box('stsc', u32(0), u32(2), ...[1, 2, 1, 2, 1, 1].map(u32)),
          box('co64', u32(0), count(chunkAt), ...chunkAt.map(u64))
        )
      )
    )
  );

const film = (tracks: Track[], { filler = 0, about = [] as Uint8Array[] } = {}) => {
  const type = box('ftyp', text('mp42'), u32(0), text('isom'));
  let at = type.length + 16 + filler;
  const chunks = tracks.map(({ samples }) => {
    const starts: number[] = [];
    samples.forEach((sample, index) => {
      if (index !== 1) starts.push(at);
      at += sample.length;
    });
    return starts;
  });
  const media = concat(...tracks.flatMap(({ samples }) => samples));
  return {
    head: concat(type, u32(1), text('mdat'), u64(16 + filler + media.length)),
    media,
    index: box(
      'moov',
      box('mvhd', new Uint8Array(100)),
      ...tracks.map((t, i) => track(t, chunks[i])),
      ...about
    ),
  };
};
const whole = ({ head, media, index }: ReturnType<typeof film>) => concat(head, media, index);

const VIDEO: Track = { format: 'avc1', samples: ['frame 1', 'frame 2', 'frame 3'].map(text) };

test('a film loses its place, and its pictures and sound stay as they are', async () => {
  const names = ['com.example.title', 'com.apple.quicktime.location.ISO6709'];
  const value = (item: Uint8Array, content: string) =>
    concat(u32(content.length + 24), item, box('data', u32(1), u32(0), text(content)));
  const about = [
    box(
      'meta',
      box('hdlr', new Uint8Array(24)),
      box('keys', u32(0), u32(2), ...names.map((name) => box('mdta', text(name)))),
      box('ilst', value(u32(1), 'boat'), value(u32(2), PLACE))
    ),
    box(
      'udta',
      box('\xa9xyz', u16(PLACE.length), u16(0), text(PLACE)),
      box('loci', u32(0), text(`boat\0${PLACE}`)),
      box('\xa9nam', text('a boat')),
      box('XMP_', text(XMP))
    ),
    box('uuid', Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex'), text(XMP)),
  ];
  const before = whole(film([VIDEO], { about }));
  const after = await cleaned(before);
  assert.equal(after.length, before.length);
  assert.equal(after.includes(PLACE), false);
  ['frame 1frame 2frame 3', 'a boat', 'xmp:Rating="5"', names[0]].forEach((kept) =>
    assert.ok(after.includes(kept), kept)
  );
  const same = whole(film([VIDEO]));
  const file = fileOf(same);
  assert.equal(await withoutPlace(file), file, 'one that says no place is handed on');
});

test('tracks that record the place go, those of the sender stay', async () => {
  const telemetry = (format: string, about = ''): Track => ({
    format,
    about,
    samples: [1, 2, 3, 4].map((n) => text(`${format} ${n} ${PLACE}`)),
  });
  const gone = [
    ...['gpmd', 'djmd', 'dbgi', 'rtmd', 'camm'].map((format) => telemetry(format)),
    telemetry('mebx', 'mdtacom.apple.quicktime.location.ISO6709'),
    { format: 'tx3g', samples: [text(`\0\x20GPS(${PLACE})`), text(PLACE), text(PLACE)] },
  ];
  const kept: Track[] = [
    VIDEO,
    { format: 'tx3g', samples: ['Hello', 'there', 'boat'].map(text) },
    { format: 'mebx', about: 'mdtacom.example.faces', samples: ['f1', 'f2', 'f3'].map(text) },
  ];
  const before = whole(film([kept[0], ...gone, ...kept.slice(1)]));
  const after = await cleaned(before);
  assert.equal(after.length, before.length);
  assert.equal(after.includes(PLACE), false);
  assert.equal(after.includes('gpmd'), false);
  kept.forEach(({ samples }) => assert.ok(after.includes(concat(...samples))));
  assert.equal(after.toString('latin1').split('trak').length - 1, kept.length);
});

test('a very large film is not read whole', async () => {
  const GIB = 1024 ** 3;
  const block = new Blob([new Uint8Array(64 * 1024 * 1024)]);
  const { head, media, index } = film([VIDEO, { format: 'gpmd', samples: [text(PLACE)] }], {
    filler: 3 * GIB,
    about: [box('udta', box('\xa9xyz', text(PLACE)))],
  });
  const file = new File(
    [head, ...Array<Blob>(48).fill(block), media, index] as BlobPart[],
    'a.mp4',
    { type: 'video/mp4' }
  );
  let read = 0;
  file.arrayBuffer = () => Promise.reject(new Error('read as a whole'));
  const { slice } = file;
  file.slice = (start, end, type) => {
    const part = slice.call(file, start, end, type);
    const { arrayBuffer } = part;
    part.arrayBuffer = () => {
      read += part.size;
      return arrayBuffer.call(part);
    };
    return part;
  };
  const result = await withoutPlace(file);
  assert.ok(read < 10_000, `${read} bytes read`);
  assert.equal(result.size, file.size);
  assert.equal(result.type, 'video/mp4');
  const end = Buffer.from(await bytesOf(result.slice(3 * GIB)));
  assert.equal(end.includes(PLACE), false);
  assert.ok(end.includes('frame 1frame 2frame 3'));
});

test('a film shared to the app is changed in its copy, a few bytes at a time', async () => {
  const bytes = whole(film([VIDEO], { about: [box('udta', box('\xa9xyz', text(PLACE)))] }));
  const calls: [string, any][] = [];
  const real = { fetch: globalThis.fetch, window: (globalThis as any).window };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const [, from, to] = /(\d+)-(\d+)/.exec(new Headers(init.headers).get('Range') ?? '')!;
    assert.ok(Number(to) - Number(from) < HOST_PART);
    return new Response(bytes.slice(Number(from), Number(to) + 1), { status: 206 });
  }) as typeof fetch;
  (globalThis as any).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => calls.push([command, args]),
    },
  };
  try {
    const file = new HostFile('4f0c', 'http://host.test/share/4f0c', 'a.mp4', '', bytes.length);
    assert.equal(await withoutPlace(file), file, 'it stays the host’s file');
  } finally {
    globalThis.fetch = real.fetch;
    (globalThis as any).window = real.window;
  }
  const [[command, { share, changes }], ...more] = calls;
  assert.deepEqual([command, share, more], ['plugin:dirac-host-tauri|amend_share', '4f0c', []]);
  const copy = Buffer.from(bytes);
  changes.forEach((change: { start: number; length: number; bytes?: string }) => {
    const data = change.bytes ? Buffer.from(change.bytes, 'base64') : Buffer.alloc(change.length);
    assert.equal(data.length, change.length);
    data.copy(copy, change.start);
  });
  assert.deepEqual(copy, await cleaned(bytes), 'the same as a file of the page');
});

const element = (id: number[], ...data: Uint8Array[]) => {
  const payload = concat(...data);
  return concat(Uint8Array.of(...id, 0x01), u64(payload.length).subarray(1), payload);
};
const tag = (name: string, value: string) =>
  element([0x67, 0xc8], element([0x45, 0xa3], text(name)), element([0x44, 0x87], text(value)));

test('a WebM or Matroska film loses its place, and its checksum is right again', async () => {
  const list = element([0x73, 0x73], tag('TITLE', 'a boat'), tag('LOCATION-eng', PLACE));
  const checksum = (data: Uint8Array) => element([0xbf], u32(zlibCrc32(data)).slice().reverse());
  const cluster = element([0x1f, 0x43, 0xb6, 0x75], text('frame 1'));
  const parts = (tags: Uint8Array) => [
    cluster,
    element([0x12, 0x54, 0xc3, 0x67], checksum(tags), tags),
    cluster,
  ];
  const header = element([0x1a, 0x45, 0xdf, 0xa3], text('header'));
  const unknownSize = Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, ...Array(7).fill(0xff));
  const films = [
    concat(header, element([0x18, 0x53, 0x80, 0x67], ...parts(list))),
    concat(header, unknownSize, ...parts(list)),
  ];
  await Promise.all(
    films.map(async (before) => {
      const after = await cleaned(before);
      assert.equal(after.length, before.length);
      assert.equal(after.includes(PLACE), false);
      assert.ok(after.includes('a boat'));
      assert.equal(after.toString('latin1').split('frame 1').length, 3);
      const start = after.indexOf(list.subarray(0, 3));
      const tags = after.subarray(start, start + list.length);
      assert.ok(after.includes(checksum(tags)), 'the checksum');
    })
  );
});

const segment = (marker: number, data: Uint8Array) =>
  concat(Uint8Array.of(0xff, marker), u16(data.length + 2), data);
const jpeg = (...blocks: Uint8Array[]) =>
  concat(
    Uint8Array.of(0xff, 0xd8),
    ...blocks,
    segment(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0)),
    Uint8Array.of(1, 0xff, 0, 2, 0xff, 0xd3, 3),
    segment(0xc4, text('table')),
    segment(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0)),
    text('pixels'),
    Uint8Array.of(0xff, 0xd9)
  );
const xmp = segment(0xe1, text(`http://ns.adobe.com/xap/1.0/\0${XMP}`));

test('what stands after a picture loses its place and stays where it was', async () => {
  const inside = whole(film([VIDEO], { about: [box('udta', box('\xa9xyz', text(PLACE)))] }));
  const picture = jpeg(xmp);
  const files = [
    concat(picture, picture, inside),
    concat(picture, text('MotionPhoto_Data'), inside, text('trailer')),
    concat(jpeg(), inside),
    concat(box('ftyp', text('heic'), u32(0), text('mif1')), box('mpvd', inside)),
  ];
  const alone = await cleaned(inside);
  await Promise.all(
    files.map(async (before) => {
      const after = await cleaned(before);
      assert.equal(after.length, before.length);
      assert.equal(after.includes(PLACE), false);
      assert.equal(after.indexOf(alone), Buffer.from(before).indexOf(inside));
    })
  );
});

test('the places in the caption of a JPEG go, the caption stays', async () => {
  const entry = (kind: number, value: string) =>
    concat(Uint8Array.of(0x1c, 2, kind), u16(value.length), text(value));
  const caption = concat(
    entry(5, 'a boat'),
    entry(90, 'Exampleton'),
    entry(101, 'Exampleland'),
    entry(120, 'on the water')
  );
  const block = (id: number, data: Uint8Array) =>
    concat(text('8BIM'), u16(id), u16(0), u32(data.length), data, new Uint8Array(data.length % 2));
  const named = `<x photoshop:City="Exampleton" photoshop:Credit="me"/>`;
  const extension = `http://ns.adobe.com/xmp/extension/\0${'0'.repeat(40)}${XMP}`;
  const before = jpeg(
    segment(
      0xed,
      concat(text('Photoshop 3.0\0'), block(0x03ed, text('odd')), block(0x0404, caption))
    ),
    segment(0xe1, text(`http://ns.adobe.com/xap/1.0/\0${named}`)),
    segment(0xe1, text(extension))
  );
  const after = await cleaned(before);
  assert.equal(after.length, before.length);
  ['Exampleton', 'Exampleland', PLACE].forEach((place) =>
    assert.equal(after.includes(place), false, place)
  );
  assert.ok(after.includes(concat(entry(5, 'a boat'), entry(120, 'on the water'))));
  assert.ok(after.includes('photoshop:Credit="me"'));
});

test('a GIF loses the place in its XMP, however that is packed', async () => {
  const head = concat(text('GIF89a'), new Uint8Array(7), Uint8Array.of(0x21, 0xff, 11));
  const trailer = Uint8Array.from({ length: 257 }, (_, i) => (i ? 256 - i : 1));
  const blocks: Uint8Array[] = [];
  const long = `<?xpacket?>${' '.repeat(230)}${XMP}`;
  for (let at = 0; at < long.length; at += 255) {
    const part = text(long.slice(at, at + 255));
    blocks.push(Uint8Array.of(part.length), part);
  }
  const files = [
    concat(head, text('XMP DataXMP'), text(XMP), trailer, Uint8Array.of(0), text('pixels')),
    concat(head, text('XMP DataXMP'), ...blocks, Uint8Array.of(0), text('pixels')),
  ];
  const [raw, packed] = await Promise.all(files.map(cleaned));
  assert.equal(raw.includes(PLACE), false);
  assert.ok(raw.includes(concat(trailer, Uint8Array.of(0), text('pixels'))));
  // The place spans two blocks: their lengths stay between.
  assert.equal(packed.includes(PLACE.slice(-6)), false);
  assert.equal(packed.length, files[1].length);
  const second = head.length + 11 + 1 + 255;
  assert.equal(packed[second], files[1][second]);
  assert.ok(packed.includes('pixels'));
});

test('damaged films are handed on', async () => {
  const good = whole(film([VIDEO], { about: [box('udta', box('\xa9xyz', text(PLACE)))] }));
  const wrongTable = whole(film([{ format: 'gpmd', samples: [text(PLACE)] }], { filler: 9999 }));
  await Promise.all(
    [good.slice(0, -4), wrongTable, concat(good.slice(0, 20), new Uint8Array(50))].map(
      async (bytes) => assert.deepEqual(await cleaned(bytes), Buffer.from(bytes))
    )
  );
});
