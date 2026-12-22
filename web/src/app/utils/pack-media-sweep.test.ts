import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendClient, Transport } from '../../backend/client';
import type { Down, Up } from '../../backend/protocol.gen';
import { Replica } from '../../backend/replica';
import {
  addPackContentMedia,
  referencedPackMedia,
  schedulePackMediaSweep,
} from './pack-media-sweep';
import { PackMediaReads, READ_COUNTS_MS } from './packMediaReads';

const pack = (...urls: string[]) => ({
  pack: { display_name: 'Pack' },
  images: Object.fromEntries(urls.map((url, index) => [`image${index}`, { url }])),
});

type Account = {
  phase: string;
  /** The user's own pack, as the homeserver has it. */
  userPack?: unknown;
  /** As this device stored it, which may be older. */
  storedPack?: unknown;
  /** The rooms the homeserver lists; the room list may have fewer yet. */
  rooms: Array<{ roomId: string; packs?: unknown[] }>;
};

/**
 * A backend that answers the streams and requests the sweep makes. `during`
 * runs once the first room states were asked for, as something that happens
 * while the sweep reads.
 */
const backend = (
  accounts: Record<string, Account>,
  failing?: string,
  during?: (accounts: Record<string, Account>) => void,
  listed?: (accounts: Record<string, Account>) => void
) => {
  const transport: Transport & { onMessage: (down: Down) => void } = {
    onMessage: () => undefined,
    send(up: Up) {
      const answer = (down: Down) => queueMicrotask(() => transport.onMessage(down));
      const fail = () =>
        answer({
          t: 'res',
          id: up.t === 'req' ? up.id : 0,
          ok: false,
          error: { code: 'internal', message: 'no' },
        });
      if (up.t === 'sub') {
        const snap = (data: unknown) => answer({ t: 'snap', sub: up.id, seq: 0, data });
        if (up.stream === 'accounts') {
          snap(Object.entries(accounts).map(([account, { phase }]) => ({ account, phase })));
          listed?.(accounts);
        } else if (up.stream === 'accountData') {
          snap(accounts[up.account!].storedPack ?? null);
        }
      } else if (up.t === 'req' && up.method === 'raw.request') {
        const { path } = up.params as { path: string };
        const own = accounts[up.account!];
        if (path.endsWith('/account_data/im.ponies.user_emotes')) {
          if (own.userPack === 'unreachable') fail();
          else if (own.userPack === undefined) {
            answer({
              t: 'res',
              id: up.id,
              ok: false,
              error: {
                code: 'matrix',
                message: 'Not found',
                matrix: { errcode: 'M_NOT_FOUND', status: 404 },
              },
            });
          } else answer({ t: 'res', id: up.id, ok: true, result: own.userPack });
          return;
        }
        if (path !== '/_matrix/client/v3/joined_rooms') {
          fail();
          return;
        }
        const joined = accounts[up.account!].rooms.map(({ roomId }) => roomId);
        answer({ t: 'res', id: up.id, ok: true, result: { joined_rooms: joined } });
      } else if (up.t === 'req' && up.method === 'room.getStates') {
        const { roomIds } = up.params as { roomIds: string[] };
        // The sweep must not take packs that could not be read for none.
        if (failing && roomIds.includes(failing)) {
          fail();
          return;
        }
        const result = roomIds.map((roomId) => {
          const room = accounts[up.account!].rooms.find((r) => r.roomId === roomId);
          return {
            roomId,
            events: (room?.packs ?? []).map((content, index) => ({
              type: 'im.ponies.room_emotes',
              state_key: `${index}`,
              content,
            })),
          };
        });
        answer({ t: 'res', id: up.id, ok: true, result });
        during?.(accounts);
      } else if (up.t === 'req') {
        fail();
      }
    },
    stage: async () => ({ id: 'file' }),
  };
  return new Replica(new BackendClient(transport), {
    schedule: (run) => queueMicrotask(run),
    linger: 0,
  });
};

test('the pictures of a pack are its images, their thumbnails and its avatar', () => {
  const found = new Set<string>();
  addPackContentMedia(
    {
      pack: { avatar_url: 'mxc://example.org/avatar' },
      images: {
        wave: { url: 'mxc://example.org/wave', info: { thumbnail_url: 'mxc://example.org/small' } },
        broken: { url: 42 },
        empty: null,
      },
    },
    found
  );
  addPackContentMedia('not a pack', found);
  assert.deepEqual([...found].sort(), [
    'mxc://example.org/avatar',
    'mxc://example.org/small',
    'mxc://example.org/wave',
  ]);
});

test('every account and every room the homeserver lists counts, whichever board asks', async () => {
  const replica = backend({
    '@a:example.org': {
      phase: 'ready',
      userPack: pack('mxc://example.org/mine'),
      rooms: [{ roomId: '!one:example.org', packs: [pack('mxc://example.org/one')] }],
    },
    '@b:example.org': {
      phase: 'ready',
      // Joined, though the room list may not have it yet.
      rooms: [{ roomId: '!two:example.org', packs: [pack('mxc://example.org/two')] }],
    },
  });
  assert.deepEqual([...(await referencedPackMedia(replica))].sort(), [
    'mxc://example.org/mine',
    'mxc://example.org/one',
    'mxc://example.org/two',
  ]);
});

test('nothing is swept while any account cannot say what it refers to', async () => {
  const rooms = [{ roomId: '!one:example.org', packs: [] }];
  await assert.rejects(
    referencedPackMedia(
      backend({
        '@a:example.org': { phase: 'ready', rooms },
        '@b:example.org': { phase: 'restoring', rooms: [] },
      })
    )
  );
  await assert.rejects(
    referencedPackMedia(
      backend({ '@a:example.org': { phase: 'ready', rooms } }, '!one:example.org')
    )
  );
  // An account added while the sweep reads.
  await assert.rejects(
    referencedPackMedia(
      backend({ '@a:example.org': { phase: 'ready', rooms } }, undefined, (accounts) => {
        // eslint-disable-next-line no-param-reassign
        accounts['@new:example.org'] = { phase: 'ready', rooms: [] };
      })
    )
  );
});

test("the user's own pack counts as the homeserver has it, not as stored", async () => {
  const replica = backend({
    '@a:example.org': {
      phase: 'ready',
      // Another device replaced the old picture since this one stored it.
      storedPack: pack('mxc://example.org/old'),
      userPack: pack('mxc://example.org/new'),
      rooms: [{ roomId: '!one:example.org', packs: [pack('mxc://example.org/one')] }],
    },
    '@b:example.org': { phase: 'ready', rooms: [] },
  });
  assert.deepEqual([...(await referencedPackMedia(replica))].sort(), [
    'mxc://example.org/new',
    'mxc://example.org/one',
  ]);
  // Only an answer that there is none counts as none.
  await assert.rejects(
    referencedPackMedia(
      backend({ '@a:example.org': { phase: 'ready', userPack: 'unreachable', rooms: [] } })
    )
  );
});

test('an account added just after the accounts were listed stops the sweep', async () => {
  let lists = 0;
  const replica = backend(
    { '@a:example.org': { phase: 'ready', rooms: [] } },
    undefined,
    undefined,
    (accounts) => {
      lists += 1;
      // eslint-disable-next-line no-param-reassign
      if (lists === 1) accounts['@new:example.org'] = { phase: 'ready', rooms: [] };
    }
  );
  await assert.rejects(referencedPackMedia(replica));
});

test('the packs of all rooms are asked for once a week, however often a board opens', async (t) => {
  const stored = new Map<string, string>();
  const globals = globalThis as { localStorage?: unknown; requestIdleCallback?: unknown };
  const before = { ...globals };
  globals.localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  };
  globals.requestIdleCallback = (run: () => void) => queueMicrotask(run);
  t.after(() => {
    globals.localStorage = before.localStorage;
    globals.requestIdleCallback = before.requestIdleCallback;
  });
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  let asked = 0;
  const replica = backend(
    { '@a:example.org': { phase: 'ready', rooms: [{ roomId: '!one:example.org' }] } },
    undefined,
    () => {
      asked += 1;
    }
  );
  const open = async () => {
    schedulePackMediaSweep(replica);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  };
  const HOUR = 60 * 60 * 1000;
  await open();
  assert.equal(asked, 1);
  for (let hour = 0; hour < 7 * 24 - 1; hour += 12) {
    t.mock.timers.tick(12 * HOUR);
    // eslint-disable-next-line no-await-in-loop
    if (hour + 12 < 7 * 24) await open();
  }
  assert.equal(asked, 1, 'swept again within the week');
  await open();
  assert.equal(asked, 2);
  // A clock that was wrong when it swept does not stop it for good.
  t.mock.timers.setTime(1_600_000_000_000);
  await open();
  assert.equal(asked, 3);
});

test('an account that cannot be read has none of the others asked again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const HOUR = 60 * 60 * 1000;
  const stored = new Map<string, string>();
  const storage = () =>
    ({
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    } as unknown as Storage);
  const asked = { a: 0, b: 0 };
  const accounts: Record<string, Account> = {
    '@a:example.org': {
      phase: 'ready',
      get userPack() {
        asked.a += 1;
        return pack('mxc://example.org/a');
      },
      rooms: [{ roomId: '!one:example.org', packs: [pack('mxc://example.org/one')] }],
    },
    '@b:example.org': { phase: 'ready', userPack: 'unreachable', rooms: [] },
  };
  const replica = backend(accounts);
  const send = replica.client.request.bind(replica.client);
  replica.client.request = ((method: never, params: never, account: string) => {
    if (account === '@b:example.org') asked.b += 1;
    return send(method, params, account);
  }) as typeof replica.client.request;
  // Each time as after a restart.
  const open = () => referencedPackMedia(replica, new PackMediaReads(storage));

  await assert.rejects(open());
  const first = { ...asked };
  assert.ok(first.a > 0 && first.b === 1);
  for (let times = 0; times < 5; times += 1) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(open());
  }
  assert.deepEqual(asked, first, 'asked again at once');
  // The failed one alone is asked again, less and less often.
  for (let hour = 0; hour < 24; hour += 1) {
    t.mock.timers.tick(HOUR);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(open());
  }
  assert.deepEqual(asked, { a: first.a, b: 1 + 4 });
  // Once it answers, the sweep has all of them.
  accounts['@b:example.org'].userPack = pack('mxc://example.org/b');
  t.mock.timers.tick(24 * HOUR);
  assert.deepEqual([...(await open())].sort(), [
    'mxc://example.org/a',
    'mxc://example.org/b',
    'mxc://example.org/one',
  ]);
  assert.equal(asked.a, first.a);
  // What was read long ago is read anew.
  t.mock.timers.tick(READ_COUNTS_MS);
  await open();
  assert.equal(asked.a, 2 * first.a);
});
