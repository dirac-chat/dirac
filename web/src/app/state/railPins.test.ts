import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { RailPins, pinnedSpaceIds, withPinChanges } from './railPins';

const account = '@alice:example.org';
const key = `railPinnedSpaces${account}`;

const storage = (value?: unknown) => {
  const kept = new Map<string, string>();
  if (value !== undefined) kept.set(key, JSON.stringify(value));
  return {
    kept,
    getItem: (name: string) => kept.get(name) ?? null,
    setItem: (name: string, text: string) => {
      kept.set(name, text);
    },
    removeItem: (name: string) => {
      kept.delete(name);
    },
  };
};

/** A homeserver holding one account's entry. */
const server = (roomIds?: string[]) => {
  const state = {
    content: (roomIds ? { room_ids: roomIds } : {}) as { room_ids?: string[] },
    writes: 0,
    down: false,
  };
  const io = {
    read: async () => {
      if (state.down) throw new Error('no connection');
      return state.content;
    },
    write: async (content: { room_ids?: string[] }) => {
      if (state.down) throw new Error('no connection');
      state.writes += 1;
      state.content = content;
    },
  };
  return { state, io };
};

const shown = (pins: RailPins, content: unknown) =>
  [...withPinChanges(pinnedSpaceIds(content), pins.getChanges())].sort();

test('a pin reaches the account and another device of it', async () => {
  const { state, io } = server();
  const here = new RailPins(account, storage());
  await here.set('!garden', true, io);
  assert.deepEqual(state.content.room_ids, ['!garden']);
  const there = new RailPins(account, storage());
  there.settle(pinnedSpaceIds(state.content));
  assert.deepEqual(shown(there, state.content), ['!garden']);
  here.settle(pinnedSpaceIds(state.content));
  // Unpinned there, it goes here as well.
  await there.set('!garden', false, io);
  there.settle(pinnedSpaceIds(state.content));
  here.settle(pinnedSpaceIds(state.content));
  assert.deepEqual(shown(here, state.content), []);
});

test('a pin another device takes back before the sync brought it does not stay', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pins = new RailPins(account, storage());
    const { io } = server();
    await pins.set('!garden', true, io);
    // Other news keeps it shown, so it does not flash.
    pins.settle(['!harbor']);
    assert.deepEqual(shown(pins, { room_ids: ['!harbor'] }), ['!garden', '!harbor']);
    mock.timers.tick(15_000);
    assert.deepEqual(shown(pins, { room_ids: ['!harbor'] }), ['!harbor']);
  } finally {
    mock.timers.reset();
  }
});

test('pins kept on the device alone join those of the account', async () => {
  const { state, io } = server(['!harbor']);
  const store = storage(['!garden']);
  const pins = new RailPins(account, store);
  assert.deepEqual(shown(pins, undefined), ['!garden']);
  await pins.send(io);
  assert.deepEqual(state.content.room_ids, ['!harbor', '!garden']);
  pins.settle(pinnedSpaceIds(state.content));
  assert.equal(pins.getChanges().size, 0);
  // Started again, the old pins are not added a second time.
  const again = new RailPins(account, store);
  await again.set('!garden', false, io);
  again.settle(pinnedSpaceIds(state.content));
  await new RailPins(account, store).send(io);
  assert.deepEqual(state.content.room_ids, ['!harbor']);
});

test('a pin made without a connection stays and is sent after a restart', async () => {
  const { state, io } = server(['!harbor']);
  state.down = true;
  const store = storage();
  const pins = new RailPins(account, store);
  pins.settle(['!harbor']);
  await pins.set('!garden', true, io);
  pins.stop();
  assert.deepEqual(shown(pins, state.content), ['!garden', '!harbor']);
  state.down = false;
  const again = new RailPins(account, store);
  assert.deepEqual(again.lastSeen(), ['!harbor']);
  await again.send(io);
  assert.deepEqual(state.content.room_ids, ['!harbor', '!garden']);
  again.settle(pinnedSpaceIds(state.content));
});

test('a change stays shown until the sync has it, and one changed back meanwhile is sent too', async () => {
  const { state, io } = server();
  const pins = new RailPins(account, storage());
  const first = pins.set('!garden', true, io);
  pins.set('!garden', false, io);
  pins.set('!harbor', true, io);
  await first;
  assert.deepEqual(state.content.room_ids, ['!harbor']);
  assert.deepEqual(shown(pins, undefined), ['!harbor']);
  pins.settle(['!harbor']);
  assert.equal(pins.getChanges().size, 0);
  // Nothing left to say, nothing written.
  const { writes } = state;
  await pins.send(io);
  assert.equal(state.writes, writes);
  pins.stop();
});
