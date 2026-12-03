import assert from 'node:assert/strict';
import test from 'node:test';
import { GALLERY_KEEP_MARGIN, oneAtATime, tilesToRelease } from './galleryThumbnails';

const later = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('tasks run one at a time, in order', async () => {
  const queue = oneAtATime();
  const log: string[] = [];
  const first = later();
  const a = queue(async () => {
    log.push('a starts');
    await first.promise;
    log.push('a ends');
    return 'a';
  });
  const b = queue(async () => {
    log.push('b starts');
    return 'b';
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(log, ['a starts']);
  first.resolve();
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepEqual(log, ['a starts', 'a ends', 'b starts']);
});

test('a task aborted before its turn does not run, and a failure does not stop the rest', async () => {
  const queue = oneAtATime();
  const ran: string[] = [];
  const controller = new AbortController();
  const failing = queue(async () => {
    ran.push('failing');
    throw new Error('offline');
  });
  const skipped = queue(async () => {
    ran.push('skipped');
    return 'skipped';
  }, controller.signal);
  controller.abort();
  const after = queue(async () => {
    ran.push('after');
    return 'after';
  });
  await assert.rejects(failing);
  assert.equal(await skipped, null);
  assert.equal(await after, 'after');
  assert.deepEqual(ran, ['failing', 'after']);
});

test('the strip lets go of pictures of tiles scrolled away, and of tiles that left it', () => {
  const held: [string, number][] = [
    ['far-before', 40 - GALLERY_KEEP_MARGIN - 1],
    ['near-before', 40 - GALLERY_KEEP_MARGIN],
    ['drawn', 45],
    ['near-after', 50 + GALLERY_KEEP_MARGIN],
    ['far-after', 50 + GALLERY_KEEP_MARGIN + 1],
    ['gone', -1],
  ];
  assert.deepEqual(tilesToRelease(held, 40, 50), ['far-before', 'far-after', 'gone']);
  // However far the strip scrolls, it holds the drawn tiles and a margin.
  const many = Array.from({ length: 500 }, (_, index): [string, number] => [`${index}`, index]);
  const kept = 500 - tilesToRelease(many, 200, 210).length;
  assert.equal(kept, 11 + 2 * GALLERY_KEEP_MARGIN);
});
