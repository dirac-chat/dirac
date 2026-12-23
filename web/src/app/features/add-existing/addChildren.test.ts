import assert from 'node:assert/strict';
import test from 'node:test';
import { ChildContent } from '../space-rooms/spaceChildren';
import { addChildren, AddChildrenIO } from './addChildren';

const space = (
  children: Record<string, ChildContent>,
  options: { failing?: string[]; via?: string[]; before?: (roomId: string) => void } = {}
) => {
  const stored = { ...children };
  const writes: string[] = [];
  const io: AddChildrenIO = {
    readChild: async (roomId) => stored[roomId],
    via: async () => options.via ?? ['example.org'],
    writeChild: async (roomId, content) => {
      options.before?.(roomId);
      if (options.failing?.includes(roomId)) throw new Error('M_LIMIT_EXCEEDED');
      writes.push(roomId);
      stored[roomId] = content;
    },
  };
  return { io, stored, writes };
};

test('a room listed after it was picked keeps the event someone wrote for it', async () => {
  const listed = { via: ['example.org'], suggested: true, order: 'a' };
  const { io, stored, writes } = space({ '!hall': listed, '!gone': {} });
  const failed = await addChildren(
    io,
    [{ roomId: '!hall' }, { roomId: '!dock' }, { roomId: '!gone' }],
    'own.example.org'
  );
  assert.deepEqual(failed, []);
  assert.deepEqual(writes, ['!dock', '!gone']);
  assert.deepEqual(stored['!hall'], listed);
  assert.deepEqual(stored['!dock'], { auto_join: false, suggested: false, via: ['example.org'] });
});

test('a room listed by someone else while the others are added is read again, not overwritten', async () => {
  const theirs = { via: ['example.org'], suggested: true };
  const box: { stored?: Record<string, ChildContent> } = {};
  const { io, stored, writes } = space(
    {},
    {
      before: (roomId) => {
        if (roomId === '!dock' && box.stored) box.stored['!hall'] = theirs;
      },
    }
  );
  box.stored = stored;
  await addChildren(io, [{ roomId: '!dock' }, { roomId: '!hall' }], 'own.example.org');
  assert.deepEqual(writes, ['!dock']);
  assert.deepEqual(stored['!hall'], theirs);
});

test('a room with no server found to join it through is listed through the account s own', async () => {
  const { io, stored } = space({}, { via: [] });
  await addChildren(io, [{ roomId: '!dock' }], 'own.example.org');
  assert.deepEqual(stored['!dock'], {
    auto_join: false,
    suggested: false,
    via: ['own.example.org'],
  });
});

test('the rooms that could not be added are returned with why', async () => {
  const { io, writes } = space({}, { failing: ['!dock'] });
  const failed = await addChildren(
    io,
    [{ roomId: '!dock' }, { roomId: '!hall' }],
    'own.example.org'
  );
  assert.deepEqual(
    failed.map(({ room }) => room),
    [{ roomId: '!dock' }]
  );
  assert.deepEqual(writes, ['!hall']);
});

test('a room whose event cannot be read is not written', async () => {
  const { io, writes } = space({});
  const failed = await addChildren(
    { ...io, readChild: async () => Promise.reject(new Error('M_FORBIDDEN')) },
    [{ roomId: '!dock' }],
    'own.example.org'
  );
  assert.equal(failed.length, 1);
  assert.deepEqual(writes, []);
});
