import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendClient, Transport } from '../../backend/client';
import type { Down, Up } from '../../backend/protocol.gen';
import { Replica } from '../../backend/replica';
import { addPackContentMedia, referencedPackMedia } from './pack-media-sweep';

const pack = (...urls: string[]) => ({
  pack: { display_name: 'Pack' },
  images: Object.fromEntries(urls.map((url, index) => [`image${index}`, { url }])),
});

type Account = {
  phase: string;
  userPack?: unknown;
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
  during?: (accounts: Record<string, Account>) => void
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
        } else if (up.stream === 'accountData') {
          snap(accounts[up.account!].userPack ?? null);
        }
      } else if (up.t === 'req' && up.method === 'raw.request') {
        const { path } = up.params as { path: string };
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
