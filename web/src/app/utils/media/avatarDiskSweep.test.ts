// Pictures saved on the device for a sign-in the account list no longer
// holds go, against fake-indexeddb.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { makeMediaClient } from './mediaClient';
import { avatarKeys } from './loadAvatarMedia';
import { readAvatarMedia, writeAvatarMedia } from '../avatar-media-store';
import { watchSignIns } from '../../state/signIns';
import './avatarImages';

const OPTIONS = { size: 64, animated: false, authentication: true };
const MXC = 'mxc://example.org/portrait';
const USER = '@reader:example.org';

test('a later sign-in of the same user never reads pictures an earlier one saved', () => {
  const before = makeMediaClient('https://example.org', USER, 'slot-1', 'sign-in-old');
  const after = makeMediaClient('https://example.org', USER, 'slot-2', 'sign-in-new');
  assert.notEqual(avatarKeys(before, MXC, OPTIONS).disk, avatarKeys(after, MXC, OPTIONS).disk);
});

test('pictures saved for a sign-in that is not listed go at the first look at the list', async () => {
  const old = makeMediaClient('https://example.org', USER, 'slot-1', 'sign-in-old');
  const now = makeMediaClient('https://example.org', USER, 'slot-2', 'sign-in-new');
  const oldKey = avatarKeys(old, MXC, OPTIONS).disk;
  const nowKey = avatarKeys(now, MXC, OPTIONS).disk;
  const { epoch } = await readAvatarMedia(oldKey);
  await writeAvatarMedia(oldKey, new Blob(['old']), epoch ?? 0);
  await writeAvatarMedia(nowKey, new Blob(['now']), epoch ?? 0);
  assert.ok((await readAvatarMedia(oldKey)).blob);

  // The removal of the old sign-in was cut off before the page cleared its
  // pictures; at the next start the list holds the new sign-in only.
  watchSignIns(
    () => [
      { account: USER, slot: 'slot-2', signIn: 'sign-in-new', phase: 'ready' } as AccountSummary,
    ],
    () => () => undefined
  )();
  // The sweep runs in its own transaction.
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  assert.equal((await readAvatarMedia(oldKey)).blob, undefined);
  assert.ok((await readAvatarMedia(nowKey)).blob);
});
