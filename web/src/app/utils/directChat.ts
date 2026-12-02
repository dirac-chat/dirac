/** A room's member event, as the homeserver's member list gives it. */
export type MemberStateEvent = {
  state_key?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown> & { membership?: string };
};

/** The account's `m.direct` content: user ID to the rooms that are chats with them. */
export type DirectContent = Record<string, unknown>;

/**
 * Whether member event `a` counts as older than `b`: the earlier timestamp,
 * a known timestamp before a missing one, and between equal or missing
 * timestamps the lower user ID, so that the answer does not depend on the
 * order the list came in.
 */
const olderThan = (a: MemberStateEvent, b: MemberStateEvent): boolean => {
  const at = a.origin_server_ts;
  const bt = b.origin_server_ts;
  if (at !== undefined && bt !== undefined && at !== bt) return at < bt;
  if (at !== undefined && bt === undefined) return true;
  if (at === undefined && bt !== undefined) return false;
  return (a.state_key ?? '') < (b.state_key ?? '');
};

/**
 * Who a room turned into a direct chat is with: the member other than the
 * account who has been in it longest, or, when nobody else is in it, whoever
 * else it has known longest. The account itself when there is nobody else.
 * It needs the room's complete member list.
 */
export const directChatPartner = (members: MemberStateEvent[], account: string): string => {
  const oldest = (events: MemberStateEvent[]) =>
    events
      .filter((event) => typeof event.state_key === 'string' && event.state_key !== account)
      .reduce<MemberStateEvent | undefined>(
        (found, event) => (!found || olderThan(event, found) ? event : found),
        undefined
      )?.state_key;
  return (
    oldest(members.filter((event) => event.content?.membership === 'join')) ??
    oldest(members) ??
    account
  );
};

/**
 * The content with the room taken off every list except `keep`'s. A user
 * whose list this empties is dropped; everything else is left as it was.
 */
const removeRoom = (content: DirectContent, roomId: string, keep?: string): DirectContent => {
  const next: DirectContent = {};
  Object.entries(content).forEach(([userId, rooms]) => {
    if (userId === keep || !Array.isArray(rooms) || !rooms.includes(roomId)) {
      next[userId] = rooms;
      return;
    }
    const left = rooms.filter((id) => id !== roomId);
    if (left.length > 0) next[userId] = left;
  });
  return next;
};

/** The content with the room as a direct chat with `userId`, and with nobody else. */
export const withDirectRoom = (
  content: DirectContent,
  roomId: string,
  userId: string
): DirectContent => {
  const next = removeRoom(content, roomId, userId);
  const rooms = Array.isArray(next[userId]) ? (next[userId] as unknown[]) : [];
  next[userId] = rooms.includes(roomId) ? rooms : [...rooms, roomId];
  return next;
};

/** The content with the room no longer a direct chat with anyone. */
export const withoutDirectRoom = (content: DirectContent, roomId: string): DirectContent =>
  removeRoom(content, roomId);

export type DirectChatIo = {
  /** The room's complete member list; rejects when it cannot be had. */
  members: () => Promise<MemberStateEvent[]>;
  /** The account's `m.direct` as the homeserver has it now. */
  readDirect: () => Promise<DirectContent>;
  writeDirect: (content: DirectContent) => Promise<unknown>;
};

/**
 * Turns the room into a direct chat with its longest member. Without the
 * complete member list it refuses and changes nothing. Returns the partner.
 */
export const convertToDirectChat = async (
  io: DirectChatIo,
  roomId: string,
  account: string
): Promise<string> => {
  const members = await io.members();
  const partner = directChatPartner(members, account);
  const content = await io.readDirect();
  await io.writeDirect(withDirectRoom(content, roomId, partner));
  return partner;
};

/** Takes the room off the account's direct chats. */
export const convertToRoom = async (io: DirectChatIo, roomId: string): Promise<void> => {
  const content = await io.readDirect();
  await io.writeDirect(withoutDirectRoom(content, roomId));
};
