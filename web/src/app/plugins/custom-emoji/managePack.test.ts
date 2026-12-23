import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deleteRoomPack,
  resetPersonalPack,
  updateFavoritePacks,
  PackChangedError,
} from './managePack';
import { mergePackChanges, isPackDeleted } from '../../utils/media/mergePackChanges';
import { StateEvent } from '../../../types/matrix/room';
import { AccountDataEvent } from '../../../types/matrix/accountData';

const address = { roomId: '!room:example', stateKey: '' };
const original = { pack: { display_name: 'Cats' }, images: { cat: { url: 'mxc://example/cat' } } };

function fixture(current: object = original) {
  const writes: unknown[][] = [];
  let reads = 0;
  const mx = {
    getSafeUserId: () => '@test:example',
    http: {
      authedRequest: async () => {
        reads += 1;
        return current;
      },
    },
    getStateEvent: async (...args: unknown[]) => {
      assert.deepEqual(args, [address.roomId, StateEvent.PoniesRoomEmotes, address.stateKey]);
      reads += 1;
      return current;
    },
    sendStateEvent: async (...args: unknown[]) => {
      writes.push(args);
    },
    getAccountDataFromServer: async () => {
      reads += 1;
      return current;
    },
    setAccountData: async (...args: unknown[]) => {
      writes.push(args);
    },
  };
  return { mx: mx as any, writes, reads: () => reads };
}

test('room deletion writes exact empty content at the reviewed address, including an empty state key', async () => {
  const f = fixture();
  await deleteRoomPack(f.mx, address, original, () => true);
  assert.deepEqual(f.writes, [[address.roomId, StateEvent.PoniesRoomEmotes, {}, '']]);
  assert.deepEqual(original.images.cat, { url: 'mxc://example/cat' });
});

test('denied permission prevents reads/writes, and permission is rechecked after reading', async () => {
  const f = fixture();
  await assert.rejects(
    deleteRoomPack(f.mx, address, original, () => false),
    /may not delete/
  );
  assert.equal(f.reads(), 0);
  await assert.rejects(
    deleteRoomPack(f.mx, address, original, () => f.reads() === 0),
    /may not delete/
  );
  assert.equal(f.writes.length, 0);
});

test('changed pack requires renewed review; empty or missing pack is idempotent', async () => {
  const changed = fixture({
    ...original,
    images: { ...original.images, dog: { url: 'mxc://example/dog' } },
  });
  await assert.rejects(
    deleteRoomPack(changed.mx, address, original, () => true),
    PackChangedError
  );
  assert.equal(changed.writes.length, 0);
  const gone = fixture({});
  await deleteRoomPack(gone.mx, address, original, () => true);
  gone.mx.getStateEvent = async () => {
    throw Object.assign(new Error('Not found'), { errcode: 'M_NOT_FOUND' });
  };
  await deleteRoomPack(gone.mx, address, original, () => true);
  assert.equal(gone.writes.length, 0);
  gone.mx.getStateEvent = async () => {
    throw new Error('Offline');
  };
  await assert.rejects(
    deleteRoomPack(gone.mx, address, original, () => true),
    /Offline/
  );
});

test('personal reset clears metadata and images with a dedicated empty write', async () => {
  const f = fixture();
  await resetPersonalPack(f.mx, original);
  assert.deepEqual(f.writes, [[AccountDataEvent.PoniesUserEmotes, {}]]);
  const changed = fixture({ ...original, pack: { display_name: 'Dogs' } });
  await assert.rejects(resetPersonalPack(changed.mx, original), PackChangedError);
  const gone = fixture({});
  await resetPersonalPack(gone.mx, original);
  assert.equal(gone.writes.length, 0);
});

test('favorites changes preserve unrelated latest selections and extension fields', async () => {
  const current = {
    extension: 42,
    rooms: {
      [address.roomId]: { '': {}, other: { extension: true } },
      '!else:example': { more: {} },
    },
  };
  const f = fixture(current);
  await updateFavoritePacks(f.mx, [{ ...address, stateKey: 'new' }], [address]);
  assert.deepEqual(f.writes, [
    [
      AccountDataEvent.PoniesEmoteRooms,
      {
        extension: 42,
        rooms: {
          [address.roomId]: { other: { extension: true }, new: {} },
          '!else:example': { more: {} },
        },
      },
    ],
  ]);
  assert.ok(current.rooms[address.roomId]['']);
});

test('stale additions and metadata changes cannot resurrect deleted/reset packs', () => {
  const addition = {
    ...original,
    images: { ...original.images, dog: { url: 'mxc://example/dog' } },
  };
  assert.throws(() => mergePackChanges(original, addition, {}), /was deleted elsewhere/);
  assert.throws(
    () =>
      mergePackChanges(
        original,
        { ...original, pack: { ...original.pack, attribution: 'Artist' } },
        {}
      ),
    /was deleted elsewhere/
  );
  assert.equal(isPackDeleted(mergePackChanges({}, original, {})), false);
  assert.equal(isPackDeleted(mergePackChanges(original, {}, original)), false);
  const concurrent = { ...original, pack: { display_name: 'Renamed' } };
  assert.equal(mergePackChanges(original, addition, concurrent).pack?.display_name, 'Renamed');
});

test('favorites of a wrong shape are replaced, not a reason to fail', async () => {
  const odd = fixture({ extension: 42, rooms: 'none' });
  await updateFavoritePacks(odd.mx, [address], []);
  assert.deepEqual(odd.writes, [
    [
      AccountDataEvent.PoniesEmoteRooms,
      { extension: 42, rooms: { [address.roomId]: { '': {} } } },
    ],
  ]);
  const oddRoom = fixture({ rooms: { [address.roomId]: 'all' } });
  await updateFavoritePacks(oddRoom.mx, [], [address]);
  assert.deepEqual(oddRoom.writes, [
    [AccountDataEvent.PoniesEmoteRooms, { rooms: { [address.roomId]: 'all' } }],
  ]);
});
