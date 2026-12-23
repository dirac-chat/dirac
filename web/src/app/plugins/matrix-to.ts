import { tryDecodeURIComponent } from '../utils/dom';
import { isRoomAlias, isRoomId, isUserId } from '../utils/matrix';

const START = 'https://matrix.to/#/';
const LINK = /^https?:\/\/(?:www\.)?matrix\.to\/#\/?([^?]*)(?:\?([^]*))?$/i;

/** Where a link to a room or to a message in it leads. */
export type MatrixToRoom = {
  roomIdOrAlias: string;
  /** Servers that can find the room. */
  viaServers?: string[];
};
export type MatrixToRoomEvent = MatrixToRoom & {
  eventId: string;
  /** The first message of the thread to open it in. */
  threadRootId?: string;
};

const withQuery = (address: string, viaServers?: string[], threadRoot?: string): string => {
  const query = (viaServers ?? []).map((server) => `via=${server}`);
  if (threadRoot) query.push(`thread=${threadRoot}`);
  return query.length > 0 ? `${address}?${query.join('&')}` : address;
};

export const getMatrixToUser = (userId: string): string => `${START}${userId}`;

export const getMatrixToRoom = (roomIdOrAlias: string, viaServers?: string[]): string =>
  withQuery(`${START}${roomIdOrAlias}`, viaServers);

export const getMatrixToRoomEvent = (
  roomId: string,
  eventId: string,
  viaServers?: string[],
  threadRoot?: string
): string => withQuery(`${START}${roomId}/${eventId}`, viaServers, threadRoot);

export const testMatrixTo = (href: string): boolean => LINK.test(href);

type Target = { id: string; eventId?: string; query: URLSearchParams };

/** What a link names; its parts may be written with percent signs or without. */
const targetOf = (href: string): Target | undefined => {
  const [, path, query] = LINK.exec(href) ?? [];
  if (!path) return undefined;
  // The ID of a message may have slashes of its own.
  const [, id, eventId] = /^([^]*?)(?:\/(\$[^]+))?$/.exec(tryDecodeURIComponent(path)) ?? [];
  return { id: id.replace(/\/$/, ''), eventId, query: new URLSearchParams(query) };
};

const roomOf = ({ id, query }: Target): MatrixToRoom | undefined => {
  if (!isRoomAlias(id) && !(isRoomId(id) && /^!\S+$/.test(id))) return undefined;
  const viaServers = query.getAll('via').filter(Boolean);
  return { roomIdOrAlias: id, viaServers: viaServers.length > 0 ? viaServers : undefined };
};

export const parseMatrixToUser = (href: string): string | undefined => {
  const target = targetOf(href);
  return target && !target.eventId && isUserId(target.id) ? target.id : undefined;
};

export const parseMatrixToRoom = (href: string): MatrixToRoom | undefined => {
  const target = targetOf(href);
  return target && !target.eventId ? roomOf(target) : undefined;
};

export const parseMatrixToRoomEvent = (href: string): MatrixToRoomEvent | undefined => {
  const target = targetOf(href);
  const room = target && roomOf(target);
  if (!room || !target.eventId || /\s/.test(target.eventId)) return undefined;
  const threadRootId = target.query.get('thread') ?? undefined;
  return { ...room, eventId: target.eventId, threadRootId };
};

/** The kinds of a `matrix:` link, with the sign that begins their IDs. */
const SIGILS = new Map([
  ['u', '@'],
  ['user', '@'],
  ['r', '#'],
  ['room', '#'],
  ['roomid', '!'],
]);

/** The same link as a `matrix:` one leads to; undefined when it leads nowhere. */
export const fromMatrixUri = (uri: string): string | undefined => {
  const [, kind, id, , event, query] =
    /^matrix:([a-z]+)\/([^/?#]+)(\/(?:e|event)\/([^?#]+))?(?:\?([^#]*))?$/i.exec(uri) ?? [];
  const sigil = kind && SIGILS.get(kind.toLowerCase());
  if (!sigil) return undefined;
  const path = `${encodeURIComponent(sigil)}${id}${event ? `/%24${event}` : ''}`;
  const via = new URLSearchParams(query).getAll('via').map(encodeURIComponent);
  const href = withQuery(`${START}${path}`, via);
  return parseMatrixToUser(href) || parseMatrixToRoom(href) || parseMatrixToRoomEvent(href)
    ? href
    : undefined;
};
