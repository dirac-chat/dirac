import type { RoomSummary, SpaceNode } from '../../../../backend/protocol.gen';
import type { RoomToUnread, Unread } from '../../../../types/matrix/room';
import {
  InCinnySpacesContent,
  SidebarItems,
  parseSidebarItems,
} from '../../../hooks/useSidebarItems';
import {
  Rooms,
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
};

const joined = (room: RoomSummary | undefined): boolean => room?.membership === 'joined';

/** Adds the invites to an unread: each counts, and as a mention. */
const withInvites = (unread: Unread | undefined, invites: number): Unread | undefined => {
  if (invites === 0) return unread;
  return {
    total: (unread?.total ?? 0) + invites,
    highlight: (unread?.highlight ?? 0) + invites,
    from: unread?.from ?? null,
  };
};

export const accountOverview = (
  rooms: readonly RoomSummary[],
  spaces: readonly SpaceNode[],
  content: InCinnySpacesContent | undefined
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

  return {
    items: parseSidebarItems(lookup, orphanSpaces, content),
    unreadOf: (roomId) => roomToUnread.get(roomId),
    home: withInvites(aggregateNotificationUnread(homeRooms, roomToUnread), invites),
    all: withInvites(aggregateNotificationUnread(chatRooms, roomToUnread), invites),
  };
};

/** The spaces of the items, folders opened in place, in order. */
export const spacesOf = (items: SidebarItems): string[] =>
  items.flatMap((item) => (typeof item === 'string' ? [item] : item.content));
