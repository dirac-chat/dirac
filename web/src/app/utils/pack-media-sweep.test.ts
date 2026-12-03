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
  /** Whether the session has listed every room; listed unless said. */
  listed?: boolean;
  userPack?: unknown;
  rooms: Array<{ roomId: string; membership: string; packs?: unknown[] }>;
};

/** A backend that answers the streams and the state requests the sweep reads. */
const backend = (accounts: Record<string, Account>, failing?: string) => {
  const transport: Transport & { onMessage: (down: Down) => void } = {
    onMessage: () => undefined,
    send(up: Up) {
      const answer = (down: Down) => queueMicrotask(() => transport.onMessage(down));
      if (up.t === 'sub') {
        const snap = (data: unknown) => answer({ t: 'snap', sub: up.id, seq: 0, data });
        if (up.stream === 'accounts') {
          snap(Object.entries(accounts).map(([account, { phase }]) => ({ account, phase })));
        } else if (up.stream === 'session') {
          snap({ roomListLoaded: accounts[up.account!].listed ?? true });
        } else if (up.stream === 'accountData') {
          snap(accounts[up.account!].userPack ?? null);
        } else if (up.stream === 'rooms') {
          snap(
            accounts[up.account!].rooms.map(({ roomId, membership }) => ({ roomId, membership }))
          );
        }
      } else if (up.t === 'req' && up.method === 'room.getState') {
        const { roomId, complete } = up.params as { roomId: string; complete?: boolean };
        // The sweep must not take packs that could not be read for none.
        if (roomId === failing || !complete) {
          answer({ t: 'res', id: up.id, ok: false, error: { code: 'internal', message: 'no' } });
          return;
        }
        const room = accounts[up.account!].rooms.find((r) => r.roomId === roomId);
        const events = (room?.packs ?? []).map((content, index) => ({
          type: 'im.ponies.room_emotes',
          state_key: `${index}`,
          content,
        }));
        answer({ t: 'res', id: up.id, ok: true, result: events });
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

test('every account and every joined room counts, whichever board asks', async () => {
  const replica = backend({
    '@a:example.org': {
      phase: 'ready',
      userPack: pack('mxc://example.org/mine'),
      rooms: [
        {
          roomId: '!one:example.org',
          membership: 'joined',
          packs: [pack('mxc://example.org/one')],
        },
        {
          roomId: '!left:example.org',
          membership: 'left',
          packs: [pack('mxc://example.org/gone')],
        },
      ],
    },
    '@b:example.org': {
      phase: 'ready',
      rooms: [
        {
          roomId: '!two:example.org',
          membership: 'joined',
          packs: [pack('mxc://example.org/two')],
        },
      ],
    },
  });
  assert.deepEqual([...(await referencedPackMedia(replica))].sort(), [
    'mxc://example.org/mine',
    'mxc://example.org/one',
    'mxc://example.org/two',
  ]);
});

test('nothing is swept while any account cannot say what it refers to', async () => {
  const rooms = [{ roomId: '!one:example.org', membership: 'joined', packs: [] }];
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
  // Rooms the session has not listed yet would count as rooms without packs.
  await assert.rejects(
    referencedPackMedia(backend({ '@a:example.org': { phase: 'ready', listed: false, rooms } }))
  );
});
