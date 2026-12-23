import { test } from 'node:test';
import assert from 'node:assert/strict';

import { passivePicture } from './sw-picture';

const answer = (type: string | undefined, status = 200) =>
  new Response('bytes', {
    status,
    headers: { ...(type ? { 'Content-Type': type } : {}), 'Cache-Control': 'no-store' },
  });

test('an image element gets a document as plain bytes', async () => {
  const types = [
    'image/svg+xml',
    'Image/SVG+XML; charset=utf-8',
    'text/xml',
    'application/xhtml+xml',
    'text/html',
  ];
  await Promise.all(
    types.map(async (type) => {
      const got = passivePicture(answer(type), 'image');
      assert.equal(got.headers.get('Content-Type'), 'application/octet-stream', type);
      assert.equal(got.headers.get('Cache-Control'), 'no-store');
      assert.equal(await got.text(), 'bytes');
    })
  );
  assert.equal(passivePicture(answer('text/html', 404), 'image').status, 404);
});

test('pictures, untyped answers and other requests are left as they are', () => {
  [undefined, 'image/png', 'image/webp', 'application/octet-stream'].forEach((type) => {
    const response = answer(type);
    assert.equal(passivePicture(response, 'image'), response);
  });
  // What the page fetches itself it checks itself, and saves as it is.
  const fetched = answer('image/svg+xml');
  assert.equal(passivePicture(fetched, ''), fetched);
});
