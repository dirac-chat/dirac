import assert from 'node:assert/strict';
import test from 'node:test';
import { ChildContent } from '../lobby/spaceChildren';
import { addChildren } from './addChildren';

const space = (children: Record<string, ChildContent>, failing: string[] = []) => {
  const stored = { ...children };
  const writes: string[] = [];
  return {
    stored,
    writes,
    io: {
      readChildren: async () => new Map(Object.entries(stored)),
      via: async () => ['example.org'],
      writeChild: async (roomId: string, content: ChildContent) => {
        if (failing.includes(roomId)) throw new Error('M_LIMIT_EXCEEDED');
        writes.push(roomId);
        stored[roomId] = content;
      },
    },
  };
};

test('a room listed after it was picked keeps the event someone wrote for it', async () => {
  const listed = { via: ['example.org'], suggested: true, order: 'a' };
  const { io, stored, writes } = space({ '!hall': listed, '!gone': {} });
  const failed = await addChildren(io, [
    { roomId: '!hall' },
    { roomId: '!dock' },
    { roomId: '!gone' },
  ]);
  assert.deepEqual(failed, []);
  assert.deepEqual(writes, ['!dock', '!gone']);
  assert.deepEqual(stored['!hall'], listed);
  assert.deepEqual(stored['!dock'], { auto_join: false, suggested: false, via: ['example.org'] });
});

test('the rooms that could not be added are returned', async () => {
  const { io, writes } = space({}, ['!dock']);
  const failed = await addChildren(io, [{ roomId: '!dock' }, { roomId: '!hall' }]);
  assert.deepEqual(failed, [{ roomId: '!dock' }]);
  assert.deepEqual(writes, ['!hall']);
});

test('a space that cannot be read is not written to', async () => {
  const { io, writes } = space({});
  await assert.rejects(
    addChildren({ ...io, readChildren: async () => Promise.reject(new Error('M_FORBIDDEN')) }, [
      { roomId: '!dock' },
    ]),
    /M_FORBIDDEN/
  );
  assert.deepEqual(writes, []);
});
