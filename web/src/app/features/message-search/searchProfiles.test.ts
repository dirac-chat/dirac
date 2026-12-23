import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunCommand } from '../../../backend/hooks';
import type { SearchEvent } from './searchIndex';
import type { ResultGroup } from './useMessageSearch';
import { mentionedUsers, withStoredProfiles } from './searchProfiles';

const ROOM = '!harbor:example.org';

const message = (sender: string, content: Record<string, unknown>): SearchEvent => ({
  event_id: `$${sender}-${String(content.body)}`,
  room_id: ROOM,
  sender,
  origin_server_ts: 1,
  type: 'm.room.message',
  content,
});

const mention = (userId: string, name: string, rest: string) =>
  message('@ines:example.org', {
    msgtype: 'm.text',
    body: `${name}: ${rest}`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${userId}">${name}</a>: ${rest}`,
  });

/** A backend whose stored room state names some members, counting reads. */
const backend = (names: Record<string, string>) => {
  const asked: string[] = [];
  const command = (async (method: string, params: { stateKey?: string }) => {
    assert.equal(method, 'room.getState');
    const userId = params.stateKey ?? '';
    asked.push(userId);
    const displayname = names[userId];
    return displayname ? [{ content: { membership: 'join', displayname } }] : [];
  }) as unknown as RunCommand;
  return { command, asked };
};

test('finds the users a message links to, from its latest edit', () => {
  const edited = message('@ines:example.org', {
    body: '* x',
    'm.new_content': {
      body: 'x',
      formatted_body: '<a href="https://matrix.to/#/@marta:example.org">Marta</a> x',
    },
  });
  assert.deepEqual(mentionedUsers(edited), ['@marta:example.org']);
  assert.deepEqual(
    mentionedUsers(
      message('@ines:example.org', {
        body: 'see https://matrix.to/#/@ola:example.org and https://matrix.to/#/!room:example.org',
      })
    ),
    ['@ola:example.org']
  );
});

test('a homeserver that does not answer keeps back no result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const command = (async (method: string) =>
    method === 'raw.request' ? new Promise(() => {}) : []) as unknown as RunCommand;
  const item = {
    rank: 0,
    event: message('@far:example.org', { msgtype: 'm.text', body: 'hello' }),
    context: { events_before: [], events_after: [], profile_info: {} },
  };
  const named = withStoredProfiles(command, [{ roomId: ROOM, items: [item] }]);
  // Until it is asked, nothing waits.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  t.mock.timers.tick(5_000);
  assert.deepEqual(await named, [{ roomId: ROOM, items: [item] }]);
});

test('names mentioned users and senders the results came without', async () => {
  const { command, asked } = backend({
    '@marta:example.org': 'Marta Quill',
    '@ines:example.org': 'Ines Varga',
  });
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: mention('@marta:example.org', 'Marta', 'the rope is short'),
          context: { events_before: [], events_after: [], profile_info: {} },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(group.items[0].context.profile_info, {
    '@ines:example.org': { displayname: 'Ines Varga' },
    '@marta:example.org': { displayname: 'Marta Quill' },
  });
  assert.deepEqual(asked.sort(), ['@ines:example.org', '@marta:example.org']);
});

test('uses the current room profile even when the homeserver gives a complete old profile', async () => {
  const asked: string[] = [];
  const avatarUrl = 'mxc://example.org/current-portrait';
  const command = (async (_method: string, { stateKey }: { stateKey: string }) => {
    asked.push(stateKey);
    return stateKey === '@ines:example.org'
      ? [{ content: { membership: 'join', displayname: 'Ines North', avatar_url: avatarUrl } }]
      : [];
  }) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: mention('@ola:example.org', 'Ola', 'hello'),
          context: {
            events_before: [],
            events_after: [],
            profile_info: {
              '@ines:example.org': {
                displayname: 'Ines Varga',
                avatar_url: 'mxc://example.org/homeserver-portrait',
              },
            },
          },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  // Ola is not stored: the pill falls back to the user ID, as before.
  assert.deepEqual(group.items[0].context.profile_info, {
    '@ines:example.org': {
      displayname: 'Ines North',
      avatar_url: avatarUrl,
    },
  });
  assert.deepEqual(asked.sort(), ['@ines:example.org', '@ola:example.org']);
});

test('does not resurrect a removed room picture from a search result', async () => {
  const sender = '@ines:example.org';
  const command = (async () => [
    {
      content: { membership: 'join', displayname: 'Ines Varga' },
    },
  ]) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body: 'the rope is short' }),
          context: {
            events_before: [],
            events_after: [],
            profile_info: { [sender]: { avatar_url: 'mxc://example.org/old-portrait' } },
          },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(group.items[0].context.profile_info, {
    [sender]: { displayname: 'Ines Varga' },
  });
});

test('reads an uncached sender once for the page, without reading the whole member list', async () => {
  const sender = '@ines:example.org';
  const avatarUrl = 'mxc://example.org/room-portrait';
  const asked: string[] = [];
  const command = (async (method: string, params: { stateKey?: string; path?: string }) => {
    asked.push(method);
    if (method === 'room.getState') {
      assert.equal(params.stateKey, sender);
      return [];
    }
    assert.equal(method, 'raw.request');
    assert.match(params.path ?? '', /\/state\/m\.room\.member\/%40ines%3Aexample\.org$/);
    return { displayname: 'Ines Varga', avatar_url: avatarUrl };
  }) as unknown as RunCommand;
  const groups = ['the rope', 'the lantern'].map(
    (body, index): ResultGroup => ({
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body }),
          context: {
            events_before: [],
            events_after: [],
            profile_info: index === 0 ? { [sender]: { avatar_url: avatarUrl } } : {},
          },
        },
      ],
    })
  );
  const results = await withStoredProfiles(command, groups);
  assert.deepEqual(asked, ['room.getState', 'raw.request']);
  results.forEach((result) => {
    assert.deepEqual(result.items[0].context.profile_info, {
      [sender]: { displayname: 'Ines Varga', avatar_url: avatarUrl },
    });
  });
});

test('keeps the previous portrait and name when a leave event omits them', async () => {
  const sender = '@marta:example.org';
  const previous = { displayname: 'Marta Quill', avatar_url: 'mxc://example.org/portrait' };
  const command = (async () => [
    { content: { membership: 'leave' }, unsigned: { prev_content: previous } },
  ]) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body: 'the rope is short' }),
          context: { events_before: [], events_after: [], profile_info: {} },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(group.items[0].context.profile_info, { [sender]: previous });
});

test('reads the departed sender of an old hit when the leave has no previous profile', async () => {
  const sender = '@marta:example.org';
  const previous = { displayname: 'Marta Quill', avatar_url: 'mxc://example.org/portrait' };
  const command = (async (method: string, params: { path?: string; query?: string[][] }) => {
    if (method === 'room.getState') return [{ content: { membership: 'leave' } }];
    assert.equal(method, 'raw.request');
    assert.match(params.path ?? '', /\/context\//);
    assert.equal(params.query?.find(([key]) => key === 'limit')?.[1], '0');
    return { state: [{ type: 'm.room.member', state_key: sender, content: previous }] };
  }) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body: 'the rope is short' }),
          context: { events_before: [], events_after: [], profile_info: {} },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(group.items[0].context.profile_info, { [sender]: previous });
});

test('keeps the name and portrait the search supplied when no member event can be read', async () => {
  const sender = '@ines:example.org';
  const supplied = { displayname: 'Ines Varga', avatar_url: 'mxc://example.org/portrait' };
  const asked: string[] = [];
  const command = (async (method: string) => {
    asked.push(method);
    // The stored state cannot be read, and the homeserver's answer fails.
    throw new Error(method === 'room.getState' ? 'unavailable' : 'the request failed');
  }) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body: 'the rope is short' }),
          context: { events_before: [], events_after: [], profile_info: { [sender]: supplied } },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(asked, ['room.getState', 'raw.request']);
  assert.deepEqual(group.items[0].context.profile_info, { [sender]: supplied });
});

test('keeps what the search supplied for a departed sender whose earlier profile cannot be read', async () => {
  const sender = '@marta:example.org';
  const supplied = { displayname: 'Marta Quill', avatar_url: 'mxc://example.org/portrait' };
  const command = (async (method: string) => {
    if (method === 'room.getState') return [{ content: { membership: 'leave' } }];
    throw new Error('the context request failed');
  }) as unknown as RunCommand;
  const groups: ResultGroup[] = [
    {
      roomId: ROOM,
      items: [
        {
          rank: 0,
          event: message(sender, { body: 'the rope is short' }),
          context: { events_before: [], events_after: [], profile_info: { [sender]: supplied } },
        },
      ],
    },
  ];
  const [group] = await withStoredProfiles(command, groups);
  assert.deepEqual(group.items[0].context.profile_info, { [sender]: supplied });
});

test('names a departed sender at each hit as they were then', async () => {
  const sender = '@marta:example.org';
  const before = { displayname: 'Marta Quill' };
  const after = { displayname: 'Marta Quill', avatar_url: 'mxc://example.org/later-portrait' };
  const command = (async (method: string, params: { path?: string }) => {
    if (method === 'room.getState') return [{ content: { membership: 'leave' } }];
    const atLater = (params.path ?? '').includes(encodeURIComponent('$later'));
    return {
      state: [{ type: 'm.room.member', state_key: sender, content: atLater ? after : before }],
    };
  }) as unknown as RunCommand;
  const hit = (id: string) => ({
    rank: 0,
    event: { ...message(sender, { body: id }), event_id: `$${id}` },
    context: { events_before: [], events_after: [], profile_info: {} },
  });
  const [group] = await withStoredProfiles(command, [
    { roomId: ROOM, items: [hit('earlier'), hit('later')] },
  ]);
  assert.deepEqual(group.items[0].context.profile_info, { [sender]: before });
  assert.deepEqual(group.items[1].context.profile_info, { [sender]: after });
});
