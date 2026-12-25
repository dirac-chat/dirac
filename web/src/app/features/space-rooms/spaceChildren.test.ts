import assert from 'node:assert/strict';
import test from 'node:test';
import { ChildContent, ChildIO, changeChild, isListed, removeChild } from './spaceChildren';

/** A homeserver's child events, and the writes made to them. */
const homeserver = (events: Record<string, ChildContent>, unreadable = false) => {
  const stored = { ...events };
  const writes: string[] = [];
  const io: ChildIO = {
    async read(spaceId, childId) {
      if (unreadable) throw new Error('M_FORBIDDEN');
      return stored[`${spaceId}/${childId}`];
    },
    async write(spaceId, childId, content) {
      writes.push(`${spaceId}/${childId}`);
      stored[`${spaceId}/${childId}`] = content;
    },
  };
  return { io, stored, writes };
};

test('a child event without a valid server to join through no longer lists its room', () => {
  assert.equal(isListed({ via: ['example.org'] }), true);
  assert.equal(isListed({ via: ['not a server', 'example.org:8448'] }), true);
  assert.equal(isListed({}), false);
  assert.equal(isListed({ via: [] }), false);
  assert.equal(isListed({ via: [''] }), false);
  assert.equal(isListed({ via: ['not a server'] }), false);
  assert.equal(isListed({ via: 'example.org' }), false);
});

test('a change keeps what the homeserver has now, including what another admin wrote', async () => {
  const { io, stored } = homeserver({
    '!guild/!hall': { via: ['example.org'], order: 'b', 'org.example.note': 'kept' },
  });
  await changeChild(io, '!guild', '!hall', { suggested: true });
  assert.deepEqual(stored['!guild/!hall'], {
    via: ['example.org'],
    order: 'b',
    'org.example.note': 'kept',
    suggested: true,
  });
});

test('a change to a link removed meanwhile is refused and writes nothing', async () => {
  const { io, writes } = homeserver({ '!guild/!hall': {} });
  await assert.rejects(changeChild(io, '!guild', '!hall', { suggested: true }), /no longer lists/);
  assert.deepEqual(writes, []);
});

test('a read that fails writes nothing', async () => {
  const { io, writes } = homeserver({ '!guild/!hall': { via: ['example.org'] } }, true);
  await assert.rejects(
    changeChild(io, '!guild', '!hall', { suggested: true }),
    /Couldn’t check the listing in .*\. Nothing changed\./
  );
  await assert.rejects(removeChild(io, '!guild', '!hall'), /Couldn’t check the listing/);
  assert.deepEqual(writes, []);
});

test('removing a link someone already removed writes nothing', async () => {
  const { io, writes } = homeserver({
    '!guild/!hall': {},
    '!guild/!dock': { via: ['example.org'] },
  });
  await removeChild(io, '!guild', '!hall');
  await removeChild(io, '!guild', '!dock');
  assert.deepEqual(writes, ['!guild/!dock']);
});
