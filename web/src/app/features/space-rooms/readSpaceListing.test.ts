import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import type { SpaceChild, SpaceNode } from '../../../backend/protocol.gen';
import { readSpaceListing, spaceGroups } from './spaceTree';

const id = (name: string) => `!${name}:harbor.example`;
const forgotten = () =>
  new BackendError({
    code: 'matrix',
    message: 'unknown token',
    matrix: { errcode: 'M_INVALID_PARAM', status: 400 },
  });

/** Answers each request with `answer`; which pages were asked for, and the waits. */
const read = async (answer: (from: string | undefined, count: number) => unknown) => {
  const asked: Array<string | undefined> = [];
  const waits: number[] = [];
  const sizes: number[] = [];
  const rooms = await readSpaceListing(
    {
      request: async ({ query }) => {
        const { from } = Object.fromEntries(query);
        asked.push(from);
        return answer(from, asked.length);
      },
      wait: async (ms) => {
        waits.push(ms);
      },
    },
    id('top'),
    { page: (now) => sizes.push(now.size), problem: () => undefined },
    new AbortController().signal
  );
  return { asked, waits, sizes, rooms: [...rooms.keys()] };
};

test('a listing whose next page was forgotten starts again once, and shows no less meanwhile', async () => {
  const { asked, sizes, rooms } = await read((from, count) => {
    if (from === 'old') throw forgotten();
    if (from === 'new') return { rooms: [{ room_id: id('c') }] };
    const first = [{ room_id: id('a') }, { room_id: id('b') }];
    return { rooms: first, next_batch: count === 1 ? 'old' : 'new' };
  });
  assert.deepEqual(asked, [undefined, 'old', undefined, 'new']);
  assert.deepEqual(sizes, [2, 2, 3]);
  assert.deepEqual(rooms, [id('a'), id('b'), id('c')]);
});

test('a homeserver that forgets every page is asked ever more rarely', async () => {
  let refusals = 0;
  const { waits } = await read((from) => {
    if (from === undefined) return { rooms: [], next_batch: 'next' };
    refusals += 1;
    if (refusals < 6) throw forgotten();
    return { rooms: [] };
  });
  assert.deepEqual(waits, [1000, 1000, 2000, 4000, 8000]);
});

test('pages that name each other end', async () => {
  const { asked } = await read((from) => ({ rooms: [], next_batch: from === 'a' ? 'b' : 'a' }));
  assert.deepEqual(asked, [undefined, 'a', 'b']);
});

test('a rate limit that names no time is waited for longer each time', async () => {
  const { waits } = await read((_, count) => {
    if (count > 3) return { rooms: [] };
    throw new BackendError({
      code: 'matrix',
      message: 'slow down',
      matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429 },
    });
  });
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

test('a link with fields of a wrong shape neither throws nor stands out of order', () => {
  const odd = { roomId: id('odd'), via: ['harbor.example', 5], order: 3, ts: 'soon' };
  const children = [
    { roomId: id('blank'), via: ['harbor.example'], order: '', suggested: false, ts: 2 },
    { roomId: 7, via: ['harbor.example'] },
    { roomId: id('none'), via: 'harbor.example' },
    odd,
  ] as unknown as SpaceChild[];
  const node: SpaceNode = { roomId: id('top'), children };
  const [top] = spaceGroups(id('top'), new Map([[node.roomId, node]]), new Set());
  assert.deepEqual(
    top.rooms?.map(({ roomId, via, suggested, ts }) => ({ roomId, via, suggested, ts })),
    [
      { roomId: id('odd'), via: ['harbor.example'], suggested: false, ts: 0 },
      { roomId: id('blank'), via: ['harbor.example'], suggested: false, ts: 2 },
    ]
  );
});
