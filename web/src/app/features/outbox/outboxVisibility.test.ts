import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { outboxEntryVisibilityDelay } from './outboxVisibility';

const pendingText = { kind: 'text', status: 'preparing', createdAt: 10_000 } as const;
const pendingMedia = { ...pendingText, kind: 'media' } as const;

describe('outboxEntryVisibilityDelay', () => {
  it('hides text and sticker sends throughout the first two seconds', () => {
    assert.equal(outboxEntryVisibilityDelay(pendingText, 10_000), 2_000);
    assert.equal(outboxEntryVisibilityDelay(pendingText, 11_999), 1);
  });

  it('shows a text send still pending at two seconds', () => {
    assert.equal(outboxEntryVisibilityDelay(pendingText, 12_000), 0);
  });

  it('hides a quick attachment and shows one still pending at one second', () => {
    assert.equal(outboxEntryVisibilityDelay(pendingMedia, 10_000), 1_000);
    assert.equal(outboxEntryVisibilityDelay(pendingMedia, 10_999), 1);
    assert.equal(outboxEntryVisibilityDelay(pendingMedia, 11_000), 0);
  });

  it('shows a failed send of either kind immediately', () => {
    assert.equal(outboxEntryVisibilityDelay({ ...pendingText, status: 'failed' }, 10_000), 0);
    assert.equal(outboxEntryVisibilityDelay({ ...pendingMedia, status: 'failed' }, 10_000), 0);
  });

  it('shows a message the user took back immediately', () => {
    assert.equal(outboxEntryVisibilityDelay({ ...pendingText, status: 'withdrawn' }, 10_000), 0);
  });

  it('shows an attachment paused for an upload retry immediately', () => {
    assert.equal(outboxEntryVisibilityDelay({ ...pendingMedia, retryAt: 12_000 }, 10_000), 0);
  });

  it('shows journal entries immediately even on a quick reload', () => {
    assert.equal(outboxEntryVisibilityDelay({ ...pendingText, restored: true }, 10_100), 0);
    assert.equal(outboxEntryVisibilityDelay({ ...pendingMedia, restored: true }, 10_100), 0);
  });
});
