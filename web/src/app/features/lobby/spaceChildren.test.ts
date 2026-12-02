import assert from 'node:assert/strict';
import test from 'node:test';
import { isListed, readChildContents } from './spaceChildren';

test('a space lists its children with the whole of each event', async () => {
  const contents = await readChildContents(
    async () => [
      { state_key: '!hall', content: { via: ['example.org'], auto_join: true, 'org.example': 1 } },
      { state_key: '!gone', content: {} },
      { content: { via: ['example.org'] } },
    ],
    'Guild'
  );
  assert.deepEqual(Object.fromEntries(contents), {
    '!hall': { via: ['example.org'], auto_join: true, 'org.example': 1 },
    '!gone': {},
  });
});

test('a failed read fails, and never passes for a space with no children', async () => {
  await assert.rejects(
    readChildContents(async () => {
      throw new Error('timed out');
    }, 'Guild'),
    /What Guild lists could not be read, so nothing was changed/
  );
});

test('a child event without servers to join through no longer lists its room', () => {
  assert.equal(isListed({ via: ['example.org'] }), true);
  assert.equal(isListed({}), false);
  assert.equal(isListed({ via: [] }), false);
  assert.equal(isListed({ via: [''] }), false);
  assert.equal(isListed({ via: 'example.org' }), false);
});
