import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Arrived, firstFrameOf, startOf } from './movingPicture';

// Small pictures of three frames each.
const FILES = {
  gif: 'R0lGODlhBgACAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABgACAAACA4RvBQAh+QQACgAAACwAAAAABgACAAACA4yPBQAh+QQACgAAACwAAAAABgACAAACA4RvBQA7',
  webp: 'UklGRgQCAABXRUJQVlA4WAoAAAACAAAAFwAABwAAQU5JTQYAAAD/////AABBTk1G1gAAAAAAAAAAABcAAAcAAGQAAAJWUDggvgAAAPAEAJ0BKhgACAA/OYS6U68opaKwCAHgJwlsAJ0TJnYyXso+UAYAAjSFl6WUmpihwAD+5mCg1MpX/Q1vbeo3v378fzAAC6sEbP7cYcBxqWtRKI01+OhEo/+XxEhf7MFPLF7qY49yXG5Xi9mTawuQdo9j8klfisXcmFptvhiM2Dg+zULGZhsP5piju7latBSFwn0eZv9cB8/PXGbOuinbywTl+VU7f3//2SI+79doD+Dn5Xo5Gv6Kf8et4/eQAABBTk1GeAAAAAAAAAMAABcAAAEAAGQAAABWUDggYAAAAHQDAJ0BKhgAAgA/OYS5U4MAgAACcJbACdMoRwAB5mJmqEsecADicqfwyVNWv+WCjOZpxoJHXI1OY+6yxypeR9BhYIIYXAv/B20P9jP+DtpK/DnuN4/9Kx5Z+mrf95QAAEFOTUZ6AAAAAAAAAwAAFwAAAQAAZAAAAFZQOCBiAAAA1AMAnQEqGAACAD85hLlTgwCAAAJwlsAJ0yhHA3pNEAAOvXwnsi4AAPz3+6h9HYEF/2M2Z5+MLD3fvEDeb835pOLqnOyTLMf4O6PcZ0fwd3drcjHA9u/Us/REcD27+FQAAAA=',
};
const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

const chunk = (type: string, data: number[]) => {
  const { length } = data;
  return [0, 0, 0, length, ...Buffer.from(type), ...data, 1, 2, 3, 4];
};
const header = [137, 80, 78, 71, 13, 10, 26, 10];
const size = chunk('IHDR', [0, 0, 0, 24, 0, 0, 0, 8, 8, 6, 0, 0, 0]);
const apng = (frames: number) =>
  Uint8Array.from([
    ...header,
    ...size,
    ...chunk('acTL', [0, 0, 0, frames, 0, 0, 0, 0]),
    ...chunk('fcTL', [0]),
    ...chunk('IDAT', [1, 1, 1]),
    ...chunk('IDAT', [2, 2]),
    ...chunk('fcTL', [1]),
    ...chunk('fdAT', [3, 3, 3]),
    ...chunk('IEND', []),
  ]);
const png = Uint8Array.from([
  ...header,
  ...size,
  ...chunk('IDAT', [1, 1, 1]),
  ...chunk('IEND', []),
]);
const moving = { gif: bytesOf(FILES.gif), webp: bytesOf(FILES.webp), png: apng(3) };
const firstBytes = async (bytes: Uint8Array) => {
  const blob = firstFrameOf(bytes);
  return blob && new Uint8Array(await blob.arrayBuffer());
};

test('a moving picture is known from its beginning, and never taken for a still one', () => {
  Object.entries(moving).forEach(([kind, bytes]) => {
    let known: number | undefined;
    for (let length = 0; length <= bytes.length; length += 1) {
      const { moves } = startOf(bytes.subarray(0, length));
      assert.notEqual(moves, false, `${kind} at ${length}`);
      if (moves && known === undefined) known = length;
      if (known !== undefined) assert.equal(moves, true, `${kind} at ${length}`);
    }
    assert.ok(known !== undefined, kind);
    assert.equal(startOf(bytes, true).frames, 3, kind);
  });
  assert.ok(startOf(moving.webp.subarray(0, 30)).moves, 'a WebP says so at once');
});

test('a still picture is known from its beginning', () => {
  assert.equal(startOf(Uint8Array.from([0xff, 0xd8, 0xff, ...Array(12).fill(0)])).moves, false);
  // The chunk of the picture itself has begun, and nothing said that it moves.
  assert.equal(startOf(png.subarray(0, 8 + 25)).moves, undefined);
  assert.equal(startOf(png.subarray(0, 8 + 25 + 8)).moves, false);
  const plain = Uint8Array.from([...Buffer.from('RIFF\x10\0\0\0WEBPVP8 '), 4, 0, 0, 0, 0]);
  assert.equal(startOf(plain).moves, false);
});

test('a large file is looked into now and then, a small one with every part', () => {
  const arrived = new Arrived();
  const looks: number[] = [];
  for (let parts = 1; parts <= 640; parts += 1) {
    arrived.add(new Uint8Array(16 * 1024));
    if (arrived.worthLook()) looks.push(parts);
  }
  assert.deepEqual(looks.slice(0, 16), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  assert.ok(looks.length < 60, `${looks.length} looks`);
  looks.slice(16).forEach((parts, index) => assert.ok(parts <= looks[index + 15] * 1.125 + 1));
});

test('one frame alone does not move, whatever the file says', async () => {
  assert.equal(startOf(apng(1)).moves, false);
  const gif = (await firstBytes(moving.gif)) as Uint8Array;
  assert.equal(startOf(gif).moves, false);
  const webp = (await firstBytes(moving.webp)) as Uint8Array;
  assert.equal(startOf(webp, true).moves, false);
});

test('the first frame is a file of its own as soon as all of it is there', async () => {
  await Promise.all(
    Object.entries(moving).map(async ([kind, bytes]) => {
      const first = (await firstBytes(bytes)) as Uint8Array;
      let from = 0;
      while (!firstFrameOf(bytes.subarray(0, from))) from += 1;
      assert.ok(from < bytes.length, `${kind}: before the end`);
      assert.deepEqual(await firstBytes(bytes.subarray(0, from)), first, kind);
      const { width, height } = startOf(first, true);
      const whole = startOf(bytes, true);
      assert.deepEqual([width, height], [whole.width, whole.height], kind);
    })
  );
  const still = Buffer.from((await firstBytes(moving.png)) as Uint8Array).toString('latin1');
  assert.ok(!/acTL|fcTL|fdAT/.test(still));
  assert.equal(still.split('IDAT').length, 3, 'all parts of the picture');
});

test('damaged files end the reading', () => {
  const lies = Uint8Array.from(moving.png);
  lies.set([0xff, 0xff, 0xff, 0xff], 8);
  assert.equal(startOf(lies, true).moves, false);
  assert.equal(firstFrameOf(lies), undefined);
  assert.equal(startOf(new Uint8Array(5), true).moves, false);
  assert.equal(firstFrameOf(new Uint8Array(40)), undefined);
});
