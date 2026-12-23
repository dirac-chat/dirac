import type { RawRequestParams } from '../../../backend/protocol.gen';
import { RoomType } from '../../../types/matrix/room';
import type { Asked } from './place';

/** A room as a server lists it, or as its summary tells of it. */
export type ListedRoom = {
  roomId?: string;
  /** Its address. */
  alias?: string;
  name?: string;
  topic?: string;
  picture?: string;
  members?: number;
  joinRule?: string;
  space: boolean;
};

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

/** Only what homeservers keep is loaded, never an address of somebody's choice. */
const pictureOf = (value: unknown): string | undefined =>
  textOf(value)?.startsWith('mxc://') ? (value as string) : undefined;

/** A room of an answer of any shape; none without an ID. */
export const readListedRoom = (value: unknown): ListedRoom | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const room = value as Record<string, unknown>;
  const roomId = textOf(room.room_id);
  if (!roomId) return undefined;
  const members = room.num_joined_members;
  return {
    roomId,
    alias: textOf(room.canonical_alias),
    name: textOf(room.name),
    topic: textOf(room.topic),
    picture: pictureOf(room.avatar_url),
    members: typeof members === 'number' ? members : undefined,
    joinRule: textOf(room.join_rule),
    space: room.room_type === RoomType.Space,
  };
};

export type Page = { rooms: ListedRoom[]; next?: string; total?: number };

export const readPage = (answer: unknown): Page => {
  const page = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<
    string,
    unknown
  >;
  const chunk: unknown[] = Array.isArray(page.chunk) ? page.chunk : [];
  const total = page.total_room_count_estimate;
  return {
    rooms: chunk.flatMap((room) => readListedRoom(room) ?? []),
    next: textOf(page.next_batch),
    total: typeof total === 'number' ? total : undefined,
  };
};

/** What has been read of a server's list for one search. */
export type Listing = {
  /** Each room once, in the server's order. */
  rooms: ListedRoom[];
  /** Where the next page starts; none at the end. */
  next?: string;
  /** How many rooms there are, as the server guesses. */
  total?: number;
  /** Whether more than the first page has been read. */
  paged: boolean;
  /** How many pages in a row told of no new room. */
  barren: number;
  /** The read of the next page, while it runs or after it failed. */
  more?: { problem?: string };
};

export const isReadingMore = (listing: Listing | undefined): boolean =>
  listing?.more !== undefined && listing.more.problem === undefined;

const without = (rooms: readonly ListedRoom[], known: readonly ListedRoom[]): ListedRoom[] => {
  const seen = new Set(known.map(({ roomId }) => roomId));
  return rooms.filter(({ roomId }) => {
    if (seen.has(roomId)) return false;
    seen.add(roomId);
    return true;
  });
};

/**
 * The list once its first page was read, for the first time or again. What
 * further pages had brought stays after it: they are not read again.
 */
export const withFirstPage = (last: Listing | undefined, page: Page): Listing => {
  const rooms = without(page.rooms, []);
  // Also while the second page is on its way: it goes on from the first one.
  const further = last?.paged || isReadingMore(last);
  if (!last || !further) {
    return { rooms, next: page.next, total: page.total, paged: false, barren: 0 };
  }
  return { ...last, rooms: [...rooms, ...without(last.rooms, rooms)], total: page.total };
};

/** A server that goes on without telling anything new is not asked for ever. */
const MOST_BARREN = 10;

/** The list with the page read from `since`. */
export const withNextPage = (last: Listing, page: Page, since: string): Listing => {
  const news = without(page.rooms, last.rooms);
  const barren = news.length > 0 ? 0 : last.barren + 1;
  const ended = page.next === since || barren >= MOST_BARREN;
  return {
    rooms: news.length > 0 ? [...last.rooms, ...news] : last.rooms,
    next: ended ? undefined : page.next,
    total: page.total ?? last.total,
    paged: true,
    barren,
  };
};

const PAGE_SIZE = 40;

/** The request for a page of a server's list. */
export const listingRequest = (
  { server, instance }: { server: string; instance?: string },
  { term, kind }: Asked,
  since?: string
): RawRequestParams => {
  const filter = {
    ...(term ? { generic_search_term: term } : {}),
    ...(kind ? { room_types: [kind === 'spaces' ? RoomType.Space : null] } : {}),
  };
  return {
    method: 'POST',
    path: '/_matrix/client/v3/publicRooms',
    query: [['server', server]],
    body: {
      limit: PAGE_SIZE,
      ...(term || kind ? { filter } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(instance !== undefined ? { third_party_instance_id: instance } : {}),
    },
  };
};

/** How many there are, in words: "9 rooms and spaces", "3 found". */
export const countWords = (count: number, { term, kind }: Asked, rooms: ListedRoom[]): string => {
  const said = count.toLocaleString();
  if (term) return `${said} found`;
  const only = kind ?? (count === 1 && rooms[0]?.space ? 'spaces' : undefined);
  if (only === 'spaces') return `${said} ${count === 1 ? 'space' : 'spaces'}`;
  if (count === 1) return `${said} room`;
  return only === 'rooms' ? `${said} rooms` : `${said} rooms and spaces`;
};

/**
 * How many rooms a list has. Servers guess wrong: what is here counts when
 * it is more, and alone once the list was read to its end.
 */
export const countOf = ({ rooms, next, total }: Listing): number =>
  next === undefined ? rooms.length : Math.max(total ?? 0, rooms.length);

/** The part of an address before its server. */
const beforeServer = (address: string): string => {
  const colon = address.indexOf(':');
  return colon === -1 ? address : address.slice(0, colon);
};

export const nameOfListed = ({ name, alias, roomId }: ListedRoom): string =>
  name ?? (alias ? beforeServer(alias) : roomId ?? '');

/** What the search of the suggestions looks in, and the kind it lets through. */
export const matchesAsked = (room: ListedRoom, { term, kind }: Asked): boolean => {
  if (kind && room.space !== (kind === 'spaces')) return false;
  if (!term) return true;
  const wanted = term.toLowerCase();
  return [room.name, room.topic, room.alias].some((text) => text?.toLowerCase().includes(wanted));
};
