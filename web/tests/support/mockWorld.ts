// A whole account for the pages that run the real app on the mock backend:
// rooms, spaces, messages, invites, sessions and what the homeserver answers.
// Everything is invented, and every time is measured from the page's clock,
// so that the same world is drawn on every load.

import { namesShared } from './namesShared';
import type {
  AccountSummary,
  Device,
  EventItem,
  JsonValue,
  ListedNotification,
  Member,
  RawRequestParams,
  RoomDetails,
  RoomStateEvent,
  RoomSummary,
  RoomThread,
  SpaceNode,
  TimelineItem,
  Unread,
  UserPresence,
} from '../../src/backend/protocol.gen';
import { PROTOCOL_VERSION } from '../../src/backend/protocol.gen';
import { MockBackend, backendError } from './mockBackend';
import { eventItem, member, noUnread, roomDetails, roomSummary, textBody } from './fixtures';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const ME = '@wren:example.org';
export const HOMESERVER = 'https://matrix.example.org';

/** An address the picture server (`mockPictures.mjs`) draws in this size. */
export const picture = (name: string, width = 256, height = width): string =>
  `mxc://example.org/${name}-${width}x${height}`;

export const PEOPLE = {
  [ME]: 'Wren',
  '@heron:example.org': 'Heron',
  '@magpie:example.org': 'Magpie',
  '@finch:example.org': 'Finch',
  '@kestrel:example.net': 'Kestrel of the Northern Moors and Upland Valleys',
  '@plover:example.net': 'Plover',
  '@siskin:example.org': 'Siskin',
  '@dunlin:example.org': 'Dunlin',
} as const;
const WITH_PICTURE = new Set(['@heron:example.org', '@magpie:example.org', '@plover:example.net']);
const nameOf = (userId: string): string | undefined => PEOPLE[userId as keyof typeof PEOPLE];
const avatarOf = (userId: string): string | undefined =>
  WITH_PICTURE.has(userId) ? picture(`avatar-${userId.slice(1, userId.indexOf(':'))}`) : undefined;
const personOf = (userId: string) => ({
  userId,
  displayName: nameOf(userId),
  avatarUrl: avatarOf(userId),
});

export const ROOMS = {
  general: '!general:example.org',
  sightings: '!sightings:example.org',
  equipment: '!equipment:example.org',
  voice: '!voice:example.org',
  archive: '!archive:example.org',
  quiet: '!quiet:example.org',
  empty: '!empty:example.org',
  encrypted: '!encrypted:example.org',
  replaced: '!replaced:example.org',
  longName: '!long-name:example.org',
  heron: '!heron:example.org',
  magpie: '!magpie:example.org',
  fieldNotes: '!field-notes:example.org',
  garden: '!garden:example.org',
  oldNotes: '!old-notes:example.org',
  inviteRoom: '!invite-room:example.net',
  inviteChat: '!invite-chat:example.org',
  inviteSpace: '!invite-space:example.net',
  notJoined: '!not-joined:example.net',
} as const;

const powerLevels: JsonValue = {
  users: { [ME]: 100, '@heron:example.org': 50 },
  users_default: 0,
  events: { 'm.room.name': 50, 'm.room.power_levels': 100, 'm.space.child': 50 },
  events_default: 0,
  state_default: 50,
  ban: 50,
  kick: 50,
  redact: 50,
  invite: 0,
};

const unread = (fields: Partial<Unread>): Unread => ({ ...noUnread(), ...fields });
const news = (messages: number, notifications = 0, mentions = 0): Unread =>
  unread({
    messages,
    notifications,
    mentions,
    listed: notifications,
    dot: messages > 0,
    activity: messages > 0,
    server: { notifications, highlights: mentions },
  });

const makeRooms = (now: number): RoomSummary[] => {
  const room = (
    roomId: string,
    name: string,
    ago: number,
    fields: Partial<RoomSummary> = {}
  ): RoomSummary =>
    roomSummary({
      roomId,
      name,
      recencyTs: now - ago,
      joinRule: 'invite',
      joinedCount: 6,
      ...fields,
    });
  const chat = (roomId: string, partner: string, ago: number, fields: Partial<RoomSummary> = {}) =>
    room(roomId, nameOf(partner) ?? partner, ago, {
      isDirect: true,
      directTargets: [partner],
      dmPartner: partner,
      heroes: [personOf(partner)],
      avatarUrl: avatarOf(partner),
      joinedCount: 2,
      encrypted: true,
      ...fields,
    });
  const invitation = (roomId: string, name: string, fields: Partial<RoomSummary>): RoomSummary =>
    room(roomId, name, 3 * HOUR, {
      membership: 'invited',
      invitedCount: 1,
      ...fields,
    });
  return [
    room(ROOMS.general, 'General', 4 * MINUTE, {
      topic: 'Where the day starts. Plans for the week are pinned; see https://example.org/plans.',
      canonicalAlias: '#general:example.org',
      avatarUrl: picture('room-general'),
      joinRule: 'public',
      joinedCount: 8,
    }),
    room(ROOMS.sightings, 'Sightings', 9 * MINUTE, {
      topic: 'What you saw, and where',
      unread: news(12, 3, 1),
      joinRule: 'restricted',
    }),
    room(ROOMS.equipment, 'Equipment', 2 * HOUR, { unread: news(4), joinRule: 'knock' }),
    room(ROOMS.voice, 'Morning call', 26 * HOUR, { roomType: 'org.matrix.msc3417.call' }),
    room(ROOMS.archive, 'Archive', 9 * DAY, { lowPriority: true }),
    room(ROOMS.quiet, 'Quiet corner', 5 * HOUR, {
      unread: unread({ messages: 7, muted: true, activity: true }),
      notificationMode: 'mute',
    }),
    room(ROOMS.empty, 'Fresh start', 30 * HOUR, { joinedCount: 1 }),
    room(ROOMS.encrypted, 'Nest locations', 40 * MINUTE, {
      encrypted: true,
      favorite: true,
      unread: news(1, 1),
    }),
    room(ROOMS.replaced, 'Counts 2024', 50 * DAY, {
      tombstoned: true,
      successor: ROOMS.general,
    }),
    room(
      ROOMS.longName,
      'Planning for the long autumn count along the coast and its many small islands',
      7 * HOUR,
      { unread: news(140, 120, 100) }
    ),
    chat(ROOMS.heron, '@heron:example.org', 12 * MINUTE, { unread: news(2, 2) }),
    chat(ROOMS.magpie, '@magpie:example.org', 3 * DAY),
    room(ROOMS.fieldNotes, 'Field Notes', DAY, {
      isSpace: true,
      roomType: 'm.space',
      topic: 'Notes, counts and plans of the watchers',
      avatarUrl: picture('space-field-notes'),
      canonicalAlias: '#field-notes:example.org',
      joinRule: 'public',
      joinedCount: 24,
    }),
    room(ROOMS.garden, 'Garden Club', 2 * DAY, { isSpace: true, roomType: 'm.space' }),
    room(ROOMS.oldNotes, 'Older notes', 3 * DAY, { isSpace: true, roomType: 'm.space' }),
    invitation(ROOMS.inviteRoom, 'Harbor watch', {
      inviter: personOf('@plover:example.net'),
      topic: 'Everything that passes the harbor',
      inviteReason: 'You asked about the terns.',
      joinedCount: 31,
      avatarUrl: picture('room-harbor'),
    }),
    invitation(ROOMS.inviteChat, 'Siskin', {
      isDirect: true,
      directTargets: ['@siskin:example.org'],
      dmPartner: '@siskin:example.org',
      inviter: personOf('@siskin:example.org'),
      encrypted: true,
      joinedCount: 1,
    }),
    invitation(ROOMS.inviteSpace, 'Coastal Paths', {
      isSpace: true,
      roomType: 'm.space',
      inviter: personOf('@kestrel:example.net'),
      joinedCount: 112,
    }),
  ];
};

const SPACES: SpaceNode[] = [
  {
    roomId: ROOMS.fieldNotes,
    children: [ROOMS.general, ROOMS.sightings, ROOMS.equipment, ROOMS.voice, ROOMS.oldNotes].map(
      (roomId, index) => ({
        roomId,
        via: ['example.org'],
        order: `a${index}`,
        suggested: roomId === ROOMS.sightings,
        ts: index,
      })
    ),
  },
  {
    roomId: ROOMS.oldNotes,
    children: [{ roomId: ROOMS.archive, via: ['example.org'], suggested: false, ts: 1 }],
  },
  {
    // Rooms the user is not in: the homeserver is asked what they are.
    roomId: ROOMS.garden,
    children: ['!tides:example.net', '!maps:example.net', '!swaps:example.net'].map(
      (roomId, index) => ({ roomId, via: ['example.net'], suggested: index === 1, ts: index })
    ),
  },
];

const makeMembers = (now: number): Member[] =>
  Object.keys(PEOPLE).map((userId, index) =>
    member({
      ...personOf(userId),
      membershipTs: now - (40 - index) * DAY,
      powerLevel: { [ME]: 100, '@heron:example.org': 50 }[userId] ?? 0,
    })
  );

type Said = Partial<EventItem> & { body: EventItem['body'] };

/** The messages of a room, oldest first, with the ids the screens name. */
const makeTimeline = (now: number): TimelineItem[] => {
  const items: TimelineItem[] = [];
  const say = (id: string, sender: string, ago: number, said: Said) => {
    items.push(
      eventItem({
        id,
        eventId: `$${id}`,
        sender,
        senderProfile: personOf(sender),
        ts: now - ago,
        isOwn: sender === ME,
        editable: sender === ME,
        ...said,
      })
    );
  };
  const media = (msgtype: string, body: string, rest: Record<string, JsonValue>): Said => ({
    body: {
      t: 'message',
      eventType: 'm.room.message',
      content: { msgtype, body, ...rest },
    },
  });
  const day = (id: string, ago: number) =>
    items.push({ kind: 'virtual', id, v: { t: 'dateDivider', ts: now - ago } });

  items.push({ kind: 'virtual', id: 'start', v: { t: 'timelineStart' } });
  day('day-1', 2 * DAY);
  say('created', '@heron:example.org', 2 * DAY, {
    body: {
      t: 'state',
      eventType: 'm.room.create',
      stateKey: '',
      content: { room_version: '11' },
    },
  });
  say('joined', '@finch:example.org', 2 * DAY - HOUR, {
    body: {
      t: 'membership',
      userId: '@finch:example.org',
      change: 'joined',
      content: { membership: 'join', displayname: 'Finch' },
    },
  });
  say('topic', '@heron:example.org', 2 * DAY - 2 * HOUR, {
    body: {
      t: 'state',
      eventType: 'm.room.topic',
      stateKey: '',
      content: { topic: 'Where the day starts' },
    },
  });
  say('hello', '@heron:example.org', 2 * DAY - 3 * HOUR, {
    body: textBody('Good morning. The new list for the week is pinned.'),
    receipts: [{ userId: '@kestrel:example.net', ts: now - DAY }],
  });
  say('hello-2', '@heron:example.org', 2 * DAY - 3 * HOUR - MINUTE, {
    body: textBody('Add your name beside the mornings you can take.'),
    reactions: [
      {
        key: '👍',
        senders: [ME, '@finch:example.org', '@magpie:example.org'].map((userId) => ({
          userId,
          ts: now - DAY,
          pending: false,
        })),
      },
      {
        key: '🌿',
        senders: [{ userId: '@plover:example.net', ts: now - DAY, pending: false }],
      },
    ],
  });
  say('formatted', '@magpie:example.org', 2 * DAY - 4 * HOUR, {
    body: textBody('What to bring', {
      format: 'org.matrix.custom.html',
      formatted_body: [
        '<h3>What to bring</h3>',
        '<p><strong>Warm layers</strong>, <em>dry socks</em> and <code>batteries</code>; ',
        'see <a href="https://example.org/packing">the packing list</a>.</p>',
        '<ul><li>Binoculars</li><li>Notebook<ul><li>and a spare pencil</li></ul></li></ul>',
        '<blockquote>There is no bad weather, only a missing hat.</blockquote>',
        '<pre><code class="language-js">const count = birds.filter((bird) =&gt; bird.ringed);\n',
        '// 42\n</code></pre>',
        '<p>The place: <span data-mx-spoiler>behind the old mill</span></p>',
      ].join(''),
    }),
  });
  day('day-2', DAY);
  say('photo', '@plover:example.net', DAY, {
    ...media('m.image', 'marsh.png', {
      url: picture('photo-marsh', 800, 500),
      info: { w: 800, h: 500, mimetype: 'image/png', size: 183_500 },
    }),
  });
  say('photo-2', '@plover:example.net', DAY - MINUTE, {
    ...media('m.image', 'reeds.png', {
      url: picture('photo-reeds', 400, 600),
      info: { w: 400, h: 600, mimetype: 'image/png', size: 98_200 },
    }),
  });
  say('reply', ME, DAY - 5 * MINUTE, {
    body: textBody('Lovely light. Was that before sunrise?'),
    inReplyTo: {
      eventId: '$photo',
      event: {
        t: 'ready',
        event: {
          eventId: '$photo',
          sender: '@plover:example.net',
          senderProfile: personOf('@plover:example.net'),
          ts: now - DAY,
          body: textBody('marsh.png'),
          local: false,
          failed: false,
        },
      },
    },
    edited: true,
    receipts: [
      { userId: '@heron:example.org', ts: now - HOUR },
      { userId: '@magpie:example.org', ts: now - HOUR },
    ],
  });
  say('file', '@finch:example.org', DAY - 20 * MINUTE, {
    ...media('m.file', 'autumn-count.pdf', {
      url: picture('file-count'),
      info: { mimetype: 'application/pdf', size: 1_482_000 },
    }),
  });
  say('sound', '@finch:example.org', DAY - 22 * MINUTE, {
    ...media('m.audio', 'curlew.ogg', {
      url: picture('sound-curlew'),
      info: { mimetype: 'audio/ogg', size: 320_000, duration: 14_000 },
    }),
  });
  say('poll', '@magpie:example.org', DAY - 40 * MINUTE, {
    body: {
      t: 'poll',
      eventType: 'org.matrix.msc3381.poll.start',
      content: {},
      poll: {
        question: 'Which morning suits you?',
        kind: 'org.matrix.msc3381.poll.disclosed',
        maxSelections: 1,
        answers: [
          { id: 'sat', text: 'Saturday' },
          { id: 'sun', text: 'Sunday, if it stays dry' },
          { id: 'none', text: 'Neither' },
        ],
        votes: [
          { answerId: 'sat', count: 3, voters: [ME, '@heron:example.org', '@finch:example.org'] },
          { answerId: 'sun', count: 1, voters: ['@plover:example.net'] },
        ],
        voterCount: 4,
        ownAnswers: ['sat'],
        unreadable: 0,
        incomplete: false,
        editable: false,
        hasBeenEdited: false,
      },
    },
  });
  say('sticker', '@siskin:example.org', DAY - 50 * MINUTE, {
    body: {
      t: 'sticker',
      eventType: 'm.sticker',
      content: {
        body: 'A small bird',
        url: picture('sticker-bird'),
        info: { w: 256, h: 256, mimetype: 'image/png' },
      },
    },
  });
  day('day-3', 5 * HOUR);
  say('thread-root', '@heron:example.org', 5 * HOUR, {
    body: textBody('Shall we move the hide closer to the water?'),
    threadSummary: {
      count: 3,
      latest: {
        t: 'ready',
        event: {
          eventId: '$thread-3',
          sender: '@finch:example.org',
          senderProfile: personOf('@finch:example.org'),
          ts: now - 4 * HOUR,
          body: textBody('I can bring the boards.'),
          local: false,
          failed: false,
        },
      },
    },
  });
  say('deleted', '@dunlin:example.org', 4 * HOUR, { body: { t: 'redacted' } });
  say('locked', '@dunlin:example.org', 4 * HOUR - MINUTE, {
    body: { t: 'utd', cause: 'unknown' },
  });
  say('notice', '@dunlin:example.org', 3 * HOUR, {
    ...media('m.notice', 'The gate closes at six this evening.', {}),
  });
  say('emote', '@siskin:example.org', 2 * HOUR, {
    ...media('m.emote', 'waves from the dunes', {}),
  });
  items.push({ kind: 'virtual', id: 'marker', v: { t: 'readMarker' } });
  say('mention', '@heron:example.org', 40 * MINUTE, {
    body: textBody('Wren: could you take the north side tomorrow?', {
      format: 'org.matrix.custom.html',
      formatted_body:
        `<a href="https://matrix.to/#/${ME}">Wren</a>: ` +
        'could you take the north side tomorrow?',
    }),
    highlighted: true,
  });
  say('big-emoji', '@magpie:example.org', 30 * MINUTE, { body: textBody('🦆🦆') });
  say('link', '@finch:example.org', 20 * MINUTE, {
    body: textBody('The tide table: https://example.org/tides'),
  });
  say('mine', ME, 10 * MINUTE, {
    body: textBody('Yes, I will be there from seven.'),
    receipts: [{ userId: '@finch:example.org', ts: now - 9 * MINUTE }],
  });
  say('waiting', ME, 5 * MINUTE, {
    body: textBody('I will bring the long lens too.'),
    eventId: undefined,
    txnId: 'waiting',
    sendState: { t: 'pending', since: now - 5 * MINUTE },
  });
  say('failed', ME, 4 * MINUTE, {
    body: textBody('And tea.'),
    eventId: undefined,
    txnId: 'failed',
    sendState: { t: 'failed', reason: { t: 'forbidden' }, error: 'You cannot write here.' },
  });
  return items;
};

const makeThread = (now: number): TimelineItem[] =>
  [
    ['thread-root', '@heron:example.org', 5 * HOUR, 'Shall we move the hide closer to the water?'],
    ['thread-1', '@plover:example.net', 4.6 * HOUR, 'Only if the reeds are cut first.'],
    ['thread-2', ME, 4.4 * HOUR, 'They are, since Tuesday.'],
    ['thread-3', '@finch:example.org', 4 * HOUR, 'I can bring the boards.'],
  ].map(([id, sender, ago, body]) =>
    eventItem({
      id: id as string,
      eventId: `$${id}`,
      sender: sender as string,
      senderProfile: personOf(sender as string),
      ts: now - (ago as number),
      isOwn: sender === ME,
      threadRoot: id === 'thread-root' ? undefined : '$thread-root',
      body: textBody(body as string),
    })
  );

const makeThreads = (now: number): RoomThread[] => {
  const summary = (id: string, sender: string, ago: number, body: string) => ({
    eventId: `$${id}`,
    sender,
    senderProfile: personOf(sender),
    ts: now - ago,
    body: textBody(body),
    local: false,
    failed: false,
  });
  return [
    {
      rootId: '$thread-root',
      root: summary(
        'thread-root',
        '@heron:example.org',
        5 * HOUR,
        'Shall we move the hide closer to the water?'
      ),
      latest: summary('thread-3', '@finch:example.org', 4 * HOUR, 'I can bring the boards.'),
      ts: now - 4 * HOUR,
      unread: { messages: 1, notifications: 1, mentions: 0 },
    },
    {
      rootId: '$hello',
      root: summary('hello', '@heron:example.org', 2 * DAY, 'Good morning.'),
      latest: summary('hello-answer', '@siskin:example.org', DAY, 'Morning!'),
      ts: now - DAY,
      unread: { messages: 0, notifications: 0, mentions: 0 },
    },
  ];
};

/** A few plain messages, for the rooms nobody looks at closely. */
const makeShortTimeline = (roomId: string, now: number): TimelineItem[] => {
  const key = roomId.slice(1, roomId.indexOf(':'));
  return [
    { kind: 'virtual', id: `${key}-day`, v: { t: 'dateDivider', ts: now - 3 * HOUR } },
    ...['Two of them by the bridge.', 'Still there an hour later.', 'Noted, thank you.'].map(
      (body, index) => {
        const sender = ['@magpie:example.org', '@magpie:example.org', ME][index];
        return eventItem({
          id: `${key}-${index}`,
          eventId: `$${key}-${index}`,
          sender,
          senderProfile: personOf(sender),
          ts: now - 3 * HOUR + index * 20 * MINUTE,
          isOwn: sender === ME,
          editable: sender === ME,
          body: textBody(body),
        });
      }
    ),
  ];
};

const emotePack: JsonValue = {
  pack: { display_name: 'Marsh birds', avatar_url: picture('emote-avocet', 64) },
  images: {
    avocet: { url: picture('emote-avocet', 64), body: 'Avocet' },
    bittern: { url: picture('emote-bittern', 64), body: 'Bittern' },
    curlew: { url: picture('emote-curlew', 64), body: 'Curlew', usage: ['sticker'] },
  },
};

const makeState = (now: number, roomId: string, room: RoomSummary | undefined) => {
  const one = (content: JsonValue, stateKey = ''): RoomStateEvent => ({
    stateKey,
    eventId: `$state-${stateKey}`,
    sender: ME,
    ts: now - 20 * DAY,
    content,
  });
  const byType: Record<string, RoomStateEvent[]> = {
    'm.room.create': [one({ creator: ME, room_version: '11', type: room?.roomType })],
    'm.room.name': [one({ name: room?.name ?? roomId })],
    'm.room.topic': room?.topic ? [one({ topic: room.topic })] : [],
    'm.room.avatar': room?.avatarUrl ? [one({ url: room.avatarUrl })] : [],
    'm.room.power_levels': [one(powerLevels)],
    'm.room.join_rules': [
      one(
        room?.joinRule === 'restricted'
          ? {
              join_rule: 'restricted',
              allow: [{ type: 'm.room_membership', room_id: ROOMS.fieldNotes }],
            }
          : { join_rule: room?.joinRule ?? 'invite' }
      ),
    ],
    'm.room.history_visibility': [one({ history_visibility: 'shared' })],
    'm.room.guest_access': [one({ guest_access: 'forbidden' })],
    'm.room.canonical_alias': room?.canonicalAlias ? [one({ alias: room.canonicalAlias })] : [],
    'm.room.encryption': room?.encrypted ? [one({ algorithm: 'm.megolm.v1.aes-sha2' })] : [],
    'm.room.pinned_events': roomId === ROOMS.general ? [one({ pinned: ['$hello', '$photo'] })] : [],
    'im.ponies.room_emotes': roomId === ROOMS.general ? [one(emotePack, 'marsh')] : [],
    'm.room.tombstone': room?.tombstoned
      ? [one({ body: 'This room has a new one.', replacement_room: room.successor ?? '' })]
      : [],
    'm.space.child': (SPACES.find((space) => space.roomId === roomId)?.children ?? []).map(
      (child) =>
        one({ via: child.via, order: child.order, suggested: child.suggested }, child.roomId)
    ),
  };
  return byType;
};

const makeDevices = (now: number): Device[] => [
  {
    deviceId: 'MOCKDEVICE',
    displayName: 'Dirac on Linux',
    lastSeenTs: now - MINUTE,
    lastSeenIp: '192.0.2.10',
    current: true,
    hasKeys: true,
    verified: true,
    ed25519Key: 'mock/key/of/this/session/AAAAAAAAAAAAAAAAAAA',
    verificationError: false,
  },
  {
    deviceId: 'OTHERPHONE',
    displayName: 'Dirac on Android',
    lastSeenTs: now - 2 * DAY,
    lastSeenIp: '192.0.2.11',
    current: false,
    hasKeys: true,
    verified: true,
    verificationError: false,
  },
  {
    deviceId: 'OLDLAPTOP',
    lastSeenTs: now - 90 * DAY,
    lastSeenIp: '198.51.100.7',
    current: false,
    hasKeys: true,
    verified: false,
    verificationError: false,
  },
];

const makeNotifications = (now: number, timeline: TimelineItem[]): ListedNotification[] => {
  const listed = (
    roomId: string,
    id: string,
    sender: string,
    ago: number,
    content: JsonValue,
    highlight: boolean,
    read: boolean
  ): ListedNotification => ({
    roomId,
    read,
    ts: now - ago,
    highlight,
    senderName: nameOf(sender),
    senderAvatarUrl: avatarOf(sender),
    event: {
      event_id: `$${id}`,
      room_id: roomId,
      sender,
      type: 'm.room.message',
      origin_server_ts: now - ago,
      content,
    },
  });
  const text = (body: string): JsonValue => ({ msgtype: 'm.text', body });
  const mention = timeline.find((item) => item.id === 'mention') as EventItem | undefined;
  return [
    listed(
      ROOMS.sightings,
      'sightings-1',
      '@magpie:example.org',
      9 * MINUTE,
      text('Wren, is this the one you saw last week?'),
      true,
      false
    ),
    listed(
      ROOMS.heron,
      'heron-2',
      '@heron:example.org',
      12 * MINUTE,
      text('Have you got the keys?'),
      false,
      false
    ),
    listed(
      ROOMS.general,
      'mention',
      '@heron:example.org',
      40 * MINUTE,
      mention?.body.t === 'message' ? mention.body.content : text(''),
      true,
      true
    ),
  ];
};

/** What a room is to somebody who only asks its homeserver about it. */
const publicSummary = (room: RoomSummary): JsonValue => ({
  room_id: room.roomId,
  name: room.name,
  topic: room.topic,
  avatar_url: room.avatarUrl,
  canonical_alias: room.canonicalAlias,
  num_joined_members: room.joinedCount,
  room_type: room.roomType,
  join_rule: room.joinRule,
  world_readable: false,
  guest_can_join: false,
});

const PUBLIC_ROOMS: JsonValue[] = [
  ['tides', 'Tides and Currents', 'When the water comes and goes', 1204],
  ['maps', 'Map Room', 'Paths, contours and old surveys', 412],
  ['weather', 'Weather Station', 'Readings every hour, talk in between', 88],
  ['swaps', 'Swaps', undefined, 9],
].map(([id, name, topic, count]) => ({
  room_id: `!${id}:example.net`,
  name,
  topic,
  avatar_url: id === 'swaps' ? undefined : picture(`room-${id}`),
  canonical_alias: `#${id}:example.net`,
  num_joined_members: count,
  world_readable: true,
  guest_can_join: false,
  join_rule: 'public',
}));

export type World = {
  now: number;
  rooms: RoomSummary[];
  members: Member[];
  timeline: TimelineItem[];
  accountData: Record<string, JsonValue>;
  devices: Device[];
  notifications: ListedNotification[];
  /** What every room calls its levels, where a variation names them. */
  roles?: JsonValue;
};

const POOL = { bytes: 48_000_000, budget: 256_000_000, items: 312 };
const STAMP = { revision: 1, session: 'mock' };

/** Answers the requests the page makes of the homeserver itself. */
const answerRaw = (backend: MockBackend, world: World, request: RawRequestParams): JsonValue => {
  const { method } = request;
  const path = decodeURIComponent(request.path);
  const roomOf = (id: string) => world.rooms.find((room) => room.roomId === id);
  const inRoom = path.match(/\/rooms\/([^/]+)(\/.*)$/);
  if (method === 'GET') {
    if (path.endsWith('/capabilities')) {
      return {
        capabilities: {
          'm.change_password': { enabled: true },
          'm.room_versions': { default: '11', available: { '10': 'stable', '11': 'stable' } },
        },
      };
    }
    if (path.endsWith('/media/config')) return { 'm.upload.size': 104_857_600 };
    if (path.endsWith('/joined_rooms')) {
      return {
        joined_rooms: world.rooms
          .filter((room) => room.membership === 'joined')
          .map((room) => room.roomId),
      };
    }
    if (path.endsWith('/preview_url')) {
      const url = request.query?.find(([name]) => name === 'url')?.[1];
      return {
        'og:url': url,
        'og:title': 'Tide table for the estuary',
        'og:description': 'High and low water for every day of the season, with the height.',
        'og:site_name': 'Estuary Office',
        'og:image': picture('preview-tides', 600, 315),
        'og:image:width': 600,
        'og:image:height': 315,
      };
    }
    if (path.endsWith('/account/3pid')) {
      return {
        threepids: [{ medium: 'email', address: 'wren@example.org', validated_at: 1, added_at: 1 }],
      };
    }
    if (path.endsWith('/pushers')) return { pushers: [] };
    if (path.endsWith('/thirdparty/protocols')) return {};
    if (path.includes('/account_data/')) {
      const type = path.slice(path.lastIndexOf('/') + 1);
      const content = world.accountData[type];
      if (content === undefined) {
        throw backendError('matrix', 'Not found', { errcode: 'M_NOT_FOUND', status: 404 });
      }
      return content;
    }
    if (path.includes('/profile/')) {
      const userId = path.slice(path.lastIndexOf('/') + 1);
      return { displayname: nameOf(userId), avatar_url: avatarOf(userId) };
    }
    if (path.includes('/directory/list/room/')) return { visibility: 'private' };
    if (path.includes('/directory/room/')) {
      throw backendError('matrix', 'Not found', { errcode: 'M_NOT_FOUND', status: 404 });
    }
    const summary = path.match(/\/room_summary\/(.+)$/) ?? path.match(/\/summary\/(.+)$/);
    if (summary) {
      const known = roomOf(summary[1]);
      return known
        ? publicSummary(known)
        : {
            room_id: summary[1],
            name: 'Upland Ponds',
            topic: 'Dragonflies, mostly',
            num_joined_members: 57,
            join_rule: 'public',
            canonical_alias: '#upland-ponds:example.net',
          };
    }
    if (inRoom) {
      const [, roomId, rest] = inRoom;
      if (rest === '/hierarchy') {
        const children = SPACES.find((space) => space.roomId === roomId)?.children ?? [];
        return {
          rooms: [roomId, ...children.map((child) => child.roomId)].flatMap((id) => {
            const joined = roomOf(id);
            const room = joined
              ? publicSummary(joined)
              : PUBLIC_ROOMS.find((one) => (one as { room_id: string }).room_id === id);
            return room ? [{ ...(room as Record<string, JsonValue>), children_state: [] }] : [];
          }),
        };
      }
      if (rest === '/aliases') {
        return { aliases: [roomOf(roomId)?.canonicalAlias].filter((one) => one !== undefined) };
      }
      const state = makeState(world.now, roomId, roomOf(roomId));
      if (rest === '/state') {
        return Object.entries(state).flatMap(([type, events]) =>
          events.map((event) => ({
            type,
            state_key: event.stateKey,
            event_id: event.eventId,
            sender: event.sender,
            origin_server_ts: event.ts,
            content: event.content,
            room_id: roomId,
          }))
        );
      }
      const [, type, key] = rest.match(/^\/state\/([^/]+)\/?(.*)$/) ?? [];
      const event = state[type]?.find((one) => one.stateKey === (key ?? ''));
      if (event) return event.content;
      const served = rest.match(/\/event\/\$(.+)$/);
      if (served) {
        return rawEvent(world, roomId, served[1]);
      }
      if (rest.includes('/relations/')) return { chunk: [] };
      if (type) throw backendError('matrix', 'Not found', { errcode: 'M_NOT_FOUND', status: 404 });
    }
  }
  if (method === 'POST' && path.endsWith('/publicRooms')) {
    return { chunk: PUBLIC_ROOMS, total_room_count_estimate: PUBLIC_ROOMS.length };
  }
  if (method === 'POST' && path.endsWith('/search')) {
    const results = ['mine', 'hello', 'formatted'].map((id) => ({
      rank: 1,
      result: rawEvent(world, ROOMS.general, id),
    }));
    return {
      search_categories: { room_events: { results, count: results.length, highlights: ['hello'] } },
    };
  }
  throw backend.unsupported(`raw.request ${method} ${path}`);
};

const rawEvent = (world: World, roomId: string, id: string): JsonValue => {
  const item = [...world.timeline, ...makeShortTimeline(roomId, world.now)].find(
    (one) => one.id === id
  ) as EventItem | undefined;
  return {
    event_id: `$${id}`,
    room_id: roomId,
    sender: item?.sender ?? ME,
    type: 'm.room.message',
    origin_server_ts: item?.ts ?? world.now,
    content: item && 'content' in item.body ? item.body.content : { msgtype: 'm.text', body: id },
  };
};

/** Fills a backend with the world. The page's own variations come on top. */
export const makeWorld = (backend: MockBackend, now: number): World => {
  const timeline = makeTimeline(now);
  const world: World = {
    now,
    rooms: makeRooms(now),
    members: makeMembers(now),
    timeline,
    devices: makeDevices(now),
    notifications: makeNotifications(now, timeline),
    accountData: {
      'm.direct': {
        '@heron:example.org': [ROOMS.heron],
        '@magpie:example.org': [ROOMS.magpie],
      },
      'im.ponies.user_emotes': emotePack,
      'im.ponies.emote_rooms': { rooms: { [ROOMS.general]: { marsh: {} } } },
      'm.ignored_user_list': { ignored_users: { '@cuckoo:example.net': {} } },
      'chat.dirac.pinned_rooms': { room_ids: [ROOMS.longName] },
    },
  };
  const roomOf = (roomId: string) => world.rooms.find((room) => room.roomId === roomId);
  const eventOf = (eventId: string) =>
    world.timeline.find((item) => item.kind === 'event' && item.eventId === eventId) as
      | EventItem
      | undefined;

  backend.value(
    'session',
    {},
    {
      userId: ME,
      deviceId: 'MOCKDEVICE',
      homeserver: HOMESERVER,
      sync: 'running',
      refused: false,
      roomListLoaded: true,
      roomCount: world.rooms.length,
      recovery: 'enabled',
      verified: true,
      verificationError: false,
      verificationChecking: false,
      identityReplaced: false,
      identityDamaged: false,
      identityMissing: false,
    }
  );
  backend.keyed('rooms', {}, world.rooms);
  backend.keyed('spaces', {}, SPACES);
  backend.keyed('typingRooms', {}, []);
  backend.value('inView', {}, true);
  backend.value(
    'keyBackup',
    {},
    {
      state: 'enabled',
      waiting: 0,
      uploadFailed: false,
      restored: true,
      recovering: false,
      restoreFailed: false,
      backupAvailable: true,
    }
  );
  backend.value('devices', {}, { devices: world.devices, status: 'ready' });
  backend.value('devices.link', {}, null);
  backend.value('auth.qr', {}, null);
  backend.value('verification', {}, null);
  backend.value('push', {}, { pusher: 'noToken' });
  backend.value('incomingCalls', {}, []);
  backend.value('readElsewhere', {}, null);
  backend.value('ownPresence', {}, { presence: 'online', disabled: false, untold: false });
  backend.value(
    'recentEmoji',
    {},
    {
      reaction: [{ key: '👍' }, { key: '🌿' }, { key: '🦆' }],
      message: [{ key: '🙂' }, { key: picture('emote-avocet', 64), shortcode: 'avocet' }],
    }
  );
  backend.value(
    'searchIndex',
    {},
    {
      enabled: true,
      settled: true,
      roomsKnown: true,
      withheld: 0,
      stamp: STAMP,
      rooms: [ROOMS.general, ROOMS.encrypted, ROOMS.heron].map((roomId, index) => ({
        roomId,
        messages: 1200 - index * 400,
        picked: true,
        history: 'complete',
        oldest: now - 200 * DAY,
        newest: now - MINUTE,
        waitingForKeys: 0,
      })) as never,
    }
  );
  backend.onStream('notifications', (params, account, mock) =>
    mock.value('notifications', params, null, account)
  );
  backend.onStream('room', ({ roomId }, account, mock) => {
    const summary = roomOf(roomId);
    if (!summary) return undefined;
    const details: RoomDetails = roomDetails(summary, {
      creators: [ME],
      powerLevels,
      ownPowerLevel: 100,
      historyVisibility: 'shared',
      guestAccess: 'forbidden',
      altAliases: roomId === ROOMS.general ? ['#start:example.org'] : [],
      pinnedEventIds: roomId === ROOMS.general ? ['$hello', '$photo'] : [],
      fullyReadEventId: roomId === ROOMS.general ? '$emote' : undefined,
    });
    return mock.value('room', { roomId }, details, account);
  });
  backend.onStream('members', ({ roomId }, account, mock) =>
    mock.keyed('members', { roomId }, world.members, account)
  );
  backend.onStream('roomState', (params, account, mock) =>
    mock.keyed(
      'roomState',
      params,
      (params.type === 'in.cinny.room.power_level_tags' && world.roles
        ? [{ stateKey: '', eventId: '$roles', sender: ME, ts: now, content: world.roles }]
        : makeState(now, params.roomId, roomOf(params.roomId))[params.type]) ?? [],
      account
    )
  );
  backend.onStream('timeline', (params, account, mock) => {
    const { roomId, focus } = params;
    let items = makeShortTimeline(roomId, now);
    if (roomId === ROOMS.empty) {
      items = [{ kind: 'virtual', id: 'start', v: { t: 'timelineStart' } }];
    }
    if (roomId === ROOMS.general) items = world.timeline;
    if (focus.t === 'thread') items = makeThread(now);
    if (focus.t === 'pinned') {
      items = world.timeline.filter((item) => item.id === 'hello' || item.id === 'photo');
    }
    return mock.list('timeline', params, items, account);
  });
  backend.onStream('threads', ({ roomId }, account, mock) =>
    mock.keyed('threads', { roomId }, roomId === ROOMS.general ? makeThreads(now) : [], account)
  );
  backend.onStream('mentionRecency', (params, account, mock) =>
    mock.value('mentionRecency', params, [{ userId: '@heron:example.org', spoke: now }], account)
  );
  backend.onStream('typing', ({ roomId }, account, mock) =>
    mock.value('typing', { roomId }, [], account)
  );
  backend.onStream('eventChanges', (params, account, mock) =>
    mock.value('eventChanges', params, { seq: 0, recent: [], missed: 0 }, account)
  );
  backend.onStream('replacedPeople', (params, account, mock) =>
    mock.value('replacedPeople', params, [], account)
  );
  backend.onStream('heldHistory', (params, account, mock) =>
    mock.value('heldHistory', params, [], account)
  );
  backend.onStream('userVerification', (params, account, mock) =>
    mock.value(
      'userVerification',
      params,
      { hasIdentity: true, verified: params.userId === '@heron:example.org' },
      account
    )
  );
  backend.onStream('userRooms', (params, account, mock) =>
    mock.value(
      'userRooms',
      params,
      { shared: [ROOMS.general, ROOMS.sightings], bannedIn: [] },
      account
    )
  );
  backend.onStream('readers', (params, account, mock) =>
    mock.value('readers', params, ['@heron:example.org', '@finch:example.org'], account)
  );
  backend.onStream('accountData', (params, account, mock) =>
    mock.value('accountData', params, world.accountData[params.type] ?? null, account)
  );
  backend.onStream('accountDataEvents', (params, account, mock) =>
    mock.keyed(
      'accountDataEvents',
      params,
      Object.entries(world.accountData).map(([type, content]) => ({ type, content })),
      account
    )
  );
  backend.onStream('presence', (params, account, mock) =>
    mock.keyed(
      'presence',
      params,
      Object.keys(PEOPLE).map(
        (userId, index): UserPresence => ({
          userId,
          presence: (['online', 'unavailable', 'offline'] as const)[index % 3],
          statusMsg: index === 1 ? 'Out at the hide' : undefined,
          currentlyActive: index % 3 === 0,
          lastActiveTs: now - index * HOUR,
          checkedTs: now,
          stale: false,
        })
      ),
      account
    )
  );

  backend.handle('app.hello', () => ({
    protocolVersion: PROTOCOL_VERSION,
    host: 'web' as const,
    capabilities: ['localSearch' as const, 'mediaCache' as const, 'imageCompression' as const],
  }));
  backend.handle('app.state', () => ({
    lastActive: backend.account,
    sessionsLeft: [],
    retired: [],
    listedUsers: [backend.account],
    listedSignIns: [],
  }));
  const done = () => null;
  (
    [
      'accounts.setActive',
      'app.dismissSessionsLeft',
      'app.dismissRetired',
      'devices.refresh',
      'emoji.importUsage',
      'notifications.ack',
      'notifications.inFront',
      'notifications.setRules',
      'prefetch.setLinkPreviews',
      'presence.inUse',
      'profile.refresh',
      'room.checkMembership',
      'room.dropTyping',
      'room.markRead',
      'room.setTyping',
      'room.stopMentions',
      'room.warm',
      'search.setIndexing',
      'session.networkChanged',
      'timeline.markRead',
      'user.ignore',
      'user.unignore',
    ] as const
  ).forEach((method) => backend.handle(method, done as never));
  backend.handle('timeline.paginate', () => ({ reachedEnd: true }));
  backend.handle('threads.more', () => ({ reachedEnd: true }));
  backend.handle('room.prepareToEncrypt', () => true);
  backend.handle('room.loadDeparted', () => null);
  backend.handle('room.via', () => ['example.org', 'example.net']);
  backend.handle('room.mentionNames', () => []);
  backend.handle('user.namesShared', (params) => namesShared(params));
  const mentions = () => ({
    found: [{ eventId: '$mention', ts: now - 40 * MINUTE }],
    scanned: 40,
    undecryptable: 0,
    oldestTs: now - 2 * DAY,
    reached: true,
    changed: [],
    names: [],
  });
  backend.handle('room.mentions', mentions);
  backend.handle('room.mentionsLoaded', mentions);
  backend.handle('room.mention', () => ({
    item: eventOf('$mention'),
    stamp: STAMP,
    withheld: false,
  }));
  const stateOf = (roomId: string, type: string): JsonValue[] =>
    (makeState(now, roomId, roomOf(roomId))[type] ?? []).map((event) => ({
      type,
      state_key: event.stateKey,
      sender: event.sender,
      event_id: event.eventId,
      room_id: roomId,
      content: event.content,
    }));
  backend.handle('room.getStates', ({ roomIds, type }) =>
    roomIds.map((roomId) => ({ roomId, events: stateOf(roomId, type) }))
  );
  backend.handle('room.getState', ({ roomId, type, stateKey }) =>
    stateOf(roomId, type).filter(
      (event) =>
        stateKey === undefined || (event as Record<string, JsonValue>).state_key === stateKey
    )
  );
  backend.handle('event.item', ({ eventId }) => {
    const item = eventOf(eventId);
    if (!item) throw backendError('not_found', 'No such event');
    return item;
  });
  backend.handle('event.raw', ({ roomId, eventId }) => rawEvent(world, roomId, eventId.slice(1)));
  backend.handle('event.decryptionInfo', () => ({}));
  backend.handle('notifications.list', () => ({ notifications: world.notifications }));
  backend.handle('notifications.local', () => []);
  backend.handle('notifications.stillUnread', ({ messages }) => messages.map(() => true));
  backend.handle('notifications.canDeliver', () => null);
  backend.handle('user.rooms', () => ({ shared: [ROOMS.general], bannedIn: [] }));
  backend.handle('user.verification', () => ({ hasIdentity: true, verified: false }));
  backend.handle('homeserver.features', () => ({ reportRoom: true, reportRoomUnstable: false }));
  backend.handle('session.syncStalls', () => []);
  backend.handle('session.anyUnsent', () => false);
  backend.handle('call.transports', () => ({ transports: [] } as never));
  backend.handle('account.listData', () =>
    Object.entries(world.accountData).map(([type, content]) => ({ type, content }))
  );
  backend.handle('devices.linkSupport', () => null);
  backend.handle('devices.accountManagement', () => ({ remove: {}, unreachable: false }));
  backend.handle('crypto.backupInfo', () => ({
    version: '3',
    count: 4821,
    keyMatches: true,
    trusted: true,
    setupUnfinished: false,
  }));
  backend.handle('crypto.requestDeviceVerification', () => {
    backend.fixture('verification', {})!.set({
      flowId: 'flow-2',
      incoming: false,
      otherUserId: ME,
      otherDeviceId: 'OLDLAPTOP',
      phase: 'requested',
      canScan: false,
      cancelledHere: false,
      keysMismatched: false,
      deviceVerified: false,
      crossed: false,
      expired: false,
    });
    return null;
  });
  backend.handle('crypto.stagedRecoveryKey', () => ({}));
  backend.handle('prefetch.roomChoice', () => 'default' as const);
  backend.handle('prefetch.state', () => ({
    settings: {
      enabled: true,
      pictureStorage: 1_000_000_000,
      videos: false,
      videoLimit: 20_000_000,
      videoStorage: 1_000_000_000,
      networkPeriod: 'day' as const,
      largePublicRooms: false,
    },
    used: 12_000_000,
    thumbnails: POOL,
    generated: POOL,
    pictures: POOL,
    videos: { ...POOL, bytes: 0, items: 0 },
    makesThumbnails: false,
  }));
  const hit = (id: string) => ({
    event: rawEvent(world, ROOMS.general, id),
    reactions: [],
  });
  backend.handle('search.messages', ({ query }: { query?: string } & object) => ({
    results: query === 'nothing' ? [] : ['mine', 'hello', 'formatted'].map(hit),
    stamp: STAMP,
  }));
  backend.handle('search.count', () => ({ count: 3, stamp: STAMP }));
  backend.handle('search.suggest', () => ({ items: [], stamp: STAMP }));
  backend.handle('search.emoji', () => ({ items: [], stamp: STAMP }));
  backend.handle('search.message', ({ eventId }) => ({ hit: hit(eventId.slice(1)), stamp: STAMP }));
  backend.handle('auth.discover', () => ({
    baseUrl: HOMESERVER,
    versions: ['v1.11'],
    slidingSync: true,
    passwordLogin: true,
    oauth: false,
    sso: { providers: [{ id: 'nest', name: 'Nest ID' }] },
  }));
  backend.handle('auth.registerFlows', () => ({
    status: 'open' as const,
    flows: [['m.login.dummy']],
    params: {},
  }));
  backend.handle('accounts.beginLogin', () => ({ account: 'pending:slot-2' } as never));
  backend.handle('raw.request', (request) => answerRaw(backend, world, request));
  return world;
};

/** A second account, for what only shows with more than one. */
export const otherAccount = (fields: Partial<AccountSummary> = {}): AccountSummary => ({
  account: '@wren:example.net',
  slot: 'slot-2',
  phase: 'ready',
  userId: '@wren:example.net',
  deviceId: 'MOCKDEVICE2',
  homeserver: 'https://matrix.example.net',
  displayName: 'Wren (work)',
  order: 1,
  sync: 'running',
  unread: { notifications: 3, mentions: 1 },
  ...fields,
});
