import assert from 'node:assert/strict';
import test from 'node:test';

import type { Notification } from '../../backend/protocol.gen';
import { isSealed, notificationBody } from './body';

const message: Notification = {
  roomId: '!crew:example.org',
  eventId: '$1',
  sender: '@bo:example.org',
  senderName: 'Bo',
  type: 'm.room.message',
  content: {},
  sound: true,
  highlight: false,
  text: 'Boots on?',
};

test('a notification says what the message says, after its sender in a room', () => {
  assert.equal(notificationBody(message, true, true), 'Boots on?');
  assert.equal(notificationBody(message, false, true), 'Bo: Boots on?');
  assert.equal(notificationBody({ ...message, senderName: ' ' }, false, true), 'bo: Boots on?');
});

test('with Show Message Content off it only says who sent it', () => {
  [true, false].forEach((direct) =>
    assert.equal(notificationBody(message, direct, false), 'New inbox notification from Bo')
  );
});

test('a message this device cannot read yet is told apart', () => {
  assert.equal(isSealed(message), false);
  assert.equal(isSealed({ ...message, type: 'm.room.encrypted' }), true);
});
