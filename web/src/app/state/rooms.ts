import { RoomSummary, SpaceNode, ThreadUnread } from '../../backend/protocol.gen';
import { RoomToParents, RoomToUnread, Unread } from '../../types/matrix/room';

/**
 * The rooms of the account, as the replica has them. Everything in this file
 * is a pure function over that data.
 */
export type Rooms = {
  get(roomId: string): RoomSummary | undefined;
  all(): readonly RoomSummary[];
};

/** A joined or invited space. */
export const isSpaceRoom = (room: RoomSummary | undefined): boolean => !!room && room.isSpace;

/** Anything that is not a space: a room people talk in. */
export const isChatRoom = (room: RoomSummary | undefined): boolean => !!room && !room.isSpace;

export const CALL_ROOM_TYPE = 'org.matrix.msc3417.call';

export const isCallRoom = (room: RoomSummary | undefined): boolean =>
  room?.roomType === CALL_ROOM_TYPE;

/**
 * The rooms that `are` something. The set keeps its identity until others
 * are, so it can key a memo; it is worked out once per version of the room
 * list.
 */
const roomIdsThat = (are: (room: RoomSummary) => boolean) => {
  const setOf = new WeakMap<readonly RoomSummary[], ReadonlySet<string>>();
  let last: ReadonlySet<string> = new Set();
  return (rooms: Pick<Rooms, 'all'>): ReadonlySet<string> => {
    const all = rooms.all();
    const known = setOf.get(all);
    if (known) return known;
    const ids = new Set(all.filter(are).map((room) => room.roomId));
    const same = ids.size === last.size && [...ids].every((roomId) => last.has(roomId));
    if (!same) last = ids;
    setOf.set(all, last);
    return last;
  };
};

/** The rooms that are encrypted. */
export const encryptedRoomIds = roomIdsThat((room) => room.encrypted);

/** The rooms the backend holds muted: by this device's rules, or by the account's mute. */
export const mutedRoomIds = roomIdsThat((room) => room.unread.muted);

/** The room a canonical alias belongs to, among the rooms the account is in. */
export const roomIdForAlias = (rooms: Rooms, alias: string): string | undefined =>
  rooms.all().find((room) => room.canonicalAlias === alias && !room.tombstoned)?.roomId;

/** The room's canonical alias when it leads back to the room, its ID otherwise. */
export const aliasOrRoomId = (rooms: Rooms, roomId: string): string => {
  const room = rooms.get(roomId);
  if (!room || room.tombstoned || !room.canonicalAlias) return roomId;
  return roomIdForAlias(rooms, room.canonicalAlias) === roomId ? room.canonicalAlias : roomId;
};

/** Every ancestor of a room in the space graph. */
export const allParents = (roomToParents: RoomToParents, roomId: string): Set<string> => {
  const parents = new Set<string>();
  const add = (id: string) => {
    if (parents.has(id)) return;
    parents.add(id);
    roomToParents.get(id)?.forEach(add);
  };
  add(roomId);
  parents.delete(roomId);
  return parents;
};

/**
 * Maps every room to the spaces that list it. A child that is already an
 * ancestor of the space is skipped, so a cycle of spaces cannot form.
 */
export const roomToParentsOf = (spaces: readonly SpaceNode[]): RoomToParents => {
  const roomToParents: RoomToParents = new Map();
  spaces.forEach((space) => {
    const ancestors = allParents(roomToParents, space.roomId);
    space.children.forEach((child) => {
      if (ancestors.has(child.roomId) || child.roomId === space.roomId) return;
      const parents = roomToParents.get(child.roomId) ?? new Set<string>();
      parents.add(space.roomId);
      roomToParents.set(child.roomId, parents);
    });
  });
  return roomToParents;
};

export const sameRoomToParents = (a: RoomToParents, b: RoomToParents): boolean => {
  if (a.size !== b.size) return false;
  return Array.from(a).every(([roomId, parents]) => {
    const other = b.get(roomId);
    return (
      other !== undefined &&
      other.size === parents.size &&
      Array.from(parents).every((parent) => other.has(parent))
    );
  });
};

/**
 * What a room contributes to badges: nothing when it does not show as unread
 * (the backend's `dot`), or when the room is muted. The counts come with this
 * device's rules already applied by the backend, a room marked as unread
 * included.
 */
export const roomUnread = (
  room: RoomSummary
): { total: number; highlight: number; local: boolean } | undefined => {
  if (room.membership !== 'joined' || room.unread.muted) return undefined;
  const { notifications, mentions, dot, local } = room.unread;
  if (!dot) return undefined;
  return { total: notifications, highlight: mentions, local };
};

/**
 * What a thread's row shows, read as its room's row reads the room's counts
 * (the backend applies the room's rules to both): a number for the replies
 * that notify, a dot for replies that are only unread, highlighted for a
 * mention.
 */
export const threadUnread = (
  unread: ThreadUnread
): { total: number; highlight: number } | undefined => {
  const { notifications, mentions, messages } = unread;
  if (notifications === 0 && mentions === 0 && messages === 0) return undefined;
  return { total: notifications, highlight: mentions };
};

/**
 * The unread state of every room, and of every space as the sum of the
 * rooms below it.
 */
export const roomToUnreadOf = (
  rooms: readonly RoomSummary[],
  roomToParents: RoomToParents
): RoomToUnread => {
  const roomToUnread: RoomToUnread = new Map();
  rooms.forEach((room) => {
    const unread = roomUnread(room);
    if (!unread) return;
    const { local, ...counts } = unread;
    roomToUnread.set(
      room.roomId,
      local ? { ...counts, from: null, local } : { ...counts, from: null }
    );
    // What shows in the room's own row only does not reach its spaces.
    if (local) return;
    allParents(roomToParents, room.roomId).forEach((parentId) => {
      const parent: Unread = roomToUnread.get(parentId) ?? { total: 0, highlight: 0, from: null };
      roomToUnread.set(parentId, {
        total: parent.total + unread.total,
        highlight: parent.highlight + unread.highlight,
        from: new Set([...(parent.from ?? []), room.roomId]),
      });
    });
  });
  return roomToUnread;
};

export const sameRoomToUnread = (a: RoomToUnread, b: RoomToUnread): boolean => {
  if (a.size !== b.size) return false;
  return Array.from(a).every(([roomId, unread]) => {
    const other = b.get(roomId);
    if (
      !other ||
      other.total !== unread.total ||
      other.highlight !== unread.highlight ||
      !other.local !== !unread.local
    ) {
      return false;
    }
    if (unread.from === null || other.from === null) return unread.from === other.from;
    const { from } = other;
    return from.size === unread.from.size && Array.from(unread.from).every((id) => from.has(id));
  });
};

export type RoomSort = (a: string, b: string) => number;

/**
 * Between rooms that are otherwise alike: the backend sends its lists in no
 * order, so rooms left in the one they came in would change places each time.
 */
const byId: RoomSort = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

/** Most recently active first. */
export const byActivity =
  (rooms: Rooms): RoomSort =>
  (a, b) =>
    (rooms.get(b)?.recencyTs ?? Number.MIN_SAFE_INTEGER) -
      (rooms.get(a)?.recencyTs ?? Number.MIN_SAFE_INTEGER) || byId(a, b);

/** By name, ignoring case and the `#` some room names start with. */
export const byName =
  (rooms: Rooms): RoomSort =>
  (a, b) => {
    const nameOf = (roomId: string) =>
      (rooms.get(roomId)?.name ?? '').replace(/#/g, '').toLowerCase();
    const aName = nameOf(a);
    const bName = nameOf(b);
    if (aName < bName) return -1;
    if (aName > bName) return 1;
    return byId(a, b);
  };

/** The address the avatar of a room row loads from, as an `mxc://` URI. */
export const roomAvatarMxc = (room: RoomSummary, direct?: boolean): string | undefined => {
  if (direct) {
    // A direct chat shows the other person, unless the room has its own picture.
    const partner = room.heroes.find((hero) => hero.avatarUrl);
    return partner?.avatarUrl ?? room.avatarUrl;
  }
  return room.avatarUrl;
};

/** Who a direct chat is with, for the initial in place of a picture (`RoomAvatar`). */
export const chatPerson = (
  room: Pick<RoomSummary, 'isDirect' | 'dmPartner' | 'name'> | undefined,
  direct = room?.isDirect
): { userId?: string; name: string } | undefined =>
  room && direct ? { userId: room.dmPartner, name: room.name } : undefined;

/** One line of a space's room list: a heading for a space, or a room in it. */
export type SpaceListItem = {
  roomId: string;
  /** The space the item sits in; absent for the space the list is of. */
  parentId?: string;
  /** Set on headings. */
  space?: true;
};

type ChildOrder = { order?: string; ts: number };

// A child with an `order` comes before one without; ties go to the older child.
const byChildOrder = (a: ChildOrder, b: ChildOrder): number => {
  if (a.order !== b.order) {
    if (a.order === undefined) return 1;
    if (b.order === undefined) return -1;
    return a.order < b.order ? -1 : 1;
  }
  return a.ts - b.ts;
};

/**
 * The joined rooms of a space and of the joined spaces below it, as one flat
 * list: each space as a heading followed by its rooms. A space without joined
 * rooms to show is left out.
 */
export const joinedSpaceHierarchy = (
  rootSpaceId: string,
  spaces: ReadonlyMap<string, SpaceNode>,
  rooms: Rooms,
  joined: ReadonlySet<string>,
  excludeRoom: (parentId: string, roomId: string) => boolean,
  sortByActivity: (spaceId: string) => boolean
): SpaceListItem[] => {
  const joinedRoom = (roomId: string) => (joined.has(roomId) ? rooms.get(roomId) : undefined);

  // The space itself first, then every joined space below it.
  const below: Array<SpaceListItem & ChildOrder> = [];
  const seen = new Set<string>([rootSpaceId]);
  const collect = (spaceId: string) => {
    spaces.get(spaceId)?.children.forEach((child) => {
      if (seen.has(child.roomId) || !isSpaceRoom(joinedRoom(child.roomId))) return;
      seen.add(child.roomId);
      below.push({
        roomId: child.roomId,
        parentId: spaceId,
        space: true,
        order: child.order,
        ts: child.ts,
      });
      collect(child.roomId);
    });
  };
  collect(rootSpaceId);
  below.sort(byChildOrder);
  const headings: SpaceListItem[] = [
    { roomId: rootSpaceId, space: true },
    ...below.map(({ roomId, parentId }): SpaceListItem => ({ roomId, parentId, space: true })),
  ];

  return headings.flatMap((heading) => {
    const children = (spaces.get(heading.roomId)?.children ?? []).filter((child) =>
      isChatRoom(joinedRoom(child.roomId))
    );
    if (children.length === 0) return [];

    const shown = children.filter((child) => !excludeRoom(heading.roomId, child.roomId));
    if (sortByActivity(heading.roomId)) {
      const sort = byActivity(rooms);
      shown.sort((a, b) => sort(a.roomId, b.roomId));
    } else {
      shown.sort(byChildOrder);
    }
    return [
      heading,
      ...shown.map((child): SpaceListItem => ({ roomId: child.roomId, parentId: heading.roomId })),
    ];
  });
};
