import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTurns, kindFromType, previewKind } from './filePreview';

// Made for the tests (a drawn gradient), no camera and no metadata.
const heic = readFileSync(
  new URL('../../../../tests/fixtures/share/gradient.heic', import.meta.url)
);

test('a type names the preview a file gets', () => {
  assert.equal(kindFromType('image/heic'), 'heic');
  assert.equal(kindFromType('image/HEIF; foo=bar'), 'heic');
  assert.equal(kindFromType('image/jpeg'), 'image');
  assert.equal(kindFromType('image/png'), 'image');
  assert.equal(kindFromType('video/mp4'), 'video');
  assert.equal(kindFromType(''), undefined);
  assert.equal(kindFromType('application/octet-stream'), undefined);
  assert.equal(kindFromType('application/pdf'), undefined);
});

test('a HEIC shared with a wrong or empty type is known by its bytes', async () => {
  assert.equal(await previewKind(new Blob([heic], { type: 'application/octet-stream' })), 'heic');
  assert.equal(await previewKind(new Blob([heic])), 'heic');
  assert.equal(await previewKind(new Blob([heic], { type: 'image/heic' })), 'heic');
  // Anything else without a picture type is a file.
  assert.equal(
    await previewKind(new Blob(['%PDF-1.7 not a picture'], { type: 'application/pdf' })),
    'none'
  );
  assert.equal(await previewKind(new Blob([new Uint8Array(3)])), 'none');
  // A file whose bytes can't be read is a file, not an error.
  assert.equal(
    await previewKind(new Blob([]), () => Promise.reject(new Error('unreadable'))),
    'none'
  );
});

test('an AVIF is drawn by the webview, never decoded as a HEIC', async () => {
  const avif = new Uint8Array(32);
  avif.set([0, 0, 0, 0x20], 0);
  avif.set(
    Array.from('ftypavif', (c) => c.charCodeAt(0)),
    4
  );
  avif.set(
    Array.from('mif1', (c) => c.charCodeAt(0)),
    16
  );
  assert.equal(await previewKind(new Blob([avif])), 'none');
  assert.equal(await previewKind(new Blob([avif], { type: 'image/avif' })), 'image');
});

test('previews are made one at a time, whatever the last one did', async () => {
  const turns = createTurns();
  const log: string[] = [];
  let running = 0;
  const job =
    (name: string, fails = false) =>
    async () => {
      running += 1;
      assert.equal(running, 1, 'two previews at once');
      log.push(`start ${name}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      log.push(`end ${name}`);
      running -= 1;
      if (fails) throw new Error(name);
      return name;
    };
  const results = await Promise.allSettled([
    turns(job('a')),
    turns(job('b', true)),
    turns(job('c')),
  ]);
  assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.deepEqual(
    results.map((one) => one.status),
    ['fulfilled', 'rejected', 'fulfilled']
  );
});
