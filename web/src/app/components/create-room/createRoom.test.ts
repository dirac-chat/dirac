import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { BackendError } from '../../../backend/client';
import type { RunCommand } from '../../../backend/hooks';
import { CreateRoomAccess } from './types';
import {
  CallsNotAllowedError,
  createRoom,
  keepUnlisted,
  listInSpace,
  NotListedError,
  Repairs,
  Unresolved,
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

test('a room left out of its space after its form was closed is kept for the lobby', () => {
  const failure = new NotListedError('!new', '!guild', new Error('M_FORBIDDEN'));
  const kept: Unresolved[] = [];
  keepUnlisted(failure, true, (error) => kept.push(error));
  keepUnlisted(new Error('M_FORBIDDEN'), false, (error) => kept.push(error));
  assert.equal(kept.length, 0);
  keepUnlisted(failure, false, (error) => kept.push(error));
  assert.deepEqual(kept, [failure]);
});

test('a created room s repairs run one at a time, and a failed one stays to do', () => {
  const repairs = new Repairs({ listing: true, calls: true });
  assert.equal(repairs.begin('listing'), true);
  // Both buttons pressed: the second repair does not start while the first runs.
  assert.equal(repairs.begin('calls'), false);
  assert.equal(repairs.busy, true);
  // Listing it never discards the calls repair: the room does not open yet.
  assert.equal(repairs.end('listing', true), false);
  assert.equal(repairs.busy, false);
  assert.equal(repairs.begin('listing'), false, 'listed already');
  assert.equal(repairs.begin('calls'), true);
  assert.equal(repairs.end('calls', false), false, 'a failure opens nothing');
  assert.equal(repairs.needs('calls'), true, 'and stays to do');
  assert.equal(repairs.begin('calls'), true);
  assert.equal(repairs.end('calls', true), true, 'the last one left opens the room');
  // The other way round, and a room with one repair only.
  const other = new Repairs({ listing: true, calls: true });
  assert.equal(other.begin('calls'), true);
  assert.equal(other.begin('listing'), false);
  assert.equal(other.end('calls', true), false);
  assert.equal(new Repairs({ listing: false, calls: true }).begin('listing'), false);
  // The form and its notice share one `Repairs`, and each repair's button is
  // off while the other runs; the lobby's notice runs both through its own.
  const form = readFileSync(
    new URL('../../features/create-room/CreateRoom.tsx', import.meta.url),
    'utf8'
  );
  assert.match(form, /repairs=\{repairs\}\s*busy=\{callsRetrying\}\s*onBusy=\{setListing\}/);
  assert.match(form, /repairs\?\.begin\('calls'\)/);
  assert.equal(form.match(/disabled=\{callsRetrying \|\| listing\}/g)?.length, 2);
  const notice = readFileSync(new URL('./NotListedNotice.tsx', import.meta.url), 'utf8');
  assert.match(notice, /if \(!repairs\.begin\(repair\)\) return;/);
  assert.equal(notice.match(/disabled=\{running \|\| busy\}/g)?.length, 2);
  const lobby = readFileSync(new URL('../../features/lobby/Lobby.tsx', import.meta.url), 'utf8');
  assert.match(lobby, /onListed=\{dropUnlisted\}\s*withCalls/);
});

test('a closed form hands the lobby only what is left, with its latest failure', () => {
  const room = {
    roomId: '!new',
    parentId: '!guild',
    listingError: new Error('M_FORBIDDEN'),
    callsError: new Error('M_FORBIDDEN calls'),
  };
  // Closed with both left: one notice for both, as the form last showed them.
  const kept: Unresolved[] = [];
  const both = new Repairs({ listing: true, calls: true }, room);
  both.begin('calls');
  both.end('calls', false, new Error('M_LIMIT_EXCEEDED'));
  both.close((left) => kept.push(left));
  assert.equal(kept.length, 1);
  assert.ok(kept[0] instanceof NotListedError);
  assert.equal(kept[0].callsError?.message, 'M_LIMIT_EXCEEDED');
  both.close((left) => kept.push(left));
  assert.equal(kept.length, 1, 'once');

  // Listed again, then closed: the calls repair alone.
  const calls: Unresolved[] = [];
  const listed = new Repairs({ listing: true, calls: true }, room);
  listed.begin('listing');
  listed.end('listing', true);
  listed.close((left) => calls.push(left));
  assert.equal(calls.length, 1);
  assert.ok(calls[0] instanceof CallsNotAllowedError);
  assert.equal(calls[0].parentId, '!guild');
  assert.equal(calls[0].callsError.message, 'M_FORBIDDEN calls');

  // Nothing left: nothing handed on.
  const none: Unresolved[] = [];
  const done = new Repairs({ listing: false, calls: true }, room);
  done.begin('calls');
  done.end('calls', true);
  done.close((left) => none.push(left));
  assert.deepEqual(none, []);
});

test('a repair that runs when the form closes is handed on with its result, in either order', async () => {
  const room = { roomId: '!new', parentId: '!guild', callsError: new Error('first') };
  const held = () => {
    let settle!: (ok: boolean) => void;
    const result = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    return { result, settle };
  };
  // The calls repair runs, the form closes, and the repair fails after: the
  // lobby gets that failure.
  const failsAfter = async (order: 'close first' | 'result first') => {
    const kept: Unresolved[] = [];
    const repairs = new Repairs({ listing: false, calls: true }, room);
    assert.ok(repairs.begin('calls'));
    const { result, settle } = held();
    const running = result.then((ok) =>
      repairs.end('calls', ok, ok ? undefined : new Error('after close'))
    );
    if (order === 'close first') {
      repairs.close((left) => kept.push(left));
      assert.deepEqual(kept, [], 'nothing while it runs');
      settle(false);
      await running;
    } else {
      settle(false);
      await running;
      repairs.close((left) => kept.push(left));
    }
    assert.equal(kept.length, 1, order);
    assert.ok(kept[0] instanceof CallsNotAllowedError);
    assert.equal(kept[0].callsError.message, 'after close');
  };
  await failsAfter('close first');
  await failsAfter('result first');
  // One that succeeds after the close leaves nothing.
  const kept: Unresolved[] = [];
  const repairs = new Repairs({ listing: false, calls: true }, room);
  repairs.begin('calls');
  const { result, settle } = held();
  const running = result.then((ok) => repairs.end('calls', ok));
  repairs.close((left) => kept.push(left));
  settle(true);
  await running;
  assert.deepEqual(kept, []);
  // Both buttons: the listing runs, calls cannot start, the form closes and
  // the listing succeeds: the calls repair goes on in the lobby.
  const both: Unresolved[] = [];
  const two = new Repairs({ listing: true, calls: true }, { ...room, listingError: 'x' });
  assert.ok(two.begin('listing'));
  assert.equal(two.begin('calls'), false);
  two.close((left) => both.push(left));
  two.end('listing', true);
  assert.equal(both.length, 1);
  assert.ok(both[0] instanceof CallsNotAllowedError);
  // The form closes its repairs when it goes, and a room created after it
  // closed with only its calls left is kept too.
  const form = readFileSync(
    new URL('../../features/create-room/CreateRoom.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    form,
    /useEffect\(\(\) => \(\) => repairsRef\.current\?\.close\(keepForLobby\), \[keepForLobby\]\)/
  );
  assert.match(
    form,
    /if \(callsError\) keepForLobby\(new CallsNotAllowedError\(roomId, space, callsError\)\)/
  );
});
