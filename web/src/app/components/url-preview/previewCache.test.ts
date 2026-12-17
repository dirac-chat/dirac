import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import {
  __setPreviewImageCacheLimitsForTesting,
  cachedPreviewImage,
  cachedUrlPreview,
  dropPreviewImage,
  forgetPreviews,
  getPreviewImageCacheStats,
  imageKey,
  keepPreviewImage,
  keepTwitter,
  loadUrlPreview,
  onPreviewImageDropped,
  previewOwner,
  twitterKey,
  twitterStatusCache,
  type PreviewCommand,
} from './previewCache';
import { retireSignIn, watchSignIns } from '../../state/signIns';
import { holdObjectUrl, objectUrlAlive, objectUrlFor } from '../../utils/media/objectUrls';

const revoked: string[] = [];
URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
};
let made = 0;
URL.createObjectURL = () => {
  made += 1;
  return `blob:test/${made}`;
};

const USER = '@reader:example.org';
const LINK = 'https://news.example.com/story';
const TS = Date.UTC(2026, 10, 2, 9);

/** A homeserver that answers previews with `title`, counting the asks. */
const homeserver = (title: string) => {
  const asked: string[] = [];
  const command: PreviewCommand = async (_method, params) => {
    asked.push(params.path);
    return { 'og:title': title };
  };
  return { asked, command };
};

/** Ends the sign-ins listed as `before` and not `after`, as every tab hears it. */
const listChange = (before: AccountSummary[], after: AccountSummary[]) => {
  let accounts = before;
  let changed: () => void = () => undefined;
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  accounts = after;
  changed();
  stop();
};

const summary = (signIn: string, slot: string) =>
  ({ account: USER, slot, signIn, phase: 'ready' } as AccountSummary);

test('a new sign-in of the same user asks its homeserver again after a removal', async () => {
  const first = previewOwner(USER, 'sign-in-1');
  const old = homeserver('Old title');
  await loadUrlPreview(old.command, first, LINK, TS);
  assert.deepEqual(cachedUrlPreview(first, LINK, TS), { 'og:title': 'Old title' });

  // The account is removed (here or in another tab), then signed in again.
  listChange([summary('sign-in-1', 'slot-1')], [summary('sign-in-2', 'slot-2')]);

  assert.equal(cachedUrlPreview(first, LINK, TS), undefined, 'the old answer is gone');
  const second = previewOwner(USER, 'sign-in-2');
  assert.equal(cachedUrlPreview(second, LINK, TS), undefined, 'and not shown to the new one');
  const fresh = homeserver('New title');
  assert.deepEqual(await loadUrlPreview(fresh.command, second, LINK, TS), {
    'og:title': 'New title',
  });
  assert.equal(fresh.asked.length, 1, 'its homeserver is asked');
});

test('another account signed in beside it asks its own homeserver', async () => {
  const mine = previewOwner(USER, 'sign-in-a');
  const theirs = previewOwner('@other:example.org', 'sign-in-b');
  await loadUrlPreview(homeserver('Mine').command, mine, LINK, TS);
  assert.equal(cachedUrlPreview(theirs, LINK, TS), undefined);
});

test('an answer that comes after its sign-in ended is not kept', async () => {
  const owner = previewOwner(USER, 'sign-in-late');
  let answer: (value: unknown) => void = () => undefined;
  const command: PreviewCommand = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const pending = loadUrlPreview(command, owner, LINK, TS);
  retireSignIn('sign-in-late');
  answer({ 'og:title': 'Late' });
  await pending;
  assert.equal(cachedUrlPreview(owner, LINK, TS), undefined);
});

test('the X and image caches of a sign-in go when it ends', () => {
  const owner = previewOwner(USER, 'sign-in-x');
  const status = twitterKey(owner, 'https://api.fxtwitter.com/status/1');
  keepTwitter(twitterStatusCache, status, { text: 'Hello' });
  const image = imageKey(owner, 'https://one.example.org/_matrix/media/thumb', null);
  assert.equal(keepPreviewImage(image, new Blob(['kept'])), true);

  listChange([summary('sign-in-x', 'slot-x')], []);

  assert.equal(twitterStatusCache.has(status), false);
  assert.equal(cachedPreviewImage(image), undefined);
  // A card still showing it keeps its own object URL: nothing is revoked here.
  assert.deepEqual(revoked, []);
  // An image that arrives afterward is not kept.
  assert.equal(keepPreviewImage(image, new Blob(['late'])), false);
});

test('an image the cache makes room past keeps the object URL a card shows it by', () => {
  const owner = previewOwner(USER, 'sign-in-full');
  const shown = new Blob(['shown']);
  const first = imageKey(owner, 'https://one.example.org/_matrix/media/first', null);
  assert.equal(keepPreviewImage(first, shown), true);
  // A card shows it by an object URL it holds.
  const url = objectUrlFor(shown);
  const release = holdObjectUrl(url);
  // A room full of links: the first image leaves the cache.
  for (let i = 0; i < 120; i += 1) {
    keepPreviewImage(
      imageKey(owner, `https://one.example.org/_matrix/media/${i}`, null),
      new Blob([`${i}`])
    );
  }
  assert.equal(cachedPreviewImage(first), undefined);
  assert.equal(revoked.includes(url), false, 'the shown URL is not revoked');
  assert.equal(objectUrlAlive(url), true);
  release();
});

test('an image that could not be shown is dropped, and the cards showing it hear it', () => {
  const owner = previewOwner(USER, 'sign-in-drop');
  const bad = new Blob(['not a picture']);
  const key = imageKey(owner, 'https://one.example.org/_matrix/media/bad', null);
  keepPreviewImage(key, bad);
  let heard = 0;
  const stop = onPreviewImageDropped(key, () => {
    heard += 1;
  });
  dropPreviewImage(new Blob(['another']));
  assert.equal(heard, 0);
  dropPreviewImage(bad);
  assert.equal(heard, 1);
  assert.equal(cachedPreviewImage(key), undefined);
  stop();
});

test('imageCache enforces total byte cap, per-entry cap, and LRU order', () => {
  const owner = previewOwner(USER, 'sign-in-bytes');
  __setPreviewImageCacheLimitsForTesting({ maxEntries: 60, maxEntryBytes: 15, maxBytes: 25 });
  try {
    const k1 = imageKey(owner, 'https://one.example.org/1', null);
    const k2 = imageKey(owner, 'https://one.example.org/2', null);
    const k3 = imageKey(owner, 'https://one.example.org/3', null);
    const kBig = imageKey(owner, 'https://one.example.org/big', null);

    // Oversized single entry is not cached, but returns true (sign-in is still active).
    assert.equal(keepPreviewImage(kBig, new Blob(['x'.repeat(20)])), true);
    assert.equal(cachedPreviewImage(kBig), undefined);

    assert.equal(keepPreviewImage(k1, new Blob(['a'.repeat(10)])), true);
    assert.equal(keepPreviewImage(k2, new Blob(['b'.repeat(10)])), true);
    // Touch k1 so k2 becomes the oldest entry.
    assert.notEqual(cachedPreviewImage(k1), undefined);

    // Adding 10 more bytes exceeds maxBytes (25), evicting k2 while keeping k1 and k3.
    assert.equal(keepPreviewImage(k3, new Blob(['c'.repeat(10)])), true);
    assert.equal(cachedPreviewImage(k2), undefined);
    assert.notEqual(cachedPreviewImage(k1), undefined);
    assert.notEqual(cachedPreviewImage(k3), undefined);
    assert.ok(getPreviewImageCacheStats().bytes <= 25);

    forgetPreviews(USER, 'sign-in-bytes');
    assert.equal(cachedPreviewImage(k1), undefined);
    assert.equal(cachedPreviewImage(k3), undefined);
  } finally {
    __setPreviewImageCacheLimitsForTesting(undefined);
  }
});
