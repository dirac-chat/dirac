import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { ChildContent } from './spaceChildren';
import { JoinRules, moveAllow, moveRoom, MoveIO } from './moveRoom';

type World = {
  children: Record<string, Record<string, ChildContent>>;
  rules: Record<string, JoinRules | undefined>;
  /** Writes that fail, as "space/child" or "rules/room". */
  failing?: string[];
  /** Reads that fail, as "space/child" or "rules/room". */
  unreadable?: string[];
  /** Runs before a write, as another admin acting meanwhile. */
  before?: (write: string) => void;
};

const fake = (w: World) => {
  const world = w;
  const writes: string[] = [];
  const io: MoveIO = {
    async readChild(spaceId, roomId) {
      if (world.unreadable?.includes(`${spaceId}/${roomId}`)) throw new Error('M_FORBIDDEN');
      return world.children[spaceId]?.[roomId];
    },
    async writeChild(spaceId, roomId, content) {
      world.before?.(`${spaceId}/${roomId}`);
      if (world.failing?.includes(`${spaceId}/${roomId}`)) throw new Error('M_FORBIDDEN');
      writes.push(`${spaceId}/${roomId}`);
      world.children[spaceId] = { ...world.children[spaceId], [roomId]: content };
    },
    async readJoinRules(roomId) {
      if (world.unreadable?.includes(`rules/${roomId}`)) throw new Error('M_FORBIDDEN');
      return world.rules[roomId];
    },
    async writeJoinRules(roomId, content) {
      world.before?.(`rules/${roomId}`);
      if (world.failing?.includes(`rules/${roomId}`)) throw new Error('M_FORBIDDEN');
      writes.push(`rules/${roomId}`);
      world.rules[roomId] = content;
    },
    name: (roomId) => roomId.slice(1),
  };
  return { io, writes };
};

const via = ['example.org'];
const member = (roomId: string) => ({ type: 'm.room_membership', room_id: roomId });
const restricted = (...spaces: string[]): JoinRules => ({
  join_rule: 'restricted',
  allow: spaces.map(member),
});
const may = { from: true, to: true, joinRule: true };

const across = {
  roomId: '!hall',
  from: '!guild',
  to: '!annex',
  joined: true,
  joinRule: 'restricted',
  orders: [
    { roomId: '!hall', order: 'b' },
    { roomId: '!dock', order: 'a' },
  ],
  may,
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
    /hall was added to annex and is still listed in guild\. Who may join it was not changed/
  );
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock']);
  assert.deepEqual(w.children['!guild']['!hall'], { via, auto_join: true });
});

test('a rule the homeserver will not show stops the move before anything is written', async () => {
  // What a room allows cannot be told, so the old link must stay.
  const w = world({ unreadable: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, { ...across, joinRule: undefined }),
    /could not be read, so it was not moved/
  );
  await assert.rejects(
    moveRoom(io, { ...across, joinRule: 'public' }),
    /could not be read, so it was not moved/
  );
  assert.deepEqual(writes, []);
});

test('no rule at the homeserver while the room was last seen restricted stops the move', async () => {
  const w = world({ rules: {} });
  const { io, writes } = fake(w);
  await assert.rejects(moveRoom(io, across), /could not be found/);
  assert.deepEqual(writes, []);
});

test('a rule that became Invite Only meanwhile is not overwritten with the old restricted one', async () => {
  const w = world();
  // Changed after the first read and before the rule is written.
  w.before = (write) => {
    if (write === '!annex/!dock') w.rules['!hall'] = { join_rule: 'invite' };
  };
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(w.rules['!hall'], { join_rule: 'invite' });
  assert.equal(writes.includes('rules/!hall'), false);
});

test('allow entries are told apart by type and room', () => {
  const other = { type: 'org.example.grant', room_id: '!annex' };
  const keep = { type: 'org.example.grant', room_id: '!guild' };
  assert.deepEqual(
    moveAllow([member('!guild'), other, keep, member('!wing')], '!guild', '!annex'),
    [other, keep, member('!wing'), member('!annex')]
  );
});

test('the account must be able to change both spaces and the rule before anything is written', async () => {
  const cases = [
    [{ ...may, from: false }, /may not change what guild lists/],
    [{ ...may, to: false }, /may not change what annex lists/],
    [{ ...may, joinRule: false }, /may not change who may join it/],
    [{ ...may, joinRule: undefined }, /could not be told/],
  ] as const;
  await Promise.all(
    cases.map(async ([permissions, message]) => {
      const { io, writes } = fake(world());
      await assert.rejects(moveRoom(io, { ...across, may: permissions }), message);
      assert.deepEqual(writes, []);
    })
  );
});

test('a public room moves without the right to change its rule', async () => {
  const w = world({ rules: { '!hall': { join_rule: 'public' } } });
  const { io, writes } = fake(w);
  await moveRoom(io, { ...across, joinRule: 'public', may: { ...may, joinRule: false } });
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', '!guild/!hall']);
});

test('the rule read fresh decides, not the one last synced', async () => {
  const w = world({ rules: { '!hall': { join_rule: 'public' } } });
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', '!guild/!hall']);
  assert.deepEqual(w.rules['!hall'], { join_rule: 'public' });
});

test('an old space that refuses to let go, after access changed, says so and what to do', async () => {
  const w = world({ failing: ['!guild/!hall'] });
  const { io } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /Who may join it has already changed: members of annex can join it through the space, members of guild no longer can\. Use Remove in its menu in guild/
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

test('an old space that cannot be read stops the move before any write', async () => {
  const w = world({ unreadable: ['!guild/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(moveRoom(io, across), /could not be read, so nothing was changed/);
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

test('a link removed while the move goes on is not brought back by a new order', async () => {
  const w = world();
  w.before = (write) => {
    if (write === '!annex/!hall') w.children['!annex']['!dock'] = {};
  };
  const { io, writes } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(writes, ['!annex/!hall', 'rules/!hall', '!guild/!hall']);
  assert.deepEqual(w.children['!annex']['!dock'], {});
});

test('fields another admin wrote while the move goes on are kept', async () => {
  const w = world();
  w.before = (write) => {
    if (write === '!annex/!hall') w.children['!annex']['!dock'] = { via, 'org.example': 'theirs' };
  };
  const { io } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(w.children['!annex']['!dock'], { via, 'org.example': 'theirs', order: 'a' });
});

test('an order retried after a rate limit starts from what the homeserver has then', async () => {
  const w = world();
  let limited = false;
  w.before = (write) => {
    if (write === '!annex/!dock' && !limited) {
      limited = true;
      w.children['!annex']['!dock'] = { via, 'org.example': 'theirs' };
      throw new BackendError({
        code: 'matrix',
        message: 'slow down',
        matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 1 },
      });
    }
  };
  const { io } = fake(w);
  await moveRoom(io, across);
  assert.deepEqual(w.children['!annex']['!dock'], { via, 'org.example': 'theirs', order: 'a' });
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

test('a join rule event without a rule stops the move before anything is written', async () => {
  const w = world({ rules: { '!hall': {} } });
  const { io, writes } = fake(w);
  await assert.rejects(moveRoom(io, { ...across, joinRule: 'public' }), /could not be told/);
  assert.deepEqual(writes, []);
});

test('a room that became open to members of its old space while the move went on stays listed there', async () => {
  const w = world({ rules: { '!hall': { join_rule: 'public' } } });
  w.before = (write) => {
    if (write === '!annex/!dock') w.rules['!hall'] = restricted('!guild');
  };
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, { ...across, joinRule: 'public' }),
    /only members of its spaces may join it now, and annex is not among them, so it was left in guild/
  );
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock']);
  assert.deepEqual(w.children['!guild']['!hall'], { via, auto_join: true });
});

test('for a room the account left, the rule its space shows decides, not the one from when it left', async () => {
  // The homeserver still shows the rule from when the account left.
  const w = world({ rules: { '!hall': { join_rule: 'public' } } });
  const { io, writes } = fake(w);
  const unjoined = { ...across, joined: false };
  await assert.rejects(
    moveRoom(io, { ...unjoined, joinRule: 'restricted' }),
    /disagree, so it was not moved/
  );
  await assert.rejects(moveRoom(io, { ...unjoined, joinRule: undefined }), /could not be told/);
  assert.deepEqual(writes, []);
});

test('a room the account was never in moves by the rule its space shows', async () => {
  const w = world({ rules: {}, unreadable: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await moveRoom(io, { ...across, joined: false, joinRule: 'public' });
  assert.deepEqual(writes, ['!annex/!hall', '!annex/!dock', '!guild/!hall']);
});

test('a restricted room the account is not in is not moved without changing its rule', async () => {
  const w = world({ unreadable: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, { ...across, joined: false, may: { ...may, joinRule: undefined } }),
    /could not be told, so it was not moved/
  );
  assert.deepEqual(writes, []);
});
