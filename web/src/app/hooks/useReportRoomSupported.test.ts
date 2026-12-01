import assert from 'node:assert/strict';
import test from 'node:test';
import { reportRoomPath } from './useReportRoomSupported';

test('a room is reported where the homeserver takes reports', () => {
  assert.equal(
    reportRoomPath('!spam:example.org', false),
    '/_matrix/client/v3/rooms/!spam%3Aexample.org/report'
  );
  assert.equal(
    reportRoomPath('!spam:example.org', true),
    '/_matrix/client/unstable/org.matrix.msc4151/rooms/!spam%3Aexample.org/report'
  );
});
