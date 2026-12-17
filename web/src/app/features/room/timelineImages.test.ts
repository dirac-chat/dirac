import assert from 'node:assert/strict';
import test from 'node:test';
import { EventBody, EventItem, TimelineItem } from '../../../backend/protocol.gen';
import {
  downloadOf,
  galleryHolds,
  galleryThumbnailSize,
  timelineImages,
  timelineImageOf,
} from './timelineImages';

const NOON = new Date(2026, 0, 15, 12, 0, 0).getTime();

const event = (id: string, sender: string, body: EventBody): TimelineItem => {
  const item: EventItem = {
    id: `item-${id}`,
    eventId: `$${id}`,
    sender,
    senderNameAmbiguous: false,
    ts: NOON,
    isOwn: false,
    editable: false,
    edited: false,
    previousContents: [],
    canReply: true,
    highlighted: false,
    body,
    reactions: [],
    receipts: [],
  };
  return { kind: 'event', ...item };
};
const picture = (id: string, sender = '@a:test'): TimelineItem =>
  event(id, sender, {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.image', body: `${id}.png`, url: `mxc://test/${id}` },
  });
const removed = (id: string, sender = '@a:test'): TimelineItem =>
  event(id, sender, { t: 'redacted' });
const NO_ONE = new Set<string>();

test('the gallery leaves out pictures from ignored users', () => {
  const items = [picture('one'), picture('two', '@ignored:test'), picture('three')];
  assert.deepEqual(
    timelineImages(items, new Set(['@ignored:test'])).map((image) => image.eventId),
    ['$one', '$three']
  );
  assert.deepEqual(
    timelineImages(items).map((image) => image.eventId),
    ['$one', '$two', '$three']
  );
});

test('a picture leaves the gallery when it is removed or its sender ignored', () => {
  const before = [picture('one'), picture('two'), picture('three')];
  assert.equal(galleryHolds(before, NO_ONE, '$two'), true);
  // The same item, once removed.
  const after = [picture('one'), removed('two'), picture('three')];
  assert.equal(galleryHolds(after, NO_ONE, '$two'), false);
  assert.deepEqual(
    timelineImages(after).map((image) => image.eventId),
    ['$one', '$three']
  );
  assert.equal(galleryHolds(before, new Set(['@a:test']), '$two'), false);
  assert.equal(galleryHolds([picture('one')], NO_ONE, '$two'), false);
});

test("the viewer's Download saves the picture that was sent", () => {
  const image = timelineImageOf(
    event('sky', '@a:test', {
      t: 'message',
      eventType: 'm.room.message',
      content: {
        msgtype: 'm.image',
        body: 'sky.heic',
        url: 'mxc://test/sky',
        info: { mimetype: 'image/heic', size: 1234, w: 64, h: 64 },
      },
    })
  );
  assert.ok(image);
  const download = downloadOf(image, 'https://media.test/sky');
  assert.equal(download.src, 'https://media.test/sky');
  assert.equal(download.mimeType, 'image/heic');
  assert.equal(download.nameUrl, 'mxc://test/sky');
  assert.equal(download.body, 'sky.heic');
  assert.equal(download.size, 1234);
  assert.equal(download.kind, 'image');
});

test('gallery strip requests explicit thumbnails as files and originals at 192x192 scale', () => {
  // Explicit thumbnails (plain or encrypted) match ImageContent's Format::File.
  assert.equal(galleryThumbnailSize(true, false, false), undefined);
  assert.equal(galleryThumbnailSize(true, false, true), undefined);
  assert.equal(galleryThumbnailSize(true, true, true), undefined);
  // Plain originals without an explicit thumbnail use 192x192 scale.
  assert.deepEqual(galleryThumbnailSize(false, false, false), {
    width: 192,
    height: 192,
    resizeMethod: 'scale',
  });
  // Encrypted originals use 192x192 scale only when the host makes thumbnails locally.
  assert.equal(galleryThumbnailSize(false, true, false), undefined);
  assert.deepEqual(galleryThumbnailSize(false, true, true), {
    width: 192,
    height: 192,
    resizeMethod: 'scale',
  });
});
