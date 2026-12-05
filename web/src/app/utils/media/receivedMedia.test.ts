import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rasterImageType, receivedBlob, receivedBlobType, receivedImage } from './receivedMedia';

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
