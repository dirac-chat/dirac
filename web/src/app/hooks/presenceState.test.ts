import test from 'node:test';
import assert from 'node:assert/strict';
import { Presence, currentPresence, presenceForGrouping, profileBadge } from './presenceState';

test('the last answer shows until a newer one comes', () => {
  assert.equal(currentPresence({ presence: 'online', stale: false }), Presence.Online);
  assert.equal(currentPresence({ presence: 'unavailable', stale: false }), Presence.Unavailable);
  assert.equal(currentPresence({ presence: 'offline', stale: false }), Presence.Offline);
  // A check that failed, or a homeserver that stopped answering: the last
  // answer stays, as Dirac 1.9 kept the last presence its sync brought, and
  // nobody moves to "Offline" for a failed request.
  assert.equal(currentPresence({ presence: 'online', stale: true }), Presence.Online);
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

test('a held list groups as it last did, so that no row moves under the pointer', () => {
  const before = new Map([['@a:x.org', Presence.Offline]]);
  const now = new Map([['@a:x.org', Presence.Online]]);
  assert.equal(presenceForGrouping(now, true, before), before);
  assert.equal(presenceForGrouping(now, false, before), now);
  // Nothing grouped yet: the current one.
  assert.equal(presenceForGrouping(now, true, undefined), now);
});
