import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { prefetchLinkPreviewsOf } from './prefetchLinkPreviews';

describe('prefetchLinkPreviewsOf', () => {
  it('enables plain rooms only when urlPreview and auto-load are on', () => {
    assert.deepEqual(
      prefetchLinkPreviewsOf({
        urlPreview: true,
        mediaAutoLoad: 'always',
        metered: false,
        encUrlPreview: { decided: false, show: false },
        hiddenMedia: [],
      }),
      {
        plain: true,
        encrypted: false,
        excludedRooms: [],
        excludedSenders: [],
      }
    );
  });

  it('requires decided && show for encrypted rooms', () => {
    assert.equal(
      prefetchLinkPreviewsOf({
        urlPreview: false,
        mediaAutoLoad: 'always',
        metered: false,
        encUrlPreview: { decided: false, show: true },
        hiddenMedia: [],
      }).encrypted,
      false
    );

    assert.equal(
      prefetchLinkPreviewsOf({
        urlPreview: false,
        mediaAutoLoad: 'always',
        metered: false,
        encUrlPreview: { decided: true, show: false },
        hiddenMedia: [],
      }).encrypted,
      false
    );

    assert.equal(
      prefetchLinkPreviewsOf({
        urlPreview: false,
        mediaAutoLoad: 'always',
        metered: false,
        encUrlPreview: { decided: true, show: true },
        hiddenMedia: [],
      }).encrypted,
      true
    );
  });

  it('disables both plain and encrypted when mediaAutoLoad gates media', () => {
    assert.deepEqual(
      prefetchLinkPreviewsOf({
        urlPreview: true,
        mediaAutoLoad: 'never',
        metered: false,
        encUrlPreview: { decided: true, show: true },
        hiddenMedia: ['room:!r:example.org', 'user:@bob:example.org'],
      }),
      {
        plain: false,
        encrypted: false,
        excludedRooms: [],
        excludedSenders: [],
      }
    );

    assert.deepEqual(
      prefetchLinkPreviewsOf({
        urlPreview: true,
        mediaAutoLoad: 'unmetered',
        metered: true,
        encUrlPreview: { decided: true, show: true },
        hiddenMedia: ['room:!r:example.org'],
      }),
      {
        plain: false,
        encrypted: false,
        excludedRooms: [],
        excludedSenders: [],
      }
    );
  });

  it('extracts sorted excluded rooms and senders and ignores unrelated hidden keys', () => {
    assert.deepEqual(
      prefetchLinkPreviewsOf({
        urlPreview: true,
        mediaAutoLoad: 'unmetered',
        metered: false,
        encUrlPreview: { decided: true, show: true },
        hiddenMedia: [
          'media:mxc://example.org/a',
          'url:https://example.org/x',
          'revealed:url:https://example.org/x',
          'room:!z:example.org',
          'room:!a:example.org',
          'user:@z:example.org',
          'user:@a:example.org',
          'room:',
          'user:',
        ],
      }),
      {
        plain: true,
        encrypted: true,
        excludedRooms: ['!a:example.org', '!z:example.org'],
        excludedSenders: ['@a:example.org', '@z:example.org'],
      }
    );
  });
});
