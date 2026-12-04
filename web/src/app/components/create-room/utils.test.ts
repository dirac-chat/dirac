import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowCallsForMembers,
  CallsNotAllowedError,
  createRoom,
  NotListedError,
  repairsOutsideSpaces,
} from './utils';
import { CreateRoomAccess } from './types';
import type { RunCommand } from '../../../backend/hooks';

const MEMBER = 'org.matrix.msc3401.call.member';

const homeserver = (levels: Record<string, unknown>) => {
  const sent: unknown[] = [];
  const command = (async (name: string, params: { method: string; body?: unknown }) => {
    assert.equal(name, 'raw.request');
    if (params.method === 'GET') return levels;
    sent.push(params.body);
    return { event_id: '$sent' };
  }) as unknown as RunCommand;
  return { command, sent };
};

test('only the call membership level changes, the rest stays as the homeserver wrote it', async () => {
  const levels = {
    users: { '@admin:example.org': 100 },
    users_default: 0,
    events: {
      'm.room.power_levels': 100,
      'm.room.history_visibility': 100,
      'm.room.encryption': 100,
      'm.room.tombstone': 150,
      'm.room.server_acl': 100,
      'm.room.name': 50,
    },
    events_default: 0,
    state_default: 50,
    ban: 50,
    kick: 50,
    redact: 50,
    invite: 0,
  };
  const { command, sent } = homeserver(levels);
  await allowCallsForMembers(command, '!room:example.org');
  assert.deepEqual(sent, [{ ...levels, events: { ...levels.events, [MEMBER]: 0 } }]);
});

test('members join at the level every member has', async () => {
  const { command, sent } = homeserver({ users_default: 10, events: {} });
  await allowCallsForMembers(command, '!room:example.org');
  assert.deepEqual(sent, [{ users_default: 10, events: { [MEMBER]: 10 } }]);
});

test('nothing is sent when members can already join calls', async () => {
  const { command, sent } = homeserver({ users_default: 0, events: { [MEMBER]: 0 } });
  await allowCallsForMembers(command, '!room:example.org');
  assert.deepEqual(sent, []);
});

test('a room whose members could not be let into its calls says so', async () => {
  const command = (async (name: string, params: { method?: string }) => {
    if (name === 'room.create') return { roomId: '!made:example.org' };
    if (name === 'raw.request' && params.method === 'GET') return { users_default: 0 };
    throw new Error('the homeserver refused');
  }) as unknown as RunCommand;
  const made = await createRoom(command, '@me:example.org', {
    version: '11',
    access: CreateRoomAccess.Private,
    name: 'Room',
    knock: false,
    allowFederation: true,
  });
  assert.equal(made.roomId, '!made:example.org');
  assert.equal(made.callsError?.message, 'the homeserver refused');
});

test("a voice room made in no space has its calls repair shown in the room, a space's room in its lobby", () => {
  const cause = new Error('forbidden');
  const left = [
    new CallsNotAllowedError('!alone:hs', undefined, cause),
    new CallsNotAllowedError('!inspace:hs', '!space:hs', cause),
    new NotListedError('!unlisted:hs', '!space:hs', cause, cause),
  ];
  assert.deepEqual(
    repairsOutsideSpaces(left, '!alone:hs').map((failure) => failure.roomId),
    ['!alone:hs']
  );
  assert.deepEqual(repairsOutsideSpaces(left, '!inspace:hs'), []);
  assert.deepEqual(repairsOutsideSpaces(left, '!unlisted:hs'), []);
});
