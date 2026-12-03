import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { BackendError } from '../../../backend/client';
import type { RunCommand } from '../../../backend/hooks';
import { CreateRoomAccess } from './types';
import {
  afterRepair,
  createRoom,
  keepUnlisted,
  listAgain,
  listInSpace,
  NotListedError,
} from './utils';

type Call = { method: string; params: Record<string, unknown> };

const homeserver = (options: {
  via?: () => Promise<string[]>;
  linkFails?: boolean;
  listed?: unknown;
}) => {
  const calls: Call[] = [];
  const command = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'room.via') return options.via ? options.via() : ['example.org'];
    if (method === 'room.create') return { roomId: '!new' };
    if (method === 'raw.request') {
      if (options.listed) return options.listed;
      throw new BackendError({
        code: 'matrix',
        message: 'no event',
        matrix: { errcode: 'M_NOT_FOUND', status: 404 },
      });
    }
    if (method === 'room.setState' && options.linkFails) throw new Error('M_FORBIDDEN');
    return null;
  }) as unknown as RunCommand;
  return { command, calls };
};

const data = {
  version: '10',
  parent: '!guild',
  access: CreateRoomAccess.Private,
  name: 'Hall',
  knock: false,
  allowFederation: true,
};

const parentVia = (calls: Call[]) => {
  const request = calls.find((call) => call.method === 'room.create')?.params.request as {
    initial_state: Array<{ type: string; content: { via?: string[] } }>;
  };
  return request.initial_state.find((event) => event.type === 'm.space.parent')?.content.via;
};

test('a parent link never names no server: with none found, it names the account s own', async () => {
  const failed = homeserver({ via: () => Promise.reject(new Error('timed out')) });
  await createRoom(failed.command, '@me:own.example.org', data);
  assert.deepEqual(parentVia(failed.calls), ['own.example.org']);

  const invalid = homeserver({ via: async () => ['not a server', ''] });
  await createRoom(invalid.command, '@me:own.example.org', data);
  assert.deepEqual(parentVia(invalid.calls), ['own.example.org']);

  const found = homeserver({ via: async () => ['example.org'] });
  await createRoom(found.command, '@me:own.example.org', data);
  assert.deepEqual(parentVia(found.calls), ['example.org']);
});

test('a room created but not listed says so, and names the room to list again', async () => {
  const { command } = homeserver({ linkFails: true });
  await assert.rejects(createRoom(command, '@me:own.example.org', data), (error) => {
    assert.ok(error instanceof NotListedError);
    assert.equal(error.roomId, '!new');
    assert.equal(error.parentId, '!guild');
    assert.match(error.message, /created, but it could not be listed in the space/);
    // The room's calls could not be set up either: that is said too.
    assert.ok(error.callsError);
    return true;
  });
});

test('listing it again leaves a link someone already made as it is', async () => {
  const { command, calls } = homeserver({ listed: { via: ['example.org'], suggested: true } });
  await listInSpace(command, '!guild', '!new', '@me:own.example.org');
  assert.equal(
    calls.some((call) => call.method === 'room.setState'),
    false
  );
});

test('a retry that ends after its dialog was closed closes nothing', async () => {
  const { command } = homeserver({});
  const failure = new NotListedError('!new', '!guild', new Error('M_FORBIDDEN'));
  const closed: string[] = [];
  await listAgain(
    command,
    failure,
    '@me:example.org',
    () => false,
    (roomId) => closed.push(roomId)
  );
  assert.equal(closed.length, 0);
  await listAgain(
    command,
    failure,
    '@me:example.org',
    () => true,
    (roomId) => closed.push(roomId)
  );
  assert.deepEqual(closed, ['!new']);
});

test('a room left out of its space after its form was closed is kept for the lobby', () => {
  const failure = new NotListedError('!new', '!guild', new Error('M_FORBIDDEN'));
  const kept: NotListedError[] = [];
  keepUnlisted(failure, true, (error) => kept.push(error));
  keepUnlisted(new Error('M_FORBIDDEN'), false, (error) => kept.push(error));
  assert.equal(kept.length, 0);
  keepUnlisted(failure, false, (error) => kept.push(error));
  assert.deepEqual(kept, [failure]);
});

test('repairing a created room s listing never discards its calls repair, nor the other way', () => {
  const both = { listing: true, calls: true };
  assert.deepEqual(afterRepair(both, 'listing'), {
    left: { listing: false, calls: true },
    open: false,
  });
  assert.deepEqual(afterRepair(both, 'calls'), {
    left: { listing: true, calls: false },
    open: false,
  });
  assert.equal(afterRepair({ listing: true, calls: false }, 'listing').open, true);
  assert.equal(afterRepair({ listing: false, calls: true }, 'calls').open, true);
  // The form opens the room, which closes it, only through these rules; the
  // lobby's notice shows the calls failure of a room created after its form
  // closed, and drops only once both are repaired.
  const form = readFileSync(
    new URL('../../features/create-room/CreateRoom.tsx', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(form, /onListed=\{\(roomId\) => onCreate/);
  assert.equal(form.match(/afterRepair\(/g)?.length, 2);
  const notice = readFileSync(new URL('./NotListedNotice.tsx', import.meta.url), 'utf8');
  assert.match(notice, /afterRepair\(left\.current/);
  assert.match(notice, /allowCallsForMembers\(command, error\.roomId\)/);
  const lobby = readFileSync(new URL('../../features/lobby/Lobby.tsx', import.meta.url), 'utf8');
  assert.match(lobby, /onListed=\{dropUnlisted\}\s*withCalls/);
});
