import test from 'node:test';
import assert from 'node:assert/strict';
import type { Levels } from '../preferences/store';
import { optionsIn, switchesIn } from './options';

const LEVELS: Levels = {
  'levels.dm': 'sound',
  'levels.encryptedDm': 'silent',
  'levels.room': 'mark',
  'levels.encryptedRoom': 'off',
  'levels.userMention': 'sound',
  'levels.displayName': 'sound',
  'levels.username': 'sound',
  'levels.roomMention': 'silent',
  'levels.atRoom': 'silent',
  'levels.keyword': 'sound',
};
const room = { isDirect: false, encrypted: false };
const direct = { isDirect: true, encrypted: true };

test('the usual level of any message goes by the kind of chat and its encryption', () => {
  const now = (isDirect: boolean, encrypted: boolean) =>
    optionsIn('regular', LEVELS, { isDirect, encrypted }, true)[0].now;
  assert.deepEqual(
    [now(true, false), now(true, true), now(false, false), now(false, true)],
    ['Sound', 'Silent', 'Unread', 'Nothing']
  );
});

test('the usual level of mentions is one only where all that counts has the same', () => {
  const now = (levels: Levels, atRoom = true) => optionsIn('special', levels, room, atRoom)[0].now;
  assert.equal(now(LEVELS), 'Sound or Silent');
  // Where @room is just text, its level is none of the room's.
  assert.equal(now(LEVELS, false), 'Sound');
  assert.equal(now({ ...LEVELS, 'levels.keyword': 'off' }), 'Sound, Silent or Nothing');
  // Each half of a line counts.
  assert.equal(now({ ...LEVELS, 'levels.username': 'mark' }, false), 'Sound or Unread');
  assert.equal(
    now({ ...LEVELS, 'levels.roomMention': 'sound', 'levels.atRoom': 'sound' }),
    'Sound'
  );
});

test('a direct chat says other things than a room, and so does a device on its own', () => {
  const does = (of: typeof room) => optionsIn('regular', LEVELS, of, true).map((one) => one.does);
  assert.equal(does(room)[0], 'Follow your default for rooms.');
  assert.equal(does(direct)[0], 'Follow your default for direct messages.');
  assert.notEqual(does(room)[2], does(direct)[2]);
  const mutes = [room, direct].flatMap((of) =>
    [true, false].map((hereOnly) => switchesIn(of, hereOnly).mute)
  );
  assert.equal(new Set(mutes).size, 4);
  assert.match(mutes[0], /on this device/);
  assert.match(mutes[2], /on this device/);
});
