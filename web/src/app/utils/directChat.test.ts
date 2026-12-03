import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DirectContent,
  MemberStateEvent,
  convertToDirectChat,
  convertToRoom,
  directChatIo,
  directChatPartner,
  withDirectRoom,
} from './directChat';

const member = (userId: string, membership: string, ts?: number): MemberStateEvent => ({
  state_key: userId,
  origin_server_ts: ts,
  content: { membership },
});

test('a direct chat is with the member who has been in the room longest', () => {
  const members = [
    member('@me:x', 'join', 1),
    member('@late:x', 'join', 30),
    member('@early:x', 'join', 20),
    member('@gone:x', 'leave', 5),
  ];
  assert.equal(directChatPartner(members, '@me:x'), '@early:x');
});

test('with nobody else joined, whoever else the room knew longest', () => {
  const members = [
    member('@me:x', 'join', 1),
    member('@b:x', 'leave', 9),
    member('@a:x', 'invite', 4),
  ];
  assert.equal(directChatPartner(members, '@me:x'), '@a:x');
});

test('ties and missing times are settled the same way whatever the order', () => {
  const tied = [member('@me:x', 'join', 1), member('@b:x', 'join', 7), member('@a:x', 'join', 7)];
  assert.equal(directChatPartner(tied, '@me:x'), '@a:x');
  assert.equal(directChatPartner([...tied].reverse(), '@me:x'), '@a:x');
  const timeless = [member('@me:x', 'join'), member('@d:x', 'join'), member('@c:x', 'join')];
  assert.equal(directChatPartner(timeless, '@me:x'), '@c:x');
  assert.equal(directChatPartner([...timeless].reverse(), '@me:x'), '@c:x');
  // A known time comes before a missing one.
  const mixed = [member('@me:x', 'join', 1), member('@a:x', 'join'), member('@z:x', 'join', 50)];
  assert.equal(directChatPartner(mixed, '@me:x'), '@z:x');
});

test('a room with nobody else is a chat with the account itself', () => {
  // The account's own event is the oldest, and an event naming nobody is
  // not a member: neither may be taken for someone else.
  const members = [
    member('@me:x', 'join', 1),
    { origin_server_ts: 0, content: { membership: 'join' } },
  ];
  assert.equal(directChatPartner(members, '@me:x'), '@me:x');
  assert.equal(directChatPartner([], '@me:x'), '@me:x');
  // Only when there is truly nobody else: someone who left still counts.
  assert.equal(
    directChatPartner([member('@me:x', 'join', 1), member('@left:x', 'leave', 3)], '@me:x'),
    '@left:x'
  );
});

test('the room becomes a chat with one person, and other chats stay as they were', () => {
  const content: DirectContent = {
    '@stranger:x': ['!parlor:x'],
    '@both:x': ['!parlor:x', '!other:x', '!parlor:x'],
    '@ghost:x': [],
    '@friend:x': ['!kitchen:x'],
    '@odd:x': 'not a list',
  };
  assert.deepEqual(withDirectRoom(content, '!parlor:x', '@friend:x'), {
    '@both:x': ['!other:x'],
    '@ghost:x': [],
    '@friend:x': ['!kitchen:x', '!parlor:x'],
    '@odd:x': 'not a list',
  });
  // Already right: nothing changes.
  const settled = { '@friend:x': ['!parlor:x'] };
  assert.deepEqual(withDirectRoom(settled, '!parlor:x', '@friend:x'), settled);
});

test('without the member list nothing is chosen and nothing is written', async () => {
  const writes: DirectContent[] = [];
  await assert.rejects(
    convertToDirectChat(
      {
        members: () => Promise.reject(new Error('no members')),
        readDirect: async () => ({}),
        writeDirect: async (content) => writes.push(content),
      },
      '!parlor:x',
      '@me:x'
    )
  );
  assert.deepEqual(writes, []);
});

test('the list of direct chats is read just before it is written', async () => {
  const writes: DirectContent[] = [];
  const order: string[] = [];
  const partner = await convertToDirectChat(
    {
      members: async () => {
        order.push('members');
        return [member('@me:x', 'join', 1), member('@friend:x', 'join', 2)];
      },
      readDirect: async () => {
        order.push('read');
        return { '@elsewhere:x': ['!far:x'] };
      },
      writeDirect: async (content) => {
        order.push('write');
        writes.push(content);
      },
    },
    '!parlor:x',
    '@me:x'
  );
  assert.equal(partner, '@friend:x');
  assert.deepEqual(order, ['members', 'read', 'write']);
  assert.deepEqual(writes, [{ '@elsewhere:x': ['!far:x'], '@friend:x': ['!parlor:x'] }]);

  const undone: DirectContent[] = [];
  await convertToRoom(
    {
      members: async () => [],
      readDirect: async () => ({ '@friend:x': ['!parlor:x'], '@ghost:x': [] }),
      writeDirect: async (content) => undone.push(content),
    },
    '!parlor:x'
  );
  assert.deepEqual(undone, [{ '@ghost:x': [] }]);
});

test('what another client left under the partner is kept, and any user ID survives', () => {
  assert.deepEqual(withDirectRoom({ '@friend:x': '!kitchen:x' }, '!parlor:x', '@friend:x'), {
    '@friend:x': ['!kitchen:x', '!parlor:x'],
  });
  assert.deepEqual(withDirectRoom({ '@friend:x': { odd: true } }, '!parlor:x', '@friend:x'), {
    '@friend:x': ['!parlor:x'],
  });
  // JSON may name a user `__proto__`; it stays an entry like any other.
  const content = JSON.parse('{"__proto__": ["!far:x"], "@stranger:x": ["!parlor:x"]}');
  const next = withDirectRoom(content, '!parlor:x', '@friend:x');
  assert.deepEqual(Object.keys(next), ['__proto__', '@friend:x']);
  assert.equal(JSON.stringify(next), '{"__proto__":["!far:x"],"@friend:x":["!parlor:x"]}');
  assert.equal(Object.getPrototypeOf(next), Object.prototype);
});

/** A backend that answers as the homeserver would, and records what it was asked. */
const fakeBackend = (answers: {
  members: () => Promise<unknown>;
  direct: () => Promise<unknown>;
}) => {
  const asked: string[] = [];
  const written: DirectContent[] = [];
  const backend = {
    raw: (method: 'GET', path: string) => {
      asked.push(`${method} ${path}`);
      return path.endsWith('/members') ? answers.members() : answers.direct();
    },
    setAccountData: async (type: string, content: DirectContent) => {
      asked.push(`set ${type}`);
      written.push(content);
    },
  };
  return { backend, asked, written };
};

const pause = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test('/converttodm asks the homeserver for the members and the direct chats', async () => {
  const { backend, asked, written } = fakeBackend({
    members: async () => ({
      chunk: [member('@me:x', 'join', 1), member('@friend:x', 'join', 2)],
    }),
    direct: async () => ({ '@stranger:x': ['!parlor:x'], '@ghost:x': [] }),
  });
  const io = directChatIo(backend, '!parlor:x', '@me:x');
  assert.equal(await convertToDirectChat(io, '!parlor:x', '@me:x'), '@friend:x');
  assert.deepEqual(asked, [
    'GET /_matrix/client/v3/rooms/!parlor%3Ax/members',
    'GET /_matrix/client/v3/user/%40me%3Ax/account_data/m.direct',
    'set m.direct',
  ]);
  assert.deepEqual(written, [{ '@ghost:x': [], '@friend:x': ['!parlor:x'] }]);
});

test('a member list held back and then refused is waited for, and nothing is written', async () => {
  const { backend, asked, written } = fakeBackend({
    members: async () => {
      await pause(50);
      throw Object.assign(new Error('members are not ready'), { matrix: { status: 500 } });
    },
    direct: async () => ({}),
  });
  await assert.rejects(
    convertToDirectChat(directChatIo(backend, '!parlor:x', '@me:x'), '!parlor:x', '@me:x'),
    /the room's members could not be read, so nothing was changed/
  );
  assert.equal(asked.length, 1);
  assert.deepEqual(written, []);
});

test('direct chats that are not a list of users are not overwritten', async () => {
  for (const direct of [['!parlor:x'], 'a string', null]) {
    const { backend, written } = fakeBackend({
      members: async () => ({ chunk: [member('@friend:x', 'join', 2)] }),
      direct: async () => direct,
    });
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      convertToDirectChat(directChatIo(backend, '!parlor:x', '@me:x'), '!parlor:x', '@me:x'),
      /the list of direct chats could not be read/
    );
    assert.deepEqual(written, []);
  }
  // An account that never had direct chats starts a list.
  const { backend, written } = fakeBackend({
    members: async () => ({ chunk: [member('@friend:x', 'join', 2)] }),
    direct: () => Promise.reject(Object.assign(new Error('none'), { matrix: { status: 404 } })),
  });
  await convertToDirectChat(directChatIo(backend, '!parlor:x', '@me:x'), '!parlor:x', '@me:x');
  assert.deepEqual(written, [{ '@friend:x': ['!parlor:x'] }]);
});
