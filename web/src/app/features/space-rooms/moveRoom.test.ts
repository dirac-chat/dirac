import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { ChildContent } from './spaceChildren';
import { JoinRules, moveAllow, moveRoom, MoveIO } from './moveRoom';

type World = {
  children: Record<string, Record<string, ChildContent>>;
  rules: Record<string, JoinRules | undefined>;
  /** Writes the homeserver refuses, as "space/child" or "rules/room". */
  failing?: string[];
  /** Writes saved but whose answer is lost, as "space/child" or "rules/room". */
  lost?: string[];
  /** Reads that fail, as "space/child" or "rules/room". */
  unreadable?: string[];
  /** Runs before a write, as another admin acting meanwhile. */
  before?: (write: string) => void;
  /**
   * What the homeserver's power levels say the account may send, as
   * "room/type"; everything by default. A thrown error is a failed read.
   */
  levels?: Record<string, boolean | undefined | Error>;
};

const refused = () =>
  new BackendError({
    code: 'matrix',
    message: 'M_UNKNOWN',
    matrix: { errcode: 'M_UNKNOWN', status: 500 },
  });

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
      if (world.failing?.includes(`${spaceId}/${roomId}`)) throw refused();
      writes.push(`${spaceId}/${roomId}`);
      world.children[spaceId] = { ...world.children[spaceId], [roomId]: content };
      if (world.lost?.includes(`${spaceId}/${roomId}`)) throw new Error('connection lost');
    },
    async readJoinRules(roomId) {
      if (world.unreadable?.includes(`rules/${roomId}`)) throw new Error('M_FORBIDDEN');
      return world.rules[roomId];
    },
    async writeJoinRules(roomId, content) {
      world.before?.(`rules/${roomId}`);
      if (world.failing?.includes(`rules/${roomId}`)) throw refused();
      writes.push(`rules/${roomId}`);
      world.rules[roomId] = content;
      if (world.lost?.includes(`rules/${roomId}`)) throw new Error('connection lost');
    },
    async mayChange(roomId, type) {
      const key = `${roomId}/${type}`;
      if (!world.levels || !(key in world.levels)) return true;
      const answer = world.levels[key];
      if (answer instanceof Error) throw answer;
      return answer;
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
const CHILD = 'm.space.child';
const RULES = 'm.room.join_rules';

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
    /^Error: Couldn’t add hall to annex\. The server rejected the change\./
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(w.rules['!hall'], restricted('!guild'));
});

test('an order the new space refuses stops the move with the room still in the old space', async () => {
  const w = world({ failing: ['!annex/!dock'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /hall was added to annex and is still listed in guild, but the new order in annex was not saved in full/
  );
  assert.deepEqual(writes, ['!annex/!hall']);
});

test('a rule that cannot follow the room keeps it listed in the old space', async () => {
  const w = world({ failing: ['rules/!hall'] });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /hall was added to annex and is still listed in guild\. The server rejected the change from guild to annex in the room’s access settings\./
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
    /Couldn’t move hall\. Dirac couldn’t check who can join, /
  );
  await assert.rejects(
    moveRoom(io, { ...across, joinRule: 'public' }),
    /Couldn’t move hall\. Dirac couldn’t check who can join, /
  );
  assert.deepEqual(writes, []);
});

test('no rule at the homeserver while the room was last seen restricted stops the move', async () => {
  const w = world({ rules: {} });
  const { io, writes } = fake(w);
  await assert.rejects(
    moveRoom(io, across),
    /Couldn’t move hall\. .* the current access settings are missing/
  );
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

test('what the homeserver says the account may change decides, before anything is written', async () => {
  const cases = [
    [{ [`!guild/${CHILD}`]: false }, /don’t have permission to edit the room list in guild/],
    [{ [`!annex/${CHILD}`]: false }, /don’t have permission to edit the room list in annex/],
    [{ [`!hall/${RULES}`]: false }, /don’t have permission to change who can join it/],
    [
      { [`!hall/${RULES}`]: undefined },
      /couldn’t confirm you can change which space members can join/,
    ],
    [{ [`!guild/${CHILD}`]: new Error('timed out') }, /could not be read, so nothing was changed/],
  ] as const;
  await Promise.all(
    cases.map(async ([levels, message]) => {
      const { io, writes } = fake(world({ levels }));
      await assert.rejects(moveRoom(io, across), message);
      assert.deepEqual(writes, []);
    })
  );
});

test('a public room moves without the right to change its rule', async () => {
  const w = world({
    rules: { '!hall': { join_rule: 'public' } },
    levels: { [`!hall/${RULES}`]: false },
  });
  const { io, writes } = fake(w);
  await moveRoom(io, { ...across, joinRule: 'public' });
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
    /The server refused to remove it from guild\. The room’s access settings now list annex instead of guild\. Use Remove in its menu in guild/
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
  await assert.rejects(
    moveRoom(io, { ...across, joinRule: 'public' }),
    /returned invalid access settings/
  );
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
    /still listed in guild\. Members of annex can’t join through that space yet/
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
    /Couldn’t move hall\. .* disagree about who can join/
  );
  await assert.rejects(
    moveRoom(io, { ...unjoined, joinRule: undefined }),
    /couldn’t check who can join/
  );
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
    moveRoom(io, { ...across, joined: false }),
    /Couldn’t move hall\. Dirac couldn’t confirm you can change/
  );
  assert.deepEqual(writes, []);
});

test('an old space that refuses the account does not send it to a Remove it cannot do', async () => {
  const w = world();
  w.before = (write) => {
    if (write === '!guild/!hall') {
      throw new BackendError({
        code: 'matrix',
        message: 'not allowed',
        matrix: { errcode: 'M_FORBIDDEN', status: 403 },
      });
    }
  };
  const { io } = fake(w);
  await assert.rejects(moveRoom(io, across), (error: Error) => {
    assert.match(error.message, /Ask an admin of guild to remove it/);
    assert.doesNotMatch(error.message, /Use Remove/);
    return true;
  });
});

test('a write whose answer was lost says it may have been saved, and nothing more', async () => {
  const cases = [
    [
      '!annex/!hall',
      /hall is still in guild\. Dirac couldn’t confirm whether it was also added to annex/,
    ],
    ['!annex/!dock', /couldn’t confirm whether the full room order was saved in annex/],
    ['rules/!hall', /couldn’t confirm whether annex replaced guild in the room’s access settings/],
    ['!guild/!hall', /couldn’t confirm whether it was removed from guild/],
  ] as const;
  await Promise.all(
    cases.map(async ([write, message]) => {
      const { io } = fake(world({ lost: [write] }));
      await assert.rejects(moveRoom(io, across), (error: Error) => {
        assert.match(error.message, message);
        // Who else the rule may let in is not the client's to claim.
        assert.doesNotMatch(error.message, /no longer can/);
        return true;
      });
    })
  );
});
