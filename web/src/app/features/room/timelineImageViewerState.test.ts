import test from 'node:test';
import assert from 'node:assert/strict';
import { ViewerTarget, beginShowing, failShowing, finishShowing } from './timelineImageViewerState';

const first: ViewerTarget = { eventId: '$first', alt: 'First', inGallery: true };
const second: ViewerTarget = { eventId: '$second', alt: 'Second', inGallery: true };

test('a picture that fails to load leaves the one on screen there', () => {
  const opened = finishShowing(first, { src: 'blob:first', ownedSrc: true });
  const moving = beginShowing(opened, second);
  // While the next one loads, the picture and its details stay.
  assert.equal(moving.src, 'blob:first');
  assert.equal(moving.eventId, '$first');
  assert.equal(moving.navigating, true);
  const failed = failShowing(moving);
  assert.equal(failed.src, 'blob:first');
  assert.equal(failed.eventId, '$first');
  assert.equal(failed.navigating, false);
  assert.equal(failed.failed, false);
  // Once it loads, it replaces the one on screen.
  const moved = finishShowing(second, { src: 'blob:second', ownedSrc: true });
  assert.equal(moved.eventId, '$second');
  assert.equal(moved.src, 'blob:second');
});

test('a picture opened that fails to load says so, and can be tried again', () => {
  const opening = beginShowing(null, first);
  assert.equal(opening.eventId, '$first');
  assert.equal(opening.src, undefined);
  const failed = failShowing(opening);
  assert.equal(failed.failed, true);
  const again = beginShowing(failed, first);
  assert.equal(again.failed, false);
  assert.equal(again.navigating, true);
});
