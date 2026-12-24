import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import {
  CreateIO,
  createProblem,
  createRoom,
  isAddressTaken,
  letMembersCall,
  listInSpace,
  repair,
} from './create';
import { Draft, newDraft } from './draft';

const SKY = '!sky:example.org';
const NEW = '!new:example.org';
const CALLS = 'org.matrix.msc3401.call.member';
const LEVELS = { users: { '@me:example.org': 100 }, events: { 'm.room.name': 50 }, odd: 'kept' };

const failure = (status: number, errcode: string, retryAfterMs?: number) =>
  new BackendError({
    code: 'matrix',
    message: 'the words of the homeserver',
    matrix: { status, errcode, retryAfterMs } as never,
  });

const world = (failing: Record<string, string> = {}) => {
  const did: string[] = [];
  const written: Record<string, Record<string, unknown>> = {};
  const step = (name: string) => {
    did.push(name);
    if (failing[name]) throw new Error(failing[name]);
  };
  const io: CreateIO = {
    server: 'example.org',
    read: async (_roomId, type) => {
      step(`read ${type}`);
      return written[type] ?? (type === 'm.room.power_levels' ? LEVELS : undefined);
    },
    write: async (_roomId, type, _key, content) => {
      step(`write ${type}`);
      written[type] = content;
    },
    writeNew: async (_roomId, type, content) => {
      step(`write new ${type}`);
      written[type] = content;
    },
    via: async () => {
      step('via');
      return ['example.org', 'other.example'];
    },
    create: async () => {
      step('create');
      return { roomId: NEW };
    },
    arrived: async () => {
      step('arrived');
    },
    picture: async () => {
      step('picture');
      return 'mxc://example.org/one';
    },
  };
  return { io, did, written, failing };
};
const draft = (more: Partial<Draft> = {}): Draft => ({
  ...newDraft('room', true),
  name: ' Winter trip ',
  ...more,
});

test('one step after the other, and one request that makes the room', async () => {
  const { io, did, written } = world();
  assert.deepEqual(await createRoom(io, draft(), { version: '12', spaceId: SKY }), { roomId: NEW });
  assert.deepEqual(did, [
    'picture',
    'via',
    'create',
    'read m.room.power_levels',
    'write new m.room.power_levels',
    'read m.space.child',
    'write m.space.child',
  ]);
  assert.deepEqual(written['m.space.child'], {
    auto_join: false,
    suggested: false,
    via: ['example.org'],
  });
});

test('a room, not only a voice room, lets members join its calls; a space has none', async () => {
  const room = world();
  await createRoom(room.io, draft(), { version: '12' });
  assert.deepEqual(room.written['m.room.power_levels'], {
    ...LEVELS,
    events: { 'm.room.name': 50, [CALLS]: 0 },
  });
  const space = world();
  await createRoom(space.io, draft({ kind: 'space' }), { version: '12' });
  assert.deepEqual(space.did, ['picture', 'create']);
});

test('without a way to the space, the own server is one', async () => {
  const { io } = world({ via: 'no answer' });
  let sent = '';
  io.create = async (request) => {
    sent = JSON.stringify(request);
    return { roomId: NEW };
  };
  await createRoom(io, draft(), { version: '12', spaceId: SKY });
  assert.ok(sent.includes('"via":["example.org"]'));
});

test('before there is a room, a failure leaves nothing behind', async () => {
  const noPicture = world({ picture: 'too large' });
  await assert.rejects(createRoom(noPicture.io, draft(), { version: '12' }), /too large/);
  assert.deepEqual(noPicture.did, ['picture']);
  const refused = world({ create: 'not allowed' });
  await assert.rejects(createRoom(refused.io, draft(), { version: '12' }), /not allowed/);
  assert.equal(refused.did[refused.did.length - 1], 'create');
});

test('after that, what failed is said and can be done again, each by itself', async () => {
  const { io, failing } = world({
    'write new m.room.power_levels': 'busy',
    'write m.space.child': 'not your space',
  });
  const { left } = await createRoom(io, draft(), { version: '12', spaceId: SKY });
  assert.deepEqual(left, {
    roomId: NEW,
    name: 'Winter trip',
    parentId: SKY,
    problems: { calls: 'busy', listing: 'not your space' },
  });
  assert.ok(left);
  delete failing['write m.space.child'];
  const calls = await repair(io, left, 'listing');
  assert.deepEqual(calls?.problems, { calls: 'busy' });
  assert.ok(calls);
  assert.deepEqual((await repair(io, calls, 'calls'))?.problems, { calls: 'busy' });
  delete failing['write new m.room.power_levels'];
  assert.equal(await repair(io, calls, 'calls'), undefined);
});

test('a homeserver that does not have the new room in place yet is asked again', async () => {
  const { io, did, written } = world();
  const { read, writeNew } = io;
  const answers = [
    // No rights yet, then the room unknown, then the account not in it yet.
    async () => undefined,
    async () => {
      throw failure(404, 'M_NOT_FOUND');
    },
    async () => LEVELS,
  ];
  io.read = async (...asked) => {
    await read(...asked);
    return (answers.shift() ?? read)(...asked);
  };
  let refused = 0;
  io.writeNew = async (...given) => {
    refused += 1;
    if (refused === 1) throw failure(403, 'M_FORBIDDEN');
    return writeNew(...given);
  };
  assert.deepEqual(await createRoom(io, draft(), { version: '12' }), { roomId: NEW });
  assert.equal(did.filter((step) => step === 'create').length, 1, 'the room is made once');
  assert.equal(refused, 2);
  assert.deepEqual(written['m.room.power_levels'].events, { 'm.room.name': 50, [CALLS]: 0 });
});

test('a refusal that stays is said, and any other failure at once', async () => {
  const refusing = world();
  let tries = 0;
  refusing.io.writeNew = async () => {
    tries += 1;
    throw failure(403, 'M_FORBIDDEN');
  };
  const { left } = await createRoom(refusing.io, draft(), { version: '12' });
  assert.deepEqual(left?.problems, { calls: 'the words of the homeserver' });
  assert.equal(tries, 4);
  // The user's own new try is one.
  assert.ok(left);
  await repair(refusing.io, left, 'calls');
  assert.equal(tries, 5);

  const broken = world({ 'write new m.room.power_levels': 'busy' });
  await createRoom(broken.io, draft(), { version: '12' });
  assert.equal(broken.did.filter((step) => step.startsWith('write new')).length, 1);
});

test('what is right already is not written again', async () => {
  const { io, did, written } = world();
  written['m.room.power_levels'] = { users_default: 5, events: { [CALLS]: 5 } };
  written['m.space.child'] = { via: ['example.org'], suggested: true };
  await letMembersCall(io, NEW);
  await listInSpace(io, SKY, NEW);
  assert.deepEqual(did, ['read m.room.power_levels', 'read m.space.child']);
});

test('why there is no room: the words of the homeserver, or how long to wait', () => {
  assert.equal(createProblem(failure(403, 'M_FORBIDDEN')), 'the words of the homeserver');
  const wait = (ms?: number) => createProblem(failure(429, 'M_LIMIT_EXCEEDED', ms));
  assert.match(wait(20_000), /in 20 seconds\.$/);
  assert.match(wait(61_000), /in 1 minute\.$/);
  assert.match(wait(95_000), /in 2 minutes\.$/);
  assert.match(wait(), /later\.$/);
});

test('an address is free or taken only when the homeserver says so', async () => {
  assert.equal(await isAddressTaken(async () => ({ room_id: NEW }), '#a:example.org'), true);
  const fails = (error: unknown) => async () => {
    throw error;
  };
  assert.equal(await isAddressTaken(fails(failure(404, 'M_NOT_FOUND')), '#a:example.org'), false);
  assert.equal(await isAddressTaken(fails(failure(500, 'M_UNKNOWN')), '#a:example.org'), undefined);
  assert.equal(await isAddressTaken(async () => ({}), '#a:example.org'), undefined);
});
