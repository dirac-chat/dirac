const MATRIX_TO_BASE = 'https://matrix.to';

export const getMatrixToUser = (userId: string): string => `${MATRIX_TO_BASE}/#/${userId}`;

const withQueryParams = (
  fragment: string,
  params: {
    viaServers?: string[];
    threadRootId?: string;
  }
): string => {
  const searchParams = new URLSearchParams();
  params.viaServers?.forEach((server) => searchParams.append('via', server));
  if (params.threadRootId) {
    searchParams.set('thread', params.threadRootId);
  }

  const search = searchParams.toString();
  return search ? `${fragment}?${search}` : fragment;
};

export const getMatrixToRoom = (roomIdOrAlias: string, viaServers?: string[]): string => {
  return `${MATRIX_TO_BASE}/#/${withQueryParams(roomIdOrAlias, { viaServers })}`;
};

export const getMatrixToRoomEvent = (
  roomId: string,
  eventId: string,
  viaServers?: string[],
  threadRootId?: string
): string => {
  return `${MATRIX_TO_BASE}/#/${withQueryParams(`${roomId}/${eventId}`, {
    viaServers,
    threadRootId,
  })}`;
};

export type MatrixToRoom = {
  roomIdOrAlias: string;
  viaServers?: string[];
};

export type MatrixToRoomEvent = MatrixToRoom & {
  eventId: string;
  threadRootId?: string;
};

const MATRIX_TO = /^https?:\/\/matrix\.to\S*$/;
export const testMatrixTo = (href: string): boolean => MATRIX_TO.test(href);

const MATRIX_TO_USER = /^https?:\/\/matrix\.to\/#\/(@[^:\s]+:[^?/\s]+)\/?$/;
const MATRIX_TO_ROOM = /^https?:\/\/matrix\.to\/#\/([#!][^?/\s]+)\/?(\?[\S]*)?$/;
const MATRIX_TO_ROOM_EVENT =
  /^https?:\/\/matrix\.to\/#\/([#!][^?/\s]+)\/(\$[^?/\s]+)\/?(\?[\S]*)?$/;

export const parseMatrixToUser = (href: string): string | undefined => {
  const match = href.match(MATRIX_TO_USER);
  if (!match) return undefined;
  const userId = match[1];
  return userId;
};

export const parseMatrixToRoom = (href: string): MatrixToRoom | undefined => {
  const match = href.match(MATRIX_TO_ROOM);
  if (!match) return undefined;

  const roomIdOrAlias = match[1];
  const viaSearchStr = match[2];
  const searchParams = new URLSearchParams(viaSearchStr);
  const viaServers = searchParams.getAll('via');

  return {
    roomIdOrAlias,
    viaServers: viaServers.length === 0 ? undefined : viaServers,
  };
};

export const parseMatrixToRoomEvent = (href: string): MatrixToRoomEvent | undefined => {
  const match = href.match(MATRIX_TO_ROOM_EVENT);
  if (!match) return undefined;

  const roomIdOrAlias = match[1];
  const eventId = match[2];
  const viaSearchStr = match[3];
  const searchParams = new URLSearchParams(viaSearchStr);
  const viaServers = searchParams.getAll('via');
  const threadRootId = searchParams.get('thread') ?? undefined;

  return {
    roomIdOrAlias,
    eventId,
    threadRootId,
    viaServers: viaServers.length === 0 ? undefined : viaServers,
  };
};
