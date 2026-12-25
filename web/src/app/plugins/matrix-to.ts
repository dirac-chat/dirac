import { tryDecodeURIComponent } from '../utils/dom';

const START = 'https://matrix.to/#/';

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

const linkTo = (path: string, viaServers?: string[], threadRoot?: string): string => {
  const params = new URLSearchParams(viaServers?.map((server) => ['via', server]));
  if (threadRoot) params.set('thread', threadRoot);
  const query = params.toString();
  return `${START}${path}${query && `?${query}`}`;
};

export const getMatrixToUser = (userId: string): string => linkTo(userId);

export const getMatrixToRoom = (roomIdOrAlias: string, viaServers?: string[]): string =>
  linkTo(roomIdOrAlias, viaServers);

export const getMatrixToRoomEvent = (
  roomId: string,
  eventId: string,
  viaServers?: string[],
  threadRoot?: string
): string => linkTo(`${roomId}/${eventId}`, viaServers, threadRoot);

// These read links whose percent signs have been decoded.

export const testMatrixTo = (href: string): boolean => /^https?:\/\/matrix\.to\S*$/.test(href);

/** What a link names: all behind its start. */
const namedBy = (href: string): string | undefined =>
  /^https?:\/\/matrix\.to\/#\/(\S+)$/.exec(href)?.[1];

export const parseMatrixToUser = (href: string): string | undefined => {
  const named = namedBy(href)?.replace(/\/?(?:\?via=.*)?$/, '');
  return named && /^@[^:]+:[^/?]+$/.test(named) ? named : undefined;
};

type RoomTarget = MatrixToRoom & { eventId?: string; threadRootId?: string };
const roomTarget = (href: string): RoomTarget | undefined => {
  const [, roomIdOrAlias, eventId, query] =
    /^([#!][^/?]+)(?:\/(\$[^/?]+))?\/?(?:\?(.*))?$/.exec(namedBy(href) ?? '') ?? [];
  if (!roomIdOrAlias) return undefined;
  const params = new URLSearchParams(query);
  const viaServers = params.has('via') ? params.getAll('via') : undefined;
  return { roomIdOrAlias, viaServers, eventId, threadRootId: params.get('thread') ?? undefined };
};

export const parseMatrixToRoom = (href: string): MatrixToRoom | undefined => {
  const { eventId, roomIdOrAlias, viaServers } = roomTarget(href) ?? {};
  return roomIdOrAlias && !eventId ? { roomIdOrAlias, viaServers } : undefined;
};

export const parseMatrixToRoomEvent = (href: string): MatrixToRoomEvent | undefined => {
  const target = roomTarget(href);
  return target?.eventId ? { ...target, eventId: target.eventId } : undefined;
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
  const href = linkTo(path, new URLSearchParams(query).getAll('via'));
  const decoded = tryDecodeURIComponent(href);
  return parseMatrixToUser(decoded) || parseMatrixToRoom(decoded) || parseMatrixToRoomEvent(decoded)
    ? href
    : undefined;
};
