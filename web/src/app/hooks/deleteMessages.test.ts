import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteMessages, MessagesPage } from './deleteMessages';

const user = '@alice:example.org';

test('delete continues past an empty history page with a continuation', async () => {
  const pages: Record<string, MessagesPage> = {
    first: {
      end: 'gap',
      chunk: [{ event_id: '$other', type: 'm.room.message', sender: '@bob:example.org' }],
    },
    gap: { end: 'last', chunk: [] },
    last: { chunk: [{ event_id: '$match', type: 'm.room.message', sender: user }] },
  };
  const visited: string[] = [];
  const redacted: string[] = [];
  await deleteMessages(
    'first',
    [user],
    ['m.room.message'],
    async (token) => {
      visited.push(token);
      return pages[token];
    },
    async (id) => redacted.push(id)
  );
  assert.deepEqual(visited, ['first', 'gap', 'last']);
  assert.deepEqual(redacted, ['$match']);
});

test('delete stops on a repeated continuation or a failed page', async () => {
  const redact = async () => {};
  const visited: string[] = [];
  await assert.rejects(
    deleteMessages(
      'first',
      [user],
      [],
      async (token) => {
        visited.push(token);
        return { end: token === 'first' ? 'next' : 'first' };
      },
      redact
    ),
    /repeated a history page/
  );
  assert.deepEqual(visited, ['first', 'next']);

  const failed = new Error('history unavailable');
  await assert.rejects(
    deleteMessages(
      'first',
      [user],
      [],
      async () => {
        throw failed;
      },
      redact
    ),
    (error) => error === failed
  );
});
