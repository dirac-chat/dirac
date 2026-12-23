// The rooms and spaces of the invented accounts, with what is set for them.
import type { JsonValue, RoomSummary } from '../../src/backend/protocol.gen';
import { roomSummary } from './fixtures';
import type { InventedRoom, RoomState } from './settingsRooms';
import {
  ADA,
  ASTRO,
  BRIEFS,
  FILM,
  FINN,
  HARBOR,
  IRIS,
  JUN,
  ME,
  MIKA,
  NOVA,
  OWL,
  PIET,
  RHO,
  SKY,
  STUDIO,
  TOMAS,
} from './inventedPeople';
import astro from '../fixtures/portraits/astro.svg';
import finn from '../fixtures/portraits/finn.svg';
import nova from '../fixtures/portraits/nova.svg';

/** A picture of a pack; the harness serves the drawing its address names. */
const image = (name: string) => ({
  url: `mxc://harbor.example/emoji-${name}`,
  info: { w: 96, h: 96, mimetype: 'image/png' },
});
export const pack = (
  name: string,
  names: string[],
  meta: Record<string, string> = {}
): JsonValue => ({
  pack: { display_name: name, ...meta },
  images: Object.fromEntries(names.map((one) => [one, image(one)])),
});

/** A room with the least that is set for every one. */
export const inventedRoom = (
  summary: RoomSummary,
  {
    version = '10',
    creator = MIKA,
    ...more
  }: Partial<Omit<InventedRoom, 'summary'>> & {
    version?: string;
    creator?: string;
  } = {}
): InventedRoom => ({
  summary,
  members: [ME],
  ...more,
  state: {
    'm.room.create': { '': { room_version: version, creators: [creator] } },
    'm.room.name': { '': { name: summary.name } },
    'm.room.power_levels': { '': { users: { [creator]: 100 } } },
    'm.room.join_rules': { '': { join_rule: 'invite' } },
    ...(summary.avatarUrl ? { 'm.room.avatar': { '': { url: summary.avatarUrl } } } : {}),
    ...(summary.topic ? { 'm.room.topic': { '': { topic: summary.topic } } } : {}),
    ...(summary.encrypted
      ? { 'm.room.encryption': { '': { algorithm: 'm.megolm.v1.aes-sha2' } } }
      : {}),
    ...more.state,
  } as RoomState,
});

const LEVELS = {
  users: { [MIKA]: 100, [IRIS.userId]: 50, [NOVA.userId]: 50 },
  events: {
    'm.room.name': 50,
    'm.room.power_levels': 100,
    'm.room.join_rules': 100,
    'm.room.canonical_alias': 100,
    'm.room.history_visibility': 100,
    'm.room.encryption': 100,
    'm.room.tombstone': 150,
    'org.matrix.msc3401.call.member': 0,
    // Another app's.
    'org.example.garden': 25,
  },
  notifications: { room: 50, 'org.example.siren': 75 },
};

const VIA = { via: ['harbor.example'] };

export const INVENTED: Record<string, InventedRoom[]> = {
  [MIKA]: [
    inventedRoom(
      roomSummary({
        roomId: ASTRO,
        name: 'Astrophotography',
        avatarUrl: astro,
        topic: 'Clear skies, long exposures',
        heroes: [FINN, IRIS, PIET],
        joinedCount: 48,
        encrypted: true,
      }),
      {
        version: '12',
        creator: FINN.userId,
        members: [
          TOMAS,
          FINN,
          { ...ADA, membershipTs: 9 },
          IRIS,
          ME,
          JUN,
          NOVA,
          { userId: '@wren:sky.example', displayName: 'Wren', membership: 'invited' },
          { userId: '@gale:elsewhere.example', membership: 'banned', changedBy: MIKA },
          { userId: '@old:sky.example', displayName: 'Old friend', membership: 'left' },
          { userId: '@loud:sky.example', membership: 'left', changedBy: IRIS.userId },
        ],
        state: {
          'm.room.power_levels': { '': LEVELS },
          'm.room.join_rules': {
            '': {
              join_rule: 'restricted',
              allow: [
                { type: 'm.room_membership', room_id: SKY },
                { type: 'org.example.ticket', price: 3 },
              ],
            },
          },
          'm.space.parent': { [SKY]: VIA },
          'm.room.canonical_alias': {
            '': {
              alias: '#astrophotography:harbor.example',
              alt_aliases: ['#astro:harbor.example'],
              'org.example.note': 'kept',
            },
          },
          'in.cinny.room.power_level_tags': {
            '': {
              100: { name: 'Admin', color: '#d9605a' },
              75: { name: 'Curator', color: '#7bb274', icon: { key: '🔭' }, since: 'spring' },
              50: { name: 'Moderator', color: '#4d8fdc' },
              20: null,
              word: 'text',
            },
          },
          'im.ponies.room_emotes': {
            sky: pack('Sky watchers', ['moon', 'comet', 'startrail'], {
              attribution: 'Drawn by Finn',
            }),
            odd: {
              pack: { display_name: 7 },
              images: { gone: null, text: 'x', fine: image('star') },
            },
          },
        },
        local: [
          '#astrophotography:harbor.example',
          '#astro:harbor.example',
          '#stars:harbor.example',
        ],
        data: { 'm.fully_read': { event_id: '$seen' } },
      }
    ),
    inventedRoom(
      roomSummary({ roomId: FILM, name: 'Film Club', heroes: [IRIS, RHO], joinedCount: 12 }),
      {
        creator: IRIS.userId,
        members: [IRIS, RHO, ME],
        listed: true,
        state: {
          'm.room.join_rules': { '': { join_rule: 'public' } },
          'm.room.topic': { '': { topic: 'Tuesdays at 8. See https://film.example' } },
          'im.ponies.room_emotes': { old: {} },
          'm.room.canonical_alias': { '': { alias: '#film:harbor.example' } },
        },
        local: ['#film:harbor.example'],
      }
    ),
    inventedRoom(
      roomSummary({
        roomId: '!finn:harbor.example',
        name: 'Finn',
        avatarUrl: finn,
        isDirect: true,
        directTargets: [FINN.userId],
        heroes: [FINN],
        encrypted: true,
      }),
      { members: [FINN, ME] }
    ),
    inventedRoom(
      roomSummary({
        roomId: SKY,
        name: 'Night Sky',
        avatarUrl: nova,
        isSpace: true,
        roomType: 'm.space',
        joinedCount: 61,
      }),
      {
        members: [ME, NOVA],
        state: {
          'm.space.child': { [ASTRO]: VIA, [FILM]: {} },
          'im.ponies.room_emotes': { '': pack('Night Sky', ['scope', 'dew']) },
        },
      }
    ),
    inventedRoom(
      roomSummary({
        roomId: HARBOR,
        name: 'Harbor',
        isSpace: true,
        roomType: 'm.space',
        joinedCount: 9,
      }),
      { state: { 'm.space.child': { [FILM]: VIA } } }
    ),
  ],
  [STUDIO]: [
    inventedRoom(roomSummary({ roomId: BRIEFS, name: 'Briefs', heroes: [ADA], joinedCount: 6 }), {
      creator: STUDIO,
      members: [ADA, { userId: STUDIO, displayName: 'Mika · Lumen Studio' }],
    }),
  ],
  [OWL]: [],
};
