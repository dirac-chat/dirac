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

test('messages that cannot be deleted are counted, and hold back none', async () => {
  const chunk = ['$one', '$two', '$three'].map((id) => ({
    event_id: id,
    type: 'm.room.message',
    sender: user,
  }));
  const redacted: string[] = [];
  const { asked, failures } = await deleteMessages(
    'first',
    [user],
    [],
    async () => ({ chunk }),
    async (id) => {
      if (id === '$two') throw new Error('too old');
      redacted.push(id);
    }
  );
  assert.equal(asked, 3);
  assert.deepEqual(redacted, ['$one', '$three']);
  assert.deepEqual(
    failures.map(({ item, error }) => [item, (error as Error).message]),
    [['$two', 'too old']]
  );
});

test('what makes up the room is deleted only when its type is named', async () => {
  const event = (type: string, state?: string) => ({
    event_id: state === undefined ? type : `state ${type}`,
    type,
    sender: user,
    ...(state === undefined ? {} : { state_key: state }),
  });
  const chunk = [
    event('m.room.message'),
    event('m.room.encrypted'),
    event('m.sticker'),
    event('m.reaction'),
    event('m.poll.start'),
    event('org.matrix.msc3381.poll.response'),
    event('org.matrix.msc3381.poll.end'),
    event('org.example.other'),
    event('m.room.create', ''),
    event('m.room.name', ''),
    event('m.room.power_levels', ''),
    event('m.room.member', user),
    event('m.room.message', ''),
  ];
  const deleted = async (types: string[]) => {
    const ids: string[] = [];
    const page = async () => ({ chunk });
    const { asked } = await deleteMessages('first', [user], types, page, async (id) =>
      ids.push(id)
    );
    assert.equal(asked, ids.length);
    return ids;
  };
  assert.deepEqual(await deleted([]), [
    'm.room.message',
    'm.room.encrypted',
    'm.sticker',
    'm.reaction',
    'm.poll.start',
    'org.matrix.msc3381.poll.response',
    'org.matrix.msc3381.poll.end',
  ]);
  assert.deepEqual(await deleted(['m.room.name']), ['state m.room.name']);
});
