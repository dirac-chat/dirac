import test from 'node:test';
import assert from 'node:assert/strict';
import { Presence, currentPresence, profileBadge } from './useUserPresence';

test('an answer shows as current until it could not be asked again', () => {
  assert.equal(currentPresence({ presence: 'online', stale: false }), Presence.Online);
  assert.equal(currentPresence({ presence: 'unavailable', stale: false }), Presence.Unavailable);
  assert.equal(currentPresence({ presence: 'offline', stale: false }), Presence.Offline);
  // A check that failed, or a homeserver that stopped answering: the old
  // answer is no longer shown, as if none had come.
  assert.equal(currentPresence({ presence: 'online', stale: true }), undefined);
  assert.equal(currentPresence({ presence: 'unknown', stale: false }), undefined);
  assert.equal(currentPresence(undefined), undefined);
});

test('a profile shows a badge for every user the homeserver has presence for', () => {
  const offline = { presence: Presence.Offline, active: false };
  assert.equal(profileBadge(undefined), undefined);
  // Offline and nothing more: a user who never had presence.
  assert.equal(profileBadge(offline), undefined);
  const lastSeen = { ...offline, lastActiveTs: 1_700_000_000_000 };
  assert.equal(profileBadge(lastSeen), lastSeen);
  // A status message without a last activity, as some homeservers send it.
  const withStatus = { ...offline, status: 'On a train' };
  assert.equal(profileBadge(withStatus), withStatus);
  const online = { presence: Presence.Online, active: true };
  assert.equal(profileBadge(online), online);
});
