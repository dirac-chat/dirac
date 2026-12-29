// The mock world with a picture in every place that has one, for the setting
// that holds them back: everybody, every room, roles, banners, and talk full of
// custom emoji.
import type { AccountSummary, EventItem, TimelineItem } from '../../src/backend/protocol.gen';
import { eventItem, textBody } from './fixtures';
import type { MockBackend } from './mockBackend';
import { ME, PEOPLE, ROOMS, World, picture } from './mockWorld';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FACES: Record<string, string> = Object.fromEntries(
  ['wren', 'heron', 'magpie', 'kestrel', 'plover', 'siskin'].map((name) => [
    name,
    picture(`avatar-${name}`),
  ])
);
const faceOf = (userId: string) => FACES[userId.slice(1, userId.indexOf(':'))];
const personOf = (userId: string) => ({
  userId,
  displayName: PEOPLE[userId as keyof typeof PEOPLE],
  avatarUrl: faceOf(userId),
});
const emote = (name: string) => picture(`emote-${name}`, 64);
const EMOTES = [
  'tea',
  'avocet',
  'bittern',
  'love',
  'sunny',
  'rain',
  'binoculars',
  'nest',
  'egg',
  'feather',
  'wave',
  'moon',
];

/** An earlier message, by somebody who has a picture now. */
const withFace = (item: TimelineItem): TimelineItem =>
  item.kind === 'event' && item.senderProfile
    ? { ...item, senderProfile: { ...item.senderProfile, avatarUrl: faceOf(item.sender) } }
    : item;

/** A text in which `:name:` is an emoji of the pack. */
const talk = (body: string) =>
  textBody(body, {
    format: 'org.matrix.custom.html',
    formatted_body: body.replace(
      /:(\w+):/g,
      (code, name) =>
        `<img data-mx-emoticon src="${emote(name)}" alt="${code}" title="${code}" height="32">`
    ),
  });

export const fillWithPictures = (
  backend: MockBackend,
  world: World,
  answerPath: (backend: MockBackend, path: string, answer: () => unknown) => void,
  /** With what the rooms said before after it, which the screens name. */
  keep = false
) => {
  const { now } = world;
  world.members.splice(
    0,
    world.members.length,
    ...world.members.map((member) => ({ ...member, avatarUrl: faceOf(member.userId) }))
  );
  const accounts = backend.fixture('accounts', {}, null)!;
  accounts.reset(accounts.all().map((one): AccountSummary => ({ ...one, avatarUrl: FACES.wren })));
  const faces: Record<string, string> = {
    [ROOMS.sightings]: picture('room-sightings'),
    [ROOMS.equipment]: picture('room-equipment'),
    [ROOMS.encrypted]: picture('room-nest'),
    [ROOMS.longName]: picture('room-coast'),
    [ROOMS.garden]: picture('space-garden'),
    [ROOMS.oldNotes]: picture('space-old-notes'),
  };
  world.rooms.splice(
    0,
    world.rooms.length,
    ...world.rooms.map((room) => ({
      ...room,
      avatarUrl:
        faces[room.roomId] ??
        (room.dmPartner ? faceOf(room.dmPartner) : undefined) ??
        room.avatarUrl,
    }))
  );
  backend.fixture('rooms', {})!.reset(world.rooms);

  const items: TimelineItem[] = [];
  const say = (
    id: string,
    sender: string,
    ago: number,
    said: Partial<EventItem> & { body: EventItem['body'] }
  ) =>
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
  const reaction = (key: string, ...senders: string[]) => ({
    key,
    shortcode: key.match(/emote-(\w+)-/)?.[1],
    senders: senders.map((userId) => ({ userId, ts: now - HOUR, pending: false })),
  });
  const media = (msgtype: string, body: string, url: string, w: number, h: number) => ({
    t: 'message' as const,
    eventType: 'm.room.message',
    content: { msgtype, body, url, info: { w, h, mimetype: 'image/png', size: 183_500 } },
  });
  items.push({ kind: 'virtual', id: 'start', v: { t: 'timelineStart' } });
  items.push({ kind: 'virtual', id: 'day-1', v: { t: 'dateDivider', ts: now - 6 * HOUR } });
  say('morning', '@heron:example.org', 6 * HOUR, {
    body: talk('Good morning :tea: The north hide is open again.'),
    reactions: [
      reaction('👍', ME, '@magpie:example.org'),
      reaction(emote('tea'), ME, '@siskin:example.org', '@plover:example.net'),
    ],
  });
  say('photo', '@plover:example.net', 5 * HOUR, {
    body: media('m.image', 'marsh.png', picture('photo-marsh', 800, 500), 800, 500),
    reactions: [
      reaction(emote('love'), '@heron:example.org', '@magpie:example.org'),
      reaction(emote('avocet'), '@siskin:example.org'),
    ],
  });
  say('three', '@magpie:example.org', 4.9 * HOUR, { body: talk(':avocet::avocet::avocet:') });
  say('count', '@finch:example.org', 4.8 * HOUR, {
    body: talk(
      'By the old mill? :binoculars: I counted twelve :bittern: and one :avocet: there on Tuesday, and a :nest: with two :egg::egg: in the reeds behind it.'
    ),
  });
  say('sticker', '@siskin:example.org', 4.5 * HOUR, {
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
  say('link', '@kestrel:example.net', 2 * HOUR, {
    body: textBody('The tide table: https://example.org/tides'),
  });
  say('mine', ME, HOUR, {
    body: talk('Then Saturday at seven :sunny: I will bring the long lens.'),
    reactions: [reaction(emote('sunny'), '@heron:example.org', '@finch:example.org')],
  });
  say('last', '@heron:example.org', 20 * MINUTE, {
    body: talk('See you there :wave: and bring a coat, it may :rain:'),
  });
  world.timeline.splice(
    0,
    world.timeline.length,
    ...items,
    ...(keep ? world.timeline.filter(({ id }) => id !== 'start').map(withFace) : [])
  );
  world.roles = {
    100: { name: 'Keeper', color: '#8a5a00', icon: { key: picture('role-keeper', 96) } },
    50: { name: 'Warden', color: '#2f6f4f', icon: { key: picture('role-warden', 96) } },
    0: { name: 'Visitor' },
  };

  world.accountData['im.ponies.user_emotes'] = {
    pack: { display_name: 'My emoji', avatar_url: emote('tea') },
    images: Object.fromEntries([
      ...EMOTES.map((name) => [name, { url: emote(name), body: name, usage: ['emoticon'] }]),
      ['bird', { url: picture('sticker-bird'), body: 'A small bird', usage: ['sticker'] }],
    ]),
  };
  backend.value(
    'recentEmoji',
    {},
    {
      reaction: [
        { key: emote('love'), shortcode: 'love' },
        { key: '👍' },
        { key: emote('tea'), shortcode: 'tea' },
      ],
      message: [
        { key: '🙂' },
        { key: emote('tea'), shortcode: 'tea' },
        { key: emote('avocet'), shortcode: 'avocet' },
      ],
    }
  );
  answerPath(backend, '/capabilities', () => ({
    capabilities: {
      'm.profile_fields': { enabled: true },
      'm.room_versions': { default: '11', available: { '11': 'stable' } },
    },
  }));
  ['heron', 'wren'].forEach((name) =>
    answerPath(backend, encodeURIComponent(`@${name}:example.org`), () => ({
      displayname: name === 'wren' ? 'Wren' : 'Heron',
      avatar_url: FACES[name],
      'chat.commet.profile_banner': picture(`banner-${name}`, 1200, 400),
    }))
  );
};
