import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';
import {
  CURRENT_PORTRAITS_LIMIT,
  lastKnownPortrait,
  portraitOwner,
  rememberPortrait,
} from './currentPortraits';
import { namePictureUrl } from './nameHue';
import { watchSignIns } from '../state/signIns';

const ROOM = '!room:example.org';
const SENDER = '@sender:example.org';
const owner = portraitOwner('@reader:example.org', 'sign-in-1');
const OLD = 'mxc://example.org/old';
const NEW = 'mxc://example.org/new';

test('a room opened again shows the picture its sender had when its members were last known', () => {
  // First visit: the member list had the new picture until the room was left.
  rememberPortrait(owner, ROOM, SENDER, NEW, 2_000);
  // Second visit, before the member list arrives: an event sent earlier still
  // carries the old picture.
  const lastKnown = lastKnownPortrait(owner, ROOM, SENDER, 1_000);
  assert.equal(namePictureUrl(undefined, { avatarUrl: OLD }, lastKnown), NEW);
});

test('an event sent after the members were last known shows its own, newer picture', () => {
  rememberPortrait(owner, ROOM, SENDER, OLD, 2_000);
  const lastKnown = lastKnownPortrait(owner, ROOM, SENDER, 3_000);
  assert.equal(lastKnown, undefined);
  assert.equal(namePictureUrl(undefined, { avatarUrl: NEW }, lastKnown), NEW);
});

test('a member known to have removed their picture shows none, not the event one', () => {
  rememberPortrait(owner, ROOM, SENDER, undefined, 2_000);
  const lastKnown = lastKnownPortrait(owner, ROOM, SENDER, 1_000);
  assert.equal(lastKnown, null);
  assert.equal(namePictureUrl(undefined, { avatarUrl: OLD }, lastKnown), undefined);
});

test('the member list, once there, decides', () => {
  rememberPortrait(owner, ROOM, SENDER, OLD, 2_000);
  assert.equal(
    namePictureUrl({ avatarUrl: NEW }, { avatarUrl: OLD }, lastKnownPortrait(owner, ROOM, SENDER)),
    NEW
  );
});

test('what one sign-in saw is not another sign-in or account’s', () => {
  rememberPortrait(owner, ROOM, SENDER, NEW, 2_000);
  assert.equal(
    lastKnownPortrait(portraitOwner('@reader:example.org', 'sign-in-2'), ROOM, SENDER),
    undefined
  );
  assert.equal(
    lastKnownPortrait(portraitOwner('@other:example.org', 'sign-in-3'), ROOM, SENDER),
    undefined
  );
});

test('a sign-in that ended takes what it saw with it', () => {
  const ended = portraitOwner('@leaving:example.org', 'sign-in-gone');
  rememberPortrait(ended, ROOM, SENDER, NEW, 2_000);
  let accounts = [
    { account: '@leaving:example.org', slot: 'slot-g', signIn: 'sign-in-gone', phase: 'ready' },
  ] as AccountSummary[];
  let changed: () => void = () => undefined;
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  accounts = [];
  changed();
  stop();
  assert.equal(lastKnownPortrait(ended, ROOM, SENDER), undefined);
  // Rows still mounted then write nothing back when they unmount.
  rememberPortrait(ended, ROOM, SENDER, NEW, 3_000);
  assert.equal(lastKnownPortrait(ended, ROOM, SENDER), undefined);
});

test('remembers a bounded number of senders, the least recently seen going first', () => {
  for (let i = 0; i <= CURRENT_PORTRAITS_LIMIT; i += 1)
    rememberPortrait(owner, ROOM, `@s${i}:example.org`, NEW, 2_000);
  assert.equal(lastKnownPortrait(owner, ROOM, '@s0:example.org'), undefined);
  assert.equal(lastKnownPortrait(owner, ROOM, `@s${CURRENT_PORTRAITS_LIMIT}:example.org`), NEW);
});
