import type { SpaceNode } from '../../../backend/protocol.gen';

/*
 * What the page of a space lists: its groups with their rooms, in order, and
 * what the homeserver says of the rooms the account is not in.
 *
 * The groups come from the backend's `spaces` stream, which has the joined
 * spaces only. The rest is asked of the homeserver, one space at a time:
 * `GET /_matrix/client/v1/rooms/{space}/hierarchy`.
 */

/** A link a space gives to a room or a space, from its `m.space.child` event. */
export type SpaceLink = {
  roomId: string;
  /** The space that lists it. */
  parentId: string;
  /** The servers it is reached through; never empty. */
  via: string[];
  order?: string;
  suggested: boolean;
  /** When it was listed. */
  ts: number;
};

/** One heading of the page and what stands under it. */
export type SpaceGroup = {
  spaceId: string;
  /** The link that brought the space here; none for the page's own space. */
  link?: SpaceLink;
  /**
   * Its rooms, in the order they show, without the spaces among them.
   * `undefined` for a space the account is not in: what it lists is not known.
   */
  rooms?: SpaceLink[];
};

/** A room or a space as the homeserver describes it to someone who may see it. */
export type ListedRoom = {
  roomId: string;
  isSpace: boolean;
  /** The `type` of its create event, for other kinds than spaces. */
  roomType?: string;
  name?: string;
  topic?: string;
  avatarUrl?: string;
  alias?: string;
  joinedCount?: number;
  joinRule?: string;
};

/** What the homeserver said of the rooms one joined space lists. */
export type SpaceListing = {
  /**
   * By room ID. The last answer, whole, while it is asked for again; while the
   * very first one is on its way, the pages of it that are here.
   */
  rooms: ReadonlyMap<string, ListedRoom>;
  /**
   * Whether an answer was read to its end: only then is a room that it does
   * not name one that the account cannot see.
   */
  complete: boolean;
  /** Whether nothing is known yet and the first answer is on its way. */
  loading: boolean;
  /**
   * Why it cannot be read now. Beside `rooms`, never instead of them; gone
   * with the next answer, not when the next try starts.
   */
  problem?: unknown;
};

export type SpaceTree = {
  /** The page's own space first, then every space below it, all on one level. */
  groups: SpaceGroup[];
  /** By space ID, one for each group whose space the account is in. */
  listings: ReadonlyMap<string, SpaceListing>;
  /** Asks again at once for what could not be read. */
  retry: () => void;
};

/**
 * The groups of the page of `rootId`. `spaces` has the joined spaces;
 * `knownSpaces` the rooms the homeserver called spaces, joined or not.
 *
 * - A child is a space if `spaces` has it or `knownSpaces` names it.
 * - Order, of the rooms in a group and of all groups below the first: by
 *   `order`, compared by code points, those without one (or with one that is
 *   not a valid order) last; then by `ts`; then by room ID.
 * - A space stands once, with the link by which it is found first (level by
 *   level from the top, in the order of the children), also when several
 *   spaces list it, when spaces list each other, or when one lists itself.
 * - A room listed by several spaces stands in each of their groups.
 * - A child whose ID is no room ID, or without a valid server in `via`, is
 *   left out; so are the invalid servers of a `via` that has a valid one.
 */
export const spaceGroups = (
  rootId: string,
  spaces: ReadonlyMap<string, SpaceNode>,
  knownSpaces: ReadonlySet<string>
): SpaceGroup[] => {
  // Stand-in: one level, in the order the backend has.
  const node = spaces.get(rootId);
  const links = (node?.children ?? []).map((child): SpaceLink => ({ ...child, parentId: rootId }));
  const isSpace = (id: string) => spaces.has(id) || knownSpaces.has(id);
  return [
    { spaceId: rootId, rooms: node && links.filter((link) => !isSpace(link.roomId)) },
    ...links
      .filter((link) => isSpace(link.roomId) && link.roomId !== rootId)
      .map((link): SpaceGroup => {
        const own = spaces.get(link.roomId);
        const rooms = own?.children.map(
          (child): SpaceLink => ({ ...child, parentId: link.roomId })
        );
        return { spaceId: link.roomId, link, rooms };
      }),
  ];
};

/**
 * One entry of the homeserver's answer. A field of a wrong type is left out;
 * an entry without a valid room ID is none.
 */
export const listedRoom = (entry: unknown): ListedRoom | undefined => {
  // Stand-in: takes every field as it is.
  const raw = entry as Record<string, never> | null;
  if (!raw?.room_id) return undefined;
  return {
    roomId: raw.room_id,
    isSpace: raw.room_type === 'm.space',
    roomType: raw.room_type === 'm.space' ? undefined : raw.room_type,
    name: raw.name,
    topic: raw.topic,
    avatarUrl: raw.avatar_url,
    alias: raw.canonical_alias,
    joinedCount: raw.num_joined_members,
    joinRule: raw.join_rule,
  };
};

/** What reading a listing needs of the world around it. */
export type ListingIO = {
  /** `raw.request`. */
  request: (params: { method: 'GET'; path: string; query: [string, string][] }) => Promise<unknown>;
  /** Waits; rejects when `signal` is aborted meanwhile. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
};

/**
 * Reads what one space lists, page after page, until the homeserver names no
 * further page or 50 are read.
 *
 * - Each page: `/_matrix/client/v1/rooms/{space}/hierarchy` with `limit=100`,
 *   `max_depth=1`, `suggested_only=false`, and `from` from the second page on.
 *   A homeserver that answers `M_UNRECOGNIZED` is asked for this and all
 *   further pages at `/_matrix/client/unstable/org.matrix.msc2946/rooms/{space}/hierarchy`.
 * - `onPage` hears after each page of all rooms read so far, each once,
 *   without the space itself.
 * - A failed page is asked for again, with growing waits (1 s first, doubled,
 *   at most 60 s), never one that was read already. From the second failure in a row on, `onProblem` hears of each.
 *   After `M_LIMIT_EXCEEDED` it waits as long as the homeserver asks; that is no failure.
 * - A refusal (403 or 404, except `M_UNRECOGNIZED`) is final: it rejects at once.
 * - Aborted, it asks for nothing more, calls nothing and rejects.
 */
export const readSpaceListing = async (
  io: ListingIO,
  spaceId: string,
  on: {
    page: (rooms: ReadonlyMap<string, ListedRoom>) => void;
    problem: (error: unknown) => void;
  },
  signal: AbortSignal
): Promise<ReadonlyMap<string, ListedRoom>> => {
  // Stand-in: the first page only, asked once.
  const answer = (await io.request({
    method: 'GET',
    path: `/_matrix/client/v1/rooms/${encodeURIComponent(spaceId)}/hierarchy`,
    query: [
      ['limit', '100'],
      ['max_depth', '1'],
      ['suggested_only', 'false'],
    ],
  })) as { rooms?: unknown[] };
  signal.throwIfAborted();
  const rooms = new Map<string, ListedRoom>();
  (answer?.rooms ?? []).forEach((entry) => {
    const room = listedRoom(entry);
    if (room && room.roomId !== spaceId) rooms.set(room.roomId, room);
  });
  on.page(rooms);
  return rooms;
};

/** How long an answer is good enough for a page opened again. */
export const LISTING_FRESH_MS = 5 * 60_000;

/** An answer that was read to its end. */
export type KeptListing = {
  rooms: ReadonlyMap<string, ListedRoom>;
  /** When it was read. */
  at: number;
  /** What the space listed then: a room named here and not in `rooms` cannot be seen. */
  asked: ReadonlySet<string>;
};

/**
 * Whether the homeserver is to be asked (again): there is no answer, the
 * answer is older than `LISTING_FRESH_MS` and the page is being `opened`, or
 * the space now lists a room the account is not in (`notJoined`) that it did
 * not list when it was asked. That covers what is added, moved here or created,
 * by this page or by anyone, and a room that was listed while joined and then
 * left: only the space concerned is asked. A room taken out, a new order, a
 * suggestion and a join say all that shows by themselves. An answer does not
 * grow old under an open page, and a room the account cannot see is not asked
 * for again and again.
 */
export const listingIsDue = (
  kept: KeptListing | undefined,
  { now, opened, notJoined }: { now: number; opened: boolean; notJoined: Iterable<string> }
): boolean => {
  // Stand-in: asked once.
  if (!kept) return true;
  return opened && now - kept.at > LISTING_FRESH_MS && [...notJoined].length >= 0;
};
