import assert from 'node:assert/strict';
import test from 'node:test';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { MediaFailureCause } from '../../../utils/diagnostics';
import { PictureFile, PictureInfo, givesWay, planPicture } from './pictureFiles';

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

const plan = (asked: Asked = {}) => {
  const { name = 'boat.png', mimeType, info, encInfo } = asked;
  const { reducedMotion = false, smallCopies = true } = asked;
  const { files, ...rest } = planPicture(
    { name, url: URL, mimeType, info, encInfo },
    {
      address: (mxc, copy) =>
        mxc.startsWith('mxc://') ? `${mxc}${copy ? ` ${copy.width}x${copy.height}` : ''}` : null,
      preference: smallCopies ? preference : undefined,
      reducedMotion,
      madeHere: 'madeHere' in asked ? asked.madeHere : false,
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
  assert.deepEqual(
    plan().files.map(({ kind }) => kind),
    ['copy', 'whole']
  );
});

test('where no small ones are wanted, only the picture itself is asked for', () => {
  assert.deepEqual(plan({ smallCopies: false }).asks, [URL]);
  assert.deepEqual(plan({ smallCopies: false, info: { thumbnail_url: OWN } }).asks, [URL]);
  assert.deepEqual(gif({ smallCopies: false, reducedMotion: true }).asks, [URL]);
});

test('its own small picture comes first, however it is sealed', () => {
  assert.deepEqual(plan({ info: { thumbnail_url: OWN } }).asks, [OWN, COPY, URL]);
  const info = {
    thumbnail_file: { ...sealed, url: OWN },
    thumbnail_url: 'mxc://example.org/x',
    thumbnail_info: { mimetype: 'image/webp' },
  };
  const { asks, files } = plan({ info, encInfo: sealed, mimeType: 'image/png' });
  assert.deepEqual(asks, [OWN, URL]);
  assert.deepEqual([files[0].encInfo, files[0].mimeType], [info.thumbnail_file, 'image/webp']);
  assert.deepEqual([files[1].encInfo, files[1].mimeType], [sealed, 'image/png']);
});

test('no homeserver is asked for a copy of an encrypted picture', () => {
  assert.deepEqual(plan({ encInfo: sealed }).asks, [URL]);
  assert.deepEqual(plan({ encInfo: sealed, reducedMotion: true }).asks, [URL]);
  // The host makes them on this device.
  assert.deepEqual(plan({ encInfo: sealed, madeHere: true }).asks, [COPY, URL]);
});

test('an encrypted picture waits until the host has said whether it makes copies', () => {
  const waits = (asked: Asked) => plan({ madeHere: undefined, ...asked }).waits;
  assert.equal(waits({ encInfo: sealed }), true);
  assert.equal(waits({ encInfo: sealed, info: { thumbnail_url: OWN } }), false);
  assert.equal(waits({}), false);
  assert.equal(waits({ encInfo: sealed, madeHere: false }), false);
});

test('what moves and says that it is light is asked for as itself', () => {
  const { asks, animated } = gif();
  assert.deepEqual([asks, animated], [[URL], true]);
  assert.deepEqual(plan({ info: { ...GIF, is_animated: true } }).asks, [URL]);
  // Its measures need not be told, only its bytes.
  assert.deepEqual(gif({ info: { ...GIF, w: undefined } }).asks, [URL]);
});

test('what moves and does not say how heavy it is, or is too heavy, stands still', () => {
  const sizes: PictureInfo[] = [
    {},
    { ...GIF, size: undefined },
    { ...GIF, size: 8 * 1024 * 1024 + 1 },
    { ...GIF, w: 5000, h: 4001 },
    { ...GIF, size: 'small' as unknown as number },
  ];
  sizes.forEach((info) => {
    const { asks, animated } = gif({ info });
    assert.deepEqual([asks, animated], [[COPY, URL], true], JSON.stringify(info));
  });
  assert.deepEqual(gif({ info: { ...GIF, w: 5000, h: 4000 } }).asks, [URL]);
});

test('a message that says its picture stands still is believed', () => {
  const { asks, animated } = gif({ info: { ...GIF, is_animated: false } });
  assert.deepEqual([asks, animated], [[COPY, URL], false]);
});

test('with less motion a still copy is asked for', () => {
  assert.deepEqual(gif({ reducedMotion: true }).asks, [COPY, URL]);
  assert.deepEqual(gif({ reducedMotion: true, encInfo: sealed }).asks, [URL]);
});

test('a small picture that cannot move is passed over for one that does', () => {
  const small = (mimetype?: string): PictureInfo => ({
    ...GIF,
    thumbnail_url: OWN,
    thumbnail_info: { mimetype },
  });
  ['image/png', 'image/JPEG; q=1'].forEach((type) =>
    assert.deepEqual(gif({ info: small(type) }).asks, [URL], type)
  );
  assert.deepEqual(gif({ info: small('image/webp') }).asks, [OWN, URL]);
  assert.deepEqual(gif({ info: small() }).asks, [OWN, URL]);
  // It stands in for one that stands still itself.
  assert.deepEqual(gif({ info: { ...small('image/png'), size: 60_000_000 } }).asks, [
    OWN,
    COPY,
    URL,
  ]);
});

test('an address that is none is known to be so, and what is no address is left out', () => {
  assert.deepEqual(plan({ info: { thumbnail_url: 'https://example.org/a.png' } }).asks, [
    null,
    COPY,
    URL,
  ]);
  assert.deepEqual(plan({ info: { thumbnail_url: 5 as unknown as string } }).asks, [COPY, URL]);
});

test('a copy that fails gives way, and the own small picture only where it is none', () => {
  const next = (kind: PictureFile['kind'], cause: MediaFailureCause) =>
    givesWay({ src: URL, kind }, cause);
  const causes = ['http-404', 'network', 'undecodable', 'not-a-picture', 'too-large'] as const;
  const after = (kind: PictureFile['kind']) =>
    causes.filter((cause) => next(kind, cause as MediaFailureCause));
  assert.deepEqual(after('copy'), ['http-404', 'network', 'undecodable', 'not-a-picture']);
  assert.deepEqual(after('own'), ['not-a-picture']);
  assert.deepEqual(after('whole'), []);
});
