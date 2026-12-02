import assert from 'node:assert/strict';
import test from 'node:test';
import { ChildContent } from './spaceChildren';
import { JoinRules, moveRoom, MoveIO } from './moveRoom';

type World = {
  children: Record<string, Record<string, ChildContent>>;
  rules: Record<string, JoinRules>;
  /** Writes that fail, as "space/child" or "rules/room". */
  failing?: string[];
  unreadable?: string[];
};

const fake = (w: World) => {
  const world = w;
  const writes: string[] = [];
  const io: MoveIO = {
    async readChildren(spaceId) {
      if (world.unreadable?.includes(spaceId)) throw new Error('M_FORBIDDEN');
      return new Map(Object.entries(world.children[spaceId] ?? {}));
    },
    async writeChild(spaceId, roomId, content) {
      if (world.failing?.includes(`${spaceId}/${roomId}`)) throw new Error('M_LIMIT_EXCEEDED');
      writes.push(`${spaceId}/${roomId}`);
      world.children[spaceId] = { ...world.children[spaceId], [roomId]: content };
    },
    async readJoinRules(roomId) {
      if (world.unreadable?.includes(`rules/${roomId}`)) throw new Error('M_FORBIDDEN');
      return world.rules[roomId];
    },
    async writeJoinRules(roomId, content) {
      if (world.failing?.includes(`rules/${roomId}`)) throw new Error('M_FORBIDDEN');
      writes.push(`rules/${roomId}`);
      world.rules[roomId] = content;
    },
    name: (roomId) => roomId.slice(1),
  };
  return { io, writes };
};

const via = ['example.org'];
const restricted = (...spaces: string[]): JoinRules => ({
  join_rule: 'restricted',
  allow: spaces.map((roomId) => ({ type: 'm.room_membership', room_id: roomId })),
});

const across = {
  roomId: '!hall',
  from: '!guild',
  to: '!annex',
  joinRule: 'restricted',
  orders: [
    { roomId: '!hall', order: 'b' },
    { roomId: '!dock', order: 'a' },
  ],
};

const world = (extra: Partial<World> = {}): World => ({
  children: {
    '!guild': { '!hall': { via, auto_join: true } },
    '!annex': { '!dock': { via, suggested: true } },
  },
  rules: { '!hall': restricted('!guild') },
  ...extra,
});

test('a room goes into the new space, then its rule follows, then it leaves the old one', async () => {
  const w = world();
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', 'rules/!hall', '!guild/!hall']);
  assert.deepEqual(w.children['!annex'], {
    '!hall': { via, auto_join: true, order: 'b' },
    '!dock': { via, suggested: true, order: 'a' },
  });
  assert.deepEqual(w.children['!guild']['!hall'], {});
  assert.deepEqual(w.rules['!hall'], restricted('!annex'));
});

test('a room the new space refuses stays where it was, and nothing else is written', async () => {
  const w = world({ failing: ['!annex/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /hall could not be added to annex, so nothing was changed/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(w.rules['!hall'], restricted('!guild'));
});

test('an order the new space refuses stops the move with the room still in the old space', async () => {
  const w = world({ failing: ['!annex/!dock'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /hall was added to annex and is still listed in guild, but the order in annex was not saved/
  );
  assert.deepEqual(writes, ['!annex/!hall']);
});

test('a rule that cannot follow the room keeps it listed in the old space', async () => {
  const w = world({ failing: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /hall was added to annex and is still listed in guild; who may join it was not changed/
  );
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock']);
  assert.deepEqual(w.children['!guild']['!hall'], { via, auto_join: true });
});

test('a rule that cannot be read stops a restricted room before it leaves the old space', async () => {
  const w = world({ unreadable: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(moveRoom(io, across), /who may join it was not changed/);
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock']);
});

test('an old space that refuses to let go says the room is in both', async () => {
  const w = world({ failing: ['!guild/!hall'] });
  const { io } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /still listed in guild: it could not be taken out of guild/
  );
  assert.deepEqual(w.rules['!hall'], restricted('!annex'));
});

test('a room that asks to knock through its spaces is treated as restricted', async () => {
  const w = world({
    rules: { '!hall': { ...restricted('!guild', '!wing'), join_rule: 'knock_restricted' } },
  });
  const { io } = fake(w);
  await moveRoom(io, { ...across, joinRule: 'knock_restricted' });
  assert.deepEqual(w.rules['!hall'], {
    ...restricted('!wing', '!annex'),
    join_rule: 'knock_restricted',
  });
});

test('the rule read fresh decides, not the one last known', async () => {
  const w = world({ rules: { '!hall': { join_rule: 'public' } } });
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', '!guild/!hall']);
  assert.deepEqual(w.rules['!hall'], { join_rule: 'public' });
});

test('a public room whose rule cannot be read still moves', async () => {
  const w = world({ unreadable: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await moveRoom(io, { ...across, joinRule: 'public' });
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', '!guild/!hall']);
});

test('an old space that cannot be read stops the move before any write', async () => {
  const w = world({ unreadable: ['!guild'] });
  const { io, writes } = fake(w);
  await assert.rejects(moveRoom(io, across), /M_FORBIDDEN/);
  assert.deepEqual(writes, []);
});

test('within one space only the orders change', async () => {
  const w = world();
  const { io, writes } = fake(w);
  await moveRoom(io, {
    ...across,
    to: '!annex',
    from: '!annex',
    roomId: '!dock',
    orders: [{ roomId: '!dock', order: 'c' }],
  });
  assert.deepEqual(writes, ['!annex/!dock']);
  assert.deepEqual(w.children['!annex']['!dock'], { via, suggested: true, order: 'c' });
});

test('a space that lists the room already keeps its own event, and only the order changes', async () => {
  const w = world();
  w.children['!annex']['!hall'] = { via: ['annex.example.org'], suggested: true, 'org.example': 1 };
  const { io } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(w.children['!annex']['!hall'], {
    via: ['annex.example.org'],
    suggested: true,
    'org.example': 1,
    order: 'b',
  });
});

test('a space whose link to the room was removed takes the old space event, not the empty one', async () => {
  const w = world();
  w.children['!annex']['!hall'] = {};
  const { io } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(w.children['!annex']['!hall'], { via, auto_join: true, order: 'b' });
});

test('a link removed since the lobby was drawn is not brought back by a new order', async () => {
  const w = world();
  w.children['!annex']['!dock'] = {};
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(writes, ['!annex/!hall', 'rules/!hall', '!guild/!hall']);
  assert.deepEqual(w.children['!annex']['!dock'], {});
});

test('a room dragged within a space that no longer lists it is not listed again', async () => {
  const w = world();
  w.children['!annex']['!dock'] = {};
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, {
      ...across,
      from: '!annex',
      roomId: '!dock',
      orders: [{ roomId: '!dock', order: 'c' }],
    }),
    /annex no longer lists dock, so nothing was changed/
  );
  assert.deepEqual(writes, []);
});
