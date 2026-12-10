// The two facts that take a row out of a search's results, read only from
// what says them: never from a room or a message missing from a list.
import type { EventItem, Membership } from '../../../../backend/protocol.gen';

/** A membership that ends the account's part in a room. */
const leftMembership = (membership: Membership | undefined): boolean =>
  membership === 'left' || membership === 'banned';

/**
 * The rooms of the rows that were left: those whose membership, as the
 * list of rooms or the room's own stream reports it, is "left" or
 * "banned". A room missing from the list of rooms (the list read again, a
 * session reset) is not one: its rows stay until its own stream says so.
 */
export const roomsLeft = (
  rooms: readonly string[],
  listed: (roomId: string) => Membership | undefined,
  own: (roomId: string) => Membership | undefined
): string[] => rooms.filter((roomId) => leftMembership(listed(roomId) ?? own(roomId)));

/**
 * Whether a message read afresh from the homeserver was deleted: only when
 * the read says it is redacted. A read that failed, an event not found or
 * not loaded, says nothing.
 */
export const readAsDeleted = (message: Pick<EventItem, 'body'> | undefined): boolean =>
  message?.body.t === 'redacted';
