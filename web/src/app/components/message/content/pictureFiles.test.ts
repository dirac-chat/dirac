import assert from 'node:assert/strict';
import test from 'node:test';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { PictureInfo, planPicture } from './pictureFiles';

const URL = 'mxc://example.org/boat';
const OWN = 'mxc://example.org/small';
const sealed = { v: 'v2' } as unknown as EncryptedAttachmentInfo;
const preference = { width: 300, height: 400, resizeMethod: 'scale' } as const;

type Asked = {
  name?: string;
  mimeType?: string;
  info?: PictureInfo;
  encInfo?: EncryptedAttachmentInfo;
  reducedMotion?: boolean;
  madeHere?: boolean;
  smallCopies?: boolean;
};

const plan = ({
  name = 'boat.png',
  mimeType,
  info,
  encInfo,
  reducedMotion = false,
  madeHere = false,
  smallCopies = true,
}: Asked = {}) => {
  const { files, ...rest } = planPicture(
    { name, url: URL, mimeType, info, encInfo },
    {
      address: (mxc, copy) =>
        mxc.startsWith('mxc://') ? `${mxc}${copy ? ` ${copy.width}x${copy.height}` : ''}` : null,
      preference: smallCopies ? preference : undefined,
      reducedMotion,
      madeHere,
    }
  );
  return { ...rest, asks: files.map(({ src }) => src), files };
};

const COPY = `${URL} 300x400`;
const GIF = { mimetype: 'image/gif', w: 300, h: 200, size: 50_000 };
const gif = (more: Asked = {}) =>
  plan({ name: 'boat.gif', mimeType: 'image/gif', info: GIF, ...more });

test('a picture is asked for as a small copy, then as itself', () => {
  assert.deepEqual(plan().asks, [COPY, URL]);
  assert.deepEqual(plan({ smallCopies: false }).asks, [URL]);
});

test('its own small picture comes first, however it is sealed', () => {
  assert.deepEqual(plan({ info: { thumbnail_url: OWN } }).asks, [OWN, COPY, URL]);
  const info = { thumbnail_file: { ...sealed, url: OWN }, thumbnail_url: 'mxc://example.org/x' };
  const { asks, files } = plan({ info, encInfo: sealed });
  assert.deepEqual(asks, [OWN, URL]);
  assert.equal(files[0].encInfo, info.thumbnail_file);
  assert.equal(files[1].encInfo, sealed);
});

test('no homeserver is asked for a copy of an encrypted picture', () => {
  assert.deepEqual(plan({ encInfo: sealed }).asks, [URL]);
  assert.deepEqual(plan({ encInfo: sealed, reducedMotion: true }).asks, [URL]);
  // The host makes them on this device.
  assert.deepEqual(plan({ encInfo: sealed, madeHere: true }).asks, [COPY, URL]);
});

test('what moves and says that it is light is asked for as itself', () => {
  assert.deepEqual([gif().asks, gif().moves], [[URL], true]);
  assert.deepEqual(plan({ info: { ...GIF, is_animated: true } }).asks, [URL]);
});

test('what moves and does not say so, or is heavy, stands still', () => {
  const sizes: PictureInfo[] = [
    {},
    { ...GIF, size: undefined },
    { ...GIF, w: undefined },
    { ...GIF, size: 8 * 1024 * 1024 + 1 },
    { ...GIF, w: 5000, h: 4001 },
    { ...GIF, size: 'small' as unknown as number },
  ];
  sizes.forEach((info) => {
    const { asks, moves, animated } = gif({ info });
    assert.deepEqual([asks, moves, animated], [[COPY, URL], false, true], JSON.stringify(info));
  });
  // Also where small copies are turned off.
  assert.deepEqual(gif({ info: {}, smallCopies: false }).asks, [COPY, URL]);
});

test('with less motion a still copy is asked for', () => {
  assert.deepEqual(gif({ reducedMotion: true }).asks, [COPY, URL]);
  assert.deepEqual(gif({ reducedMotion: true, encInfo: sealed }).asks, [URL]);
});

test('a small picture that moves itself is taken for a large one that does', () => {
  const info: PictureInfo = {
    ...GIF,
    thumbnail_url: OWN,
    thumbnail_info: { mimetype: 'image/webp', is_animated: true },
  };
  const { asks, moves } = gif({ info: { ...info, size: 60_000_000 } });
  assert.deepEqual([asks, moves], [[OWN, COPY, URL], true]);
  // One that stands still is not.
  assert.deepEqual(gif({ info: { ...info, thumbnail_info: undefined } }).asks, [URL]);
});

test('an address that is none is left out', () => {
  assert.deepEqual(plan({ info: { thumbnail_url: 'https://example.org/a.png' } }).asks, [
    COPY,
    URL,
  ]);
  assert.deepEqual(plan({ info: { thumbnail_url: 5 as unknown as string } }).asks, [COPY, URL]);
});
