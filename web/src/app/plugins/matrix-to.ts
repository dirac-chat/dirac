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
  const named = namedBy(href)?.replace(/\/$/, '');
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
