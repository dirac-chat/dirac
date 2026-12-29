import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnimatedThumbnailPrepResult } from '../../utils/media/animatedThumbnailTypes';
import type { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';
import type { TUploadItem } from '../../state/room/roomInputDrafts';
import {
  awaitMovingThumbnail,
  pictureThumbnailSize,
  prepareAttachment,
  thumbnailIsWorthIt,
} from './msgContent';

const itemOf = (file: File, thumbnail: AnimatedThumbnailPrepResult): TUploadItem => ({
  id: 'one',
  file,
  originalFile: file,
  metadata: { markedAsSpoiler: true },
  animatedThumbnail: thumbnail,
});

test('a sound and any other file say their name, type and size', async () => {
  const sound = new File(['abc'], 'song.ogg', { type: 'audio/ogg' });
  assert.deepEqual(await prepareAttachment(itemOf(sound, { status: 'idle' })), {
    content: {
      msgtype: 'm.audio',
      filename: 'song.ogg',
      body: 'song.ogg',
      info: { mimetype: 'audio/ogg', size: 3 },
    },
  });
  const list = new File(['ab'], 'list.txt', { type: 'text/plain' });
  const { content } = await prepareAttachment(itemOf(list, { status: 'idle' }));
  assert.equal(content.msgtype, 'm.file');
  assert.deepEqual(content.info, { mimetype: 'text/plain', size: 2 });
});

test('a thumbnail is no larger than its picture, and within its frame', () => {
  assert.deepEqual(pictureThumbnailSize(300, 200), [300, 200]);
  assert.deepEqual(pictureThumbnailSize(1600, 600), [800, 300]);
  assert.deepEqual(pictureThumbnailSize(600, 1200), [300, 600]);
  assert.deepEqual(pictureThumbnailSize(10_000, 1), [800, 1]);
});

test('a thumbnail goes along only where it saves something, or can be shown', () => {
  const kib = 1024;
  const png = (size: number) => ({ type: 'image/png', size });
  assert.equal(thumbnailIsWorthIt(png(32 * kib), 1), false);
  assert.equal(thumbnailIsWorthIt(png(100 * kib), 95 * kib), false);
  assert.equal(thumbnailIsWorthIt(png(100 * kib), 80 * kib), true);
  assert.equal(thumbnailIsWorthIt(png(2000 * kib), 1930 * kib), true);
  assert.equal(thumbnailIsWorthIt({ type: 'image/webp', size: 1 }, 5), true);
});

/** A maker whose waits answer one after the other. */
const makerOf = (answers: (AnimatedThumbnailPrepResult | undefined)[], isGettingOn = false) => {
  const did: string[] = [];
  let progress = 0;
  const maker = {
    did,
    has: () => true,
    start: () => did.push('start'),
    cancel: () => did.push('cancel'),
    getLatest: () => {
      if (isGettingOn) progress += 0.1;
      return { status: 'encoding', progress };
    },
    waitForResult: async (_id: string, ms: number) => {
      did.push(`wait ${ms}`);
      return answers.shift();
    },
  };
  return maker as typeof maker & AnimatedThumbnailWorkerClient;
};

test('the small moving picture is waited for, but not for ever', async () => {
  const item = itemOf(new File([''], 'a.gif'), { status: 'queued' });
  const ready = { status: 'success' } as AnimatedThumbnailPrepResult;
  assert.equal(await awaitMovingThumbnail(item, makerOf([ready])), ready);

  const stuck = makerOf([undefined]);
  assert.equal((await awaitMovingThumbnail(item, stuck)).status, 'failed');
  assert.deepEqual(stuck.did, ['wait 10000', 'cancel']);

  // One that got on has a little longer.
  const slow = makerOf([undefined, ready], true);
  assert.equal(await awaitMovingThumbnail(item, slow), ready);
  assert.deepEqual(slow.did, ['wait 10000', 'wait 3000']);

  // Nobody is left to make it.
  assert.equal((await awaitMovingThumbnail(item, undefined)).status, 'failed');
  assert.equal(await awaitMovingThumbnail({ ...item, animatedThumbnail: ready }, undefined), ready);
});
