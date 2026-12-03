import test from 'node:test';
import assert from 'node:assert/strict';
import { Presence, currentPresence } from './useUserPresence';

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
