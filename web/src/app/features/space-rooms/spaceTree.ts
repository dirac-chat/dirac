import { BackendError } from '../../../backend/client';
import type { SpaceNode } from '../../../backend/protocol.gen';
import { isServerName } from '../../utils/serverName';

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
  /**
   * The rooms the space lists that the account is not in and that no answer
   * was asked about yet, or is still to come for: such a row is loading, also
   * when `complete` is set, which is about the answer before. None while there
   * is a `problem`: what `rooms` does not name may then be unknown. Absent
   * when empty.
   */
  pending?: ReadonlySet<string>;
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

const isRoomId = (value: unknown): value is string =>
  typeof value === 'string' && /^![^\0]{1,254}$/.test(value);

/** The `order` the spec sorts by; anything else counts as none. */
const validOrder = (order: unknown): string | undefined =>
  typeof order === 'string' && /^[\x20-\x7E]{1,50}$/.test(order) ? order : undefined;

/**
 * Links in the order they show. Valid orders are ASCII, so `<` goes by code
 * points.
 */
const inOrder = (links: SpaceLink[]): SpaceLink[] =>
  links
    .map((link) => ({ link, order: validOrder(link.order) }))
    .sort((a, b) => {
      if (a.order !== b.order) {
        if (a.order === undefined) return 1;
        if (b.order === undefined) return -1;
        return a.order < b.order ? -1 : 1;
      }
      if (a.link.ts !== b.link.ts) return a.link.ts - b.link.ts;
      if (a.link.roomId === b.link.roomId) return 0;
      return a.link.roomId < b.link.roomId ? -1 : 1;
    })
    .map(({ link }) => link);

/** The valid ones of the servers of many links, which name the same few again and again. */
const serverFilter = () => {
  const checked = new Map<unknown, boolean>();
  return (server: unknown): server is string => {
    let valid = checked.get(server);
    if (valid === undefined) {
      valid = isServerName(server);
      checked.set(server, valid);
    }
    return valid;
  };
};

const linksOfNode = new WeakMap<SpaceNode, SpaceLink[]>();

/**
 * What a space lists, rooms and spaces, in the order they show, without what
 * is no valid link. Worked out once for a node, which never changes in place.
 */
export const spaceLinks = (node: SpaceNode, isServer = serverFilter()): SpaceLink[] => {
  const known = linksOfNode.get(node);
  if (known) return known;
  const valid = node.children.flatMap(({ roomId, via, order, suggested, ts }): SpaceLink[] => {
    const servers = Array.isArray(via) ? via.filter(isServer) : [];
    if (!isRoomId(roomId) || servers.length === 0) return [];
    return [
      {
        roomId,
        parentId: node.roomId,
        via: servers,
        ...(typeof order === 'string' ? { order } : {}),
        suggested: suggested === true,
        ts: Number.isFinite(ts) ? ts : 0,
      },
    ];
  });
  const links = inOrder(valid);
  linksOfNode.set(node, links);
  return links;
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
  const isSpace = (id: string) => spaces.has(id) || knownSpaces.has(id);
  const isServer = serverFilter();
  const group = (spaceId: string, link?: SpaceLink): SpaceGroup => {
    const node = spaces.get(spaceId);
    return {
      spaceId,
      ...(link ? { link } : {}),
      rooms: node && spaceLinks(node, isServer).filter(({ roomId }) => !isSpace(roomId)),
    };
  };

  const found = new Map<string, SpaceLink>();
  let level = [rootId];
  while (level.length > 0) {
    const below: string[] = [];
    level.forEach((spaceId) => {
      const node = spaces.get(spaceId);
      if (!node) return;
      spaceLinks(node, isServer).forEach((link) => {
        if (link.roomId === rootId || found.has(link.roomId) || !isSpace(link.roomId)) return;
        found.set(link.roomId, link);
        below.push(link.roomId);
      });
    });
    level = below;
  }
  return [group(rootId), ...inOrder([...found.values()]).map((link) => group(link.roomId, link))];
};

/**
 * One entry of the homeserver's answer. A field of a wrong type is left out;
 * an entry without a valid room ID is none.
 */
export const listedRoom = (entry: unknown): ListedRoom | undefined => {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const raw = entry as Record<string, unknown>;
  if (!isRoomId(raw.room_id)) return undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const type = text(raw.room_type);
  const count = raw.num_joined_members;
  return {
    roomId: raw.room_id,
    isSpace: type === 'm.space',
    roomType: type === 'm.space' ? undefined : type,
    name: text(raw.name),
    topic: text(raw.topic),
    avatarUrl: text(raw.avatar_url),
    alias: text(raw.canonical_alias),
    joinedCount: typeof count === 'number' && Number.isFinite(count) ? count : undefined,
    joinRule: text(raw.join_rule),
  };
};

/** What reading a listing needs of the world around it. */
export type ListingIO = {
  /** `raw.request`. */
  request: (params: { method: 'GET'; path: string; query: [string, string][] }) => Promise<unknown>;
  /** Waits; rejects when `signal` is aborted meanwhile. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
};

const MOST_PAGES = 50;
const FIRST_WAIT_MS = 1000;
const MOST_WAIT_MS = 60_000;

/** The wait before the next try, after `tries` (from 1 on) in a row that brought nothing. */
const growingWait = (tries: number) => Math.min(FIRST_WAIT_MS * 2 ** (tries - 1), MOST_WAIT_MS);

/** Whether the homeserver only asked to be asked later. */
export const isRateLimit = (error: unknown): error is BackendError =>
  error instanceof BackendError &&
  (error.errcode === 'M_LIMIT_EXCEEDED' || error.matrix?.status === 429);

const isUnrecognized = (error: unknown): boolean =>
  error instanceof BackendError && error.errcode === 'M_UNRECOGNIZED';

const isRefusal = (error: unknown): boolean =>
  error instanceof BackendError && (error.matrix?.status === 403 || error.matrix?.status === 404);

/** A page of the answer, or an error when it has another shape. */
const readPage = (answer: unknown): { rooms: unknown[]; next?: string } => {
  const { rooms, next_batch: next } = (answer ?? {}) as Record<string, unknown>;
  if (!Array.isArray(rooms)) throw new Error('The homeserver sent an answer that is no list.');
  return { rooms, next: typeof next === 'string' && next !== '' ? next : undefined };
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
 * - A homeserver forgets where a listing went on (`from`) after some minutes
 *   and answers 400: that failure starts it again at the first page, once.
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
  const paths = [
    `/_matrix/client/v1/rooms/${encodeURIComponent(spaceId)}/hierarchy`,
    `/_matrix/client/unstable/org.matrix.msc2946/rooms/${encodeURIComponent(spaceId)}/hierarchy`,
  ];
  let path = paths[0];
  let rooms: ReadonlyMap<string, ListedRoom> = new Map();
  let from: string | undefined;
  let tokens = new Set<string>();
  let pages = 0;
  let failures = 0;
  let limits = 0;
  let startedAgain = false;

  // One page after the other: each names the next.
  /* eslint-disable no-await-in-loop */
  while (pages < MOST_PAGES) {
    signal.throwIfAborted();
    let page: ReturnType<typeof readPage> | undefined;
    let wait = 0;
    try {
      page = readPage(
        await io.request({
          method: 'GET',
          path,
          query: [
            ['limit', '100'],
            ['max_depth', '1'],
            ['suggested_only', 'false'],
            ...(from === undefined ? [] : [['from', from] as [string, string]]),
          ],
        })
      );
    } catch (error) {
      signal.throwIfAborted();
      if (isRateLimit(error)) {
        limits += 1;
        wait = error.matrix?.retryAfterMs || growingWait(limits);
      } else if (isUnrecognized(error)) {
        if (path === paths[1]) throw error;
        [, path] = paths;
      } else if (isRefusal(error)) {
        throw error;
      } else {
        failures += 1;
        wait = growingWait(failures);
        if (failures > 1) on.problem(error);
        const forgotten = error instanceof BackendError && error.matrix?.status === 400;
        if (from !== undefined && forgotten && !startedAgain) {
          startedAgain = true;
          from = undefined;
          tokens = new Set();
          pages = 0;
        }
      }
    }
    if (page) {
      signal.throwIfAborted();
      const next = new Map(rooms);
      page.rooms.forEach((entry) => {
        const room = listedRoom(entry);
        if (room && room.roomId !== spaceId) next.set(room.roomId, room);
      });
      rooms = next;
      pages += 1;
      failures = 0;
      limits = 0;
      on.page(rooms);
      // A page named twice would go round.
      if (page.next === undefined || tokens.has(page.next)) return rooms;
      from = page.next;
      tokens.add(from);
    } else if (wait > 0) {
      await io.wait(wait, signal);
    }
  }
  /* eslint-enable no-await-in-loop */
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
  if (!kept) return true;
  if (opened && now - kept.at > LISTING_FRESH_MS) return true;
  return [...notJoined].some((roomId) => !kept.asked.has(roomId) && !kept.rooms.has(roomId));
};
