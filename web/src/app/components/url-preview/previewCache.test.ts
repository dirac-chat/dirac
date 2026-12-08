import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import {
  cachedPreviewImage,
  cachedUrlPreview,
  imageKey,
  keepPreviewImage,
  keepTwitter,
  loadUrlPreview,
  previewOwner,
  twitterKey,
  twitterStatusCache,
  type PreviewCommand,
} from './previewCache';
import { retireSignIn, watchSignIns } from '../../state/signIns';

const revoked: string[] = [];
URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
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
  ({ account: USER, slot, signIn, phase: 'ready' }) as AccountSummary;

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
  assert.equal(keepPreviewImage(image, 'blob:kept'), true);

  listChange([summary('sign-in-x', 'slot-x')], []);

  assert.equal(twitterStatusCache.has(status), false);
  assert.equal(cachedPreviewImage(image), undefined);
  assert.ok(revoked.includes('blob:kept'), 'its blob URL is revoked');
  // An image that arrives afterward is not kept.
  assert.equal(keepPreviewImage(image, 'blob:late'), false);
});
