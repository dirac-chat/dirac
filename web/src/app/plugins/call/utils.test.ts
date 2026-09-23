import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixCapabilities } from 'matrix-widget-api';
import { getCallCapabilities } from './utils';

const ROOM_ID = '!call:test';
const USER_ID = '@alice:test';
const DEVICE_ID = 'ALICEDEVICE';
const MEMBER = 'org.matrix.msc3401.call.member';

const caps = getCallCapabilities(ROOM_ID, USER_ID, DEVICE_ID);

test('grants the widget-api capabilities Element Call 0.26 requests', () => {
  [
    MatrixCapabilities.AlwaysOnScreen,
    MatrixCapabilities.MSC4039DownloadFile,
    MatrixCapabilities.MSC4157SendDelayedEvent,
    MatrixCapabilities.MSC4157UpdateDelayedEvent,
    MatrixCapabilities.MSC4407SendStickyEvent,
    MatrixCapabilities.MSC4407ReceiveStickyEvent,
    MatrixCapabilities.MSC4515RtcTransports,
    `org.matrix.msc2762.timeline:${ROOM_ID}`,
  ].forEach((cap) => assert.ok(caps.has(cap), cap));
});

test('does not grant capabilities Element Call does not request', () => {
  [
    MatrixCapabilities.MSC3846TurnServers,
    MatrixCapabilities.Screenshots,
    MatrixCapabilities.MSC4039UploadFile,
    MatrixCapabilities.MSC4533RtcLivekitGetToken,
    MatrixCapabilities.MSC4533RtcLivekitDelegateDelayedLeave,
    'org.matrix.msc2762.timeline:*',
  ].forEach((cap) => assert.ok(!caps.has(cap), cap));
});

test('call membership state keys are limited to our own user and device', () => {
  const sendState = Array.from(caps).filter((cap) =>
    cap.startsWith('org.matrix.msc2762.send.state_event:')
  );
  assert.deepEqual(
    sendState.sort(),
    [
      `org.matrix.msc2762.send.state_event:${MEMBER}#${USER_ID}`,
      `org.matrix.msc2762.send.state_event:${MEMBER}#${USER_ID}_${DEVICE_ID}_m.call`,
      `org.matrix.msc2762.send.state_event:${MEMBER}#_${USER_ID}_${DEVICE_ID}_m.call`,
    ].sort()
  );

  assert.ok(!caps.has(`org.matrix.msc2762.send.state_event:${MEMBER}`));
  assert.ok(!caps.has(`org.matrix.msc2762.send.state_event:${MEMBER}#@bob:test`));
  assert.ok(!caps.has(`org.matrix.msc2762.send.state_event:${MEMBER}#_@bob:test_BOBDEVICE_m.call`));
});

test('receives the room state Element Call reads', () => {
  ['m.room.create', 'm.room.name', 'm.room.member', 'm.room.encryption', MEMBER].forEach((type) =>
    assert.ok(caps.has(`org.matrix.msc2762.receive.state_event:${type}`), type)
  );
});

test('room and to-device event capabilities', () => {
  ['org.matrix.msc4075.call.notify', 'org.matrix.msc4075.rtc.notification'].forEach((type) =>
    assert.ok(caps.has(`org.matrix.msc2762.send.event:${type}`), type)
  );
  [
    'org.matrix.rageshake_request',
    'io.element.call.encryption_keys',
    'm.reaction',
    'm.room.redaction',
    'io.element.call.reaction',
    'org.matrix.msc4310.rtc.decline',
    'org.matrix.msc4143.rtc.member',
  ].forEach((type) => {
    assert.ok(caps.has(`org.matrix.msc2762.send.event:${type}`), `send ${type}`);
    assert.ok(caps.has(`org.matrix.msc2762.receive.event:${type}`), `receive ${type}`);
  });
  ['m.call.invite', 'io.element.call.encryption_keys'].forEach((type) => {
    assert.ok(caps.has(`org.matrix.msc3819.send.to_device:${type}`), `send ${type}`);
    assert.ok(caps.has(`org.matrix.msc3819.receive.to_device:${type}`), `receive ${type}`);
  });
  assert.ok(!caps.has('org.matrix.msc2762.send.event:m.room.message'));
});
