import type { RoomSummary, SpaceNode } from '../../../../backend/protocol.gen';
import type { RoomToUnread, Unread } from '../../../../types/matrix/room';
import {
  InCinnySpacesContent,
  SidebarItems,
  parseSidebarItems,
} from '../../../hooks/useSidebarItems';
import {
  Rooms,
  allParents,
  isChatRoom,
  isSpaceRoom,
  roomToParentsOf,
  roomToUnreadOf,
} from '../../../state/rooms';
import { aggregateNotificationUnread } from '../../../hooks/useRoomsNotificationPreferences';

/**
 * What the rail shows of an account that is not the open one, worked out
 * from that account's own streams with the rules the open account's rail
 * uses: its spaces in its saved order and folders, the unread of each space
 * (its subspaces and their rooms included, counted once), and of its Home.
 */
export type AccountOverview = {
  /** The spaces and folders of the account, in its saved order. */
  items: SidebarItems;
  /** The unread of a space or room, as the open account's rail counts it. */
  unreadOf: (roomId: string) => Unread | undefined;
  /** Direct chats, rooms in no space and invites: what Home holds. */
  home: Unread | undefined;
  /** Everything of the account: what a collapsed group shows. */
  all: Unread | undefined;
  /**
   * Everything of the account but what is in the spaces `shown` (and their
   * subspaces), each room once: what the picture of a collapsed group shows
   * beside its pinned spaces, which show their own.
   */
  allBut: (shown: readonly string[]) => Unread | undefined;
  /** The rooms Home holds, for marking them read. */
  homeRooms: string[];
  /** Every room of the account, those in spaces too, for marking them read. */
  allRooms: string[];
  /** Whether any of `allRooms` is unread (invites aside). */
  anyRoomUnread: boolean;
  /** The rooms in a space and its subspaces, for marking them read. */
  roomsIn: (spaceId: string) => string[];
  /** The unread of several spaces together (a closed folder). */
  unreadOfAll: (spaceIds: string[]) => Unread | undefined;
  /** Whether a space is in no other space: one that cannot be unpinned. */
  isOrphan: (spaceId: string) => boolean;
};

const joined = (room: RoomSummary | undefined): boolean => room?.membership === 'joined';

/** Adds the invites to an unread: each counts, and as a mention. */
const withInvites = (unread: Unread | undefined, invites: number): Unread | undefined => {
  if (invites === 0) return unread;
  return {
    total: (unread?.total ?? 0) + invites,
    highlight: (unread?.highlight ?? 0) + invites,
    invites,
    from: unread?.from ?? null,
  };
};

/** The rooms among `roomIds` that are below `spaceId` in the space graph. */
const allParentsOfEach = (
  roomToParents: ReturnType<typeof roomToParentsOf>,
  roomIds: string[],
  spaceId: string
): Set<string> => new Set(roomIds.filter((id) => allParents(roomToParents, id).has(spaceId)));

export const accountOverview = (
  rooms: readonly RoomSummary[],
  spaces: readonly SpaceNode[],
  content: InCinnySpacesContent | undefined,
  /** Whether that is the arrangement: no space is listed before. */
  known = true
): AccountOverview => {
  const byId = new Map(rooms.map((room) => [room.roomId, room]));
  const lookup: Rooms = { get: (roomId) => byId.get(roomId), all: () => rooms };
  const roomToParents = roomToParentsOf(spaces);
  const roomToUnread: RoomToUnread = roomToUnreadOf(rooms, roomToParents);

  const joinedRooms = rooms.filter(joined);
  const orphanSpaces = joinedRooms
    .filter((room) => isSpaceRoom(room) && !roomToParents.has(room.roomId))
    .map((room) => room.roomId);
  const homeRooms = joinedRooms
    .filter((room) => isChatRoom(room) && (room.isDirect || !roomToParents.has(room.roomId)))
    .map((room) => room.roomId);
  const chatRooms = joinedRooms.filter(isChatRoom).map((room) => room.roomId);
  const invites = rooms.filter((room) => room.membership === 'invited').length;

  const chatIds = new Set(chatRooms);
  const orphans = new Set(orphanSpaces);
  const roomsUnread = aggregateNotificationUnread(chatRooms, roomToUnread);
  const all = withInvites(roomsUnread, invites);
  return {
    homeRooms,
    allRooms: chatRooms,
    anyRoomUnread: !!roomsUnread,
    roomsIn: (spaceId) =>
      [...allParentsOfEach(roomToParents, chatRooms, spaceId)].filter((id) => chatIds.has(id)),
    unreadOfAll: (spaceIds) => {
      const parts = spaceIds
        .map((id) => roomToUnread.get(id))
        .filter((unread): unread is Unread => !!unread);
      if (parts.length === 0) return undefined;
      return {
        total: parts.reduce((sum, unread) => sum + unread.total, 0),
        highlight: parts.reduce((sum, unread) => sum + unread.highlight, 0),
        from: null,
      };
    },
    items: known ? parseSidebarItems(lookup, orphanSpaces, content) : [],
    unreadOf: (roomId) => roomToUnread.get(roomId),
    isOrphan: (spaceId) => orphans.has(spaceId),
    home: withInvites(aggregateNotificationUnread(homeRooms, roomToUnread), invites),
    all,
    allBut: (shown) => {
      if (shown.length === 0) return all;
      const hidden = new Set(shown);
      const rest = chatRooms.filter(
        (id) => ![...allParents(roomToParents, id)].some((parent) => hidden.has(parent))
      );
      return withInvites(aggregateNotificationUnread(rest, roomToUnread), invites);
    },
  };
};

/** The spaces of the items, folders opened in place, in order. */
export const spacesOf = (items: SidebarItems): string[] =>
  items.flatMap((item) => (typeof item === 'string' ? [item] : item.content));

/**
 * The spaces on the rail that stay while their account is collapsed, in its
 * order: those pinned, those with a mention (a red badge), and the one open.
 */
export const keptSpacesOf = (
  items: SidebarItems,
  pins: ReadonlySet<string>,
  unreadOf: (roomId: string) => Unread | undefined,
  open?: string
): string[] =>
  spacesOf(items).filter(
    (spaceId) => pins.has(spaceId) || spaceId === open || (unreadOf(spaceId)?.highlight ?? 0) > 0
  );
