import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NotAPictureError,
  asPicture,
  rasterImageType,
  receivedBlob,
  receivedBlobType,
  receivedImage,
} from './receivedMedia';

test('download and document readers get opaque bytes regardless of the advertised MIME type', async () => {
  const types = [
    'image/svg+xml',
    'application/pdf',
    'text/html',
    'application/xhtml+xml',
    'image/png',
  ];
  await Promise.all(
    types.map(async (type) => {
      const original = new Blob(['received bytes'], { type });
      assert.equal(receivedBlobType(type, 'download'), 'application/octet-stream');
      const result = receivedBlob(original, 'download');
      assert.equal(result.type, 'application/octet-stream');
      assert.equal(await result.text(), await original.text());
    })
  );
});

test('playback keeps recognized passive media types and discards document types', () => {
  assert.equal(receivedBlobType('Video/WebM; codecs=vp8', 'playback'), 'video/webm');
  assert.equal(receivedBlobType('audio/ogg', 'playback'), 'audio/ogg');
  assert.equal(receivedBlobType('image/svg+xml', 'playback'), 'application/octet-stream');
  assert.equal(receivedBlobType('text/html', 'playback'), 'application/octet-stream');
  assert.equal(receivedBlobType('application/pdf', 'playback'), 'application/octet-stream');
});

test('an image can bypass rasterization only when its byte signature is a raster type', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
    'base64'
  );
  assert.equal(rasterImageType(png), 'image/png');
  assert.equal(rasterImageType(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(
    rasterImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    undefined
  );
  const image = await receivedImage(new Blob([png], { type: 'text/html' }));
  assert.equal(image.type, 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
});

test('a picture is told by its bytes, and goes by the type they name', async () => {
  const kinds: [string, number[] | string][] = [
    ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ['image/jpeg', [0xff, 0xd8, 0xff, 0xe0]],
    ['image/gif', 'GIF89a'],
    ['image/x-icon', [0x00, 0x00, 0x01, 0x00, 0x01, 0x00]],
    ['image/jxl', [0xff, 0x0a, 0x00]],
    ['image/heic', '\0\0\0\x18ftypheic'],
    ['image/heic', '\0\0\0\x18ftypmif1'],
  ];
  await Promise.all(
    kinds.map(async ([type, start]) => {
      const head = typeof start === 'string' ? start : new Uint8Array(start);
      const file = new Blob([head, new Uint8Array(64)], { type: 'image/svg+xml' });
      const picture = await asPicture(file);
      assert.equal(picture.type, type);
      assert.equal(picture.size, file.size);
    })
  );
});

test('an SVG is no picture to show, whatever type it came with', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
  const files = [
    svg,
    `<?xml version="1.0"?><!-- ${'drawn '.repeat(200)} -->${svg}`,
    `\uFEFF\n ${svg}`,
    '<!doctype html><title>page</title>',
    `<!--ftypavif-->${svg}`,
    `<!--ftypheic-->${svg}`,
    '',
  ];
  const types = ['image/svg+xml', 'image/png', 'image/heic', 'text/html', ''];
  await Promise.all(
    files.flatMap((file) =>
      types.flatMap((type) =>
        [asPicture, receivedImage].map((read) =>
          assert.rejects(read(new Blob([file], { type })), NotAPictureError, `${type}: ${file}`)
        )
      )
    )
  );
});
