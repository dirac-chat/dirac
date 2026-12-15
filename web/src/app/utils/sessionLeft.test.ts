import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  announceSessionLeft,
  onSessionLeft,
  sessionLeftText,
  sessionLeftTitle,
} from './sessionLeft';

test('a session that is tried again says so', () => {
  const text = sessionLeftText({ account: 'a', userId: '@me:example.org' });
  assert.match(text, /^@me:example.org was removed/);
  assert.match(text, /tries again each time it starts/);
});

test('a session this device can never end says why, and that it is not tried again', () => {
  const text = sessionLeftText({ account: 'a', neverReached: true });
  assert.match(text, /^The account was removed/);
  assert.match(text, /does not use a secure connection/);
  assert.match(text, /will not try again/);
  assert.doesNotMatch(text, /tries again/);
});

test('a session left before anyone listened is told to the first listener, once', () => {
  announceSessionLeft({ account: '@a:example.org', userId: '@a:example.org', neverReached: true });
  const heard: string[] = [];
  const stop = onSessionLeft((left) => heard.push(left.userId ?? ''));
  assert.deepEqual(heard, ['@a:example.org']);
  announceSessionLeft({ account: '@b:example.org', userId: '@b:example.org' });
  assert.deepEqual(heard, ['@a:example.org', '@b:example.org']);
  stop();
  const later: string[] = [];
  onSessionLeft((left) => later.push(left.userId ?? ''))();
  assert.deepEqual(later, [], 'told once');
});

test('a deleted account says it was deleted, or that the homeserver did not confirm it', () => {
  const confirmed = { account: 'a', userId: '@me:example.org', deleted: 'confirmed' as const };
  assert.equal(sessionLeftTitle(confirmed), 'Account Deleted');
  assert.equal(
    sessionLeftText(confirmed),
    '@me:example.org was deleted by its homeserver and removed from this device.'
  );
  const unconfirmed = { ...confirmed, deleted: 'unconfirmed' as const };
  assert.equal(sessionLeftTitle(unconfirmed), 'Account Removed');
  assert.match(sessionLeftText(unconfirmed), /does not know whether its homeserver deleted it/);
  assert.equal(sessionLeftTitle({ account: 'a', ended: true }), 'Signed Out');
  assert.equal(sessionLeftTitle({ account: 'a' }), 'Session Still Open');
});
