import type { RoomSummary } from '../../../backend/protocol.gen';
import type { RoomToUnread } from '../../../types/matrix/room';
import type { ListedRoom, SpaceGroup, SpaceLink, SpaceTree } from './spaceTree';

/*
 * What the page of a space shows, worked out from the account's rooms and
 * from what the homeserver said of the others.
 */

/** How the account stands to a room or space that is listed. */
export type Standing =
  /** In it. */
  | 'joined'
  /** Not in it, and free to go in: invited, or it is open to them. */
  | 'open'
  /** Only for those who are invited, and the account is not. */
  | 'closed'
  /** The homeserver does not say what it is. */
  | 'unseen'
  /** Not known yet: the answer is not here. */
  | 'waiting';

/** A room or a space as the page shows it. Everything in it is a plain value. */
export type Entry = {
  roomId: string;
  /** The space that lists it; for the page's own space itself, that one. */
  parentId: string;
  standing: Standing;
  name: string;
  topic?: string;
  picture?: string;
  members?: number;
  joinRule?: string;
  roomType?: string;
  suggested: boolean;
  /** The count its row shows, as in the room list; 0 for a dot alone. */
  unread?: number;
  /** Whether that count is of mentions. */
  mentioned: boolean;
  /** People in its call. */
  talking: number;
};

/** One group of the page. */
export type GroupView = {
  spaceId: string;
  /** The page's own space, whose group is called "Rooms". */
  top: boolean;
  space: Entry;
  /** Whether what it lists is known: the account is in it. */
  known: boolean;
  /** The rooms to show, in order. */
  rooms: Entry[];
  /** Whether some of its rooms are still asked for, for the first time. */
  loading: boolean;
  /** Why the rooms the account is not in could not be asked for. */
  problem?: unknown;
};

export const NAMELESS = 'A room without a name';
export const UNSEEN_ROOM = 'A room you cannot see';
export const UNSEEN_SPACE = 'A space you cannot see';

const CLOSED = ['invite', 'private', 'knock'];

const standingOf = (
  room: RoomSummary | undefined,
  listed: ListedRoom | undefined,
  complete: boolean
): Standing => {
  if (room?.membership === 'joined') return 'joined';
  if (room?.membership === 'invited') return 'open';
  if (!listed) return complete ? 'unseen' : 'waiting';
  return listed.joinRule && CLOSED.includes(listed.joinRule) ? 'closed' : 'open';
};

type World = {
  room: (roomId: string) => RoomSummary | undefined;
  unread: Pick<RoomToUnread, 'get'>;
  listings: SpaceTree['listings'];
};

const entryOf = (
  { room: roomOf, unread, listings }: World,
  link: Pick<SpaceLink, 'roomId' | 'parentId' | 'suggested'>,
  unseenName: string
): Entry => {
  const { roomId, parentId, suggested } = link;
  const listing = listings.get(parentId);
  const listed = listing?.rooms.get(roomId);
  const room = roomOf(roomId);
  const standing = standingOf(room, listed, listing?.complete ?? false);
  // What was last known of a room the account has left can be old: the
  // homeserver's word goes first. In it, the account's own rooms are newer.
  const own =
    room && (standing === 'joined' || !listed) && standing !== 'unseen' ? room : undefined;
  const known = own
    ? {
        name: own.name,
        topic: own.topic,
        picture: own.avatarUrl,
        members: own.joinedCount,
        joinRule: own.joinRule,
        roomType: own.roomType,
      }
    : {
        name: listed?.name || listed?.alias,
        topic: listed?.topic,
        picture: listed?.avatarUrl,
        members: listed?.joinedCount,
        joinRule: listed?.joinRule,
        roomType: listed?.roomType,
      };
  const count = standing === 'joined' ? unread.get(roomId) : undefined;
  return {
    ...known,
    roomId,
    parentId,
    standing,
    suggested,
    name: known.name || (standing === 'unseen' ? unseenName : NAMELESS),
    unread: count?.total,
    mentioned: (count?.highlight ?? 0) > 0,
    talking: standing === 'joined' ? room?.call?.participants.length ?? 0 : 0,
  };
};

/**
 * The groups with everything they can show. A room the homeserver does not
 * tell of shows only where `may` lets the account take it out of the list.
 */
export const groupViews = (
  groups: readonly SpaceGroup[],
  world: World,
  may: (spaceId: string) => boolean
): GroupView[] =>
  groups
    .map(({ spaceId, link, rooms }, index) => {
      const listing = world.listings.get(spaceId);
      const entries = (rooms ?? []).map((room) => entryOf(world, room, UNSEEN_ROOM));
      return {
        spaceId,
        top: index === 0,
        space: entryOf(
          world,
          link ?? { roomId: spaceId, parentId: spaceId, suggested: false },
          UNSEEN_SPACE
        ),
        known: rooms !== undefined,
        rooms: entries.filter(
          ({ standing }) => standing !== 'waiting' && (standing !== 'unseen' || may(spaceId))
        ),
        loading:
          !!listing?.loading &&
          listing.problem === undefined &&
          entries.some(({ standing }) => standing === 'waiting'),
        problem: listing?.problem,
      };
    })
    .filter(
      ({ top, space }) =>
        top ||
        (space.standing !== 'waiting' && (space.standing !== 'unseen' || may(space.parentId)))
    );

/** How many rooms and spaces the account could still go into, or be asked into. */
export const notJoinedCount = (groups: readonly GroupView[]): number => {
  const ids = new Set<string>();
  groups.forEach(({ top, space, rooms }) => {
    (top ? rooms : [space, ...rooms]).forEach(({ roomId, standing }) => {
      if (standing === 'open' || standing === 'closed') ids.add(roomId);
    });
  });
  return ids.size;
};

export const roomCount = (groups: readonly GroupView[]): number =>
  groups.reduce((count, { rooms }) => count + rooms.length, 0);

/** Lower case and without accents, so that "cafe" finds "Café". */
const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const isNotJoined = ({ standing }: Entry) => standing === 'open' || standing === 'closed';

/** The groups that show, and whether the rooms of one are only part of it. */
export type Shown = { group: GroupView; rooms: Entry[] };

/**
 * What of the page is asked for: every word of `query` stands in the name or
 * the topic, and with `notJoined` the account is not in it. A group without
 * anything asked for is left out; one that is asked for by its name shows
 * all its rooms.
 */
export const search = (
  groups: readonly GroupView[],
  { query, notJoined }: { query: string; notJoined: boolean }
): Shown[] => {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0 && !notJoined)
    return groups.map((group) => ({ group, rooms: group.rooms }));
  const has = (text: string) => {
    const searched = plain(text);
    return words.every((word) => searched.includes(word));
  };
  const asked = (entry: Entry) => !notJoined || isNotJoined(entry);
  return groups.flatMap((group) => {
    const { space, top } = group;
    const byName = !top && words.length > 0 && has(space.name);
    const rooms = group.rooms.filter(
      (room) => asked(room) && (byName || has(`${room.name}\n${room.topic ?? ''}`))
    );
    const itself =
      !top &&
      asked(space) &&
      (byName || (!group.known && has(`${space.name}\n${space.topic ?? ''}`)));
    return rooms.length > 0 || itself ? [{ group, rooms }] : [];
  });
};

/** Who can join, in words; nothing for a rule this app does not know. */
export const accessWords = (joinRule: string | undefined): string | undefined => {
  switch (joinRule) {
    case 'public':
      return 'Anyone can join';
    case 'invite':
    case 'private':
      return 'By invitation only';
    case 'knock':
      return 'Anyone can ask to join';
    case 'restricted':
    case 'knock_restricted':
      return 'Open to members of its spaces';
    default:
      return undefined;
  }
};

/** A space or room changed nothing the page shows of it. */
export const sameEntry = (a: Entry, b: Entry): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Entry>;
  return [...keys].every((key) => a[key] === b[key]);
};
