import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomSummary } from '../../backend/protocol.gen';
import { awaitCreatedRoom, isCreatedRoomAwaited, settleCreatedRooms } from './createdRooms';

const list = (...roomIds: string[]) => ({
  get: (roomId: string) =>
    roomIds.includes(roomId) ? ({ roomId } as unknown as RoomSummary) : undefined,
});

test('a created room is awaited until the room list has it, and not again after', () => {
  awaitCreatedRoom('@me:one', '!new', list('!old'));
  assert.equal(isCreatedRoomAwaited('@me:one', '!new'), true);
  assert.equal(isCreatedRoomAwaited('@me:one', '!old'), false);

  settleCreatedRooms('@me:one', list('!old'));
  assert.equal(isCreatedRoomAwaited('@me:one', '!new'), true);

  settleCreatedRooms('@me:one', list('!old', '!new'));
  assert.equal(isCreatedRoomAwaited('@me:one', '!new'), false);

  // Left later: it is gone from the list, and not awaited.
  settleCreatedRooms('@me:one', list('!old'));
  assert.equal(isCreatedRoomAwaited('@me:one', '!new'), false);
});

test('a room the sync brought before the creation was answered is not awaited', () => {
  awaitCreatedRoom('@me:two', '!new', list('!new'));
  assert.equal(isCreatedRoomAwaited('@me:two', '!new'), false);
});

test('a created room is awaited for the account that created it alone', () => {
  awaitCreatedRoom('@me:three', '!new', list());
  assert.equal(isCreatedRoomAwaited('@me:four', '!new'), false);
  settleCreatedRooms('@me:four', list('!new'));
  assert.equal(isCreatedRoomAwaited('@me:three', '!new'), true);
});
