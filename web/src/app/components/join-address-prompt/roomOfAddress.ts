import { fromMatrixUri, parseMatrixToRoom, parseMatrixToRoomEvent } from '../../plugins/matrix-to';
import { tryDecodeURIComponent } from '../../utils/dom';
import { isRoomAlias, isRoomId } from '../../utils/matrix';

export type RoomOfAddress = {
  roomIdOrAlias: string;
  /** Servers that can find the room. */
  via?: string[];
  eventId?: string;
};

/**
 * The room, and the message in it, that a text names: an ID, an address, or a
 * link of either kind. Undefined for anything else, a person's address too.
 */
export const roomOfAddress = (typed: string): RoomOfAddress | undefined => {
  const address = typed.trim();
  if (isRoomAlias(address) || (isRoomId(address) && address.length > 1)) {
    return { roomIdOrAlias: address };
  }
  const link = /^matrix:/i.test(address) ? fromMatrixUri(address) : address;
  if (!link) return undefined;
  const href = tryDecodeURIComponent(link);
  const event = parseMatrixToRoomEvent(href);
  const { roomIdOrAlias, viaServers } = event ?? parseMatrixToRoom(href) ?? {};
  return roomIdOrAlias === undefined
    ? undefined
    : { roomIdOrAlias, via: viaServers, eventId: event?.eventId };
};
