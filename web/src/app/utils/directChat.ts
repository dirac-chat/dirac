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
 * The content's entries with the room taken off every list except `keep`'s.
 * A user whose list this empties is dropped; everything else is left as it
 * was. Entries, not an object: a user ID may be any string, `__proto__` too.
 */
const removeRoom = (content: DirectContent, roomId: string, keep?: string): [string, unknown][] =>
  Object.entries(content).flatMap(([userId, rooms]): [string, unknown][] => {
    if (userId === keep || !Array.isArray(rooms) || !rooms.includes(roomId)) {
      return [[userId, rooms]];
    }
    const left = rooms.filter((id) => id !== roomId);
    return left.length > 0 ? [[userId, left]] : [];
  });

/** The content with the room as a direct chat with `userId`, and with nobody else. */
export const withDirectRoom = (
  content: DirectContent,
  roomId: string,
  userId: string
): DirectContent => {
  const entries = removeRoom(content, roomId, userId);
  const at = entries.findIndex(([id]) => id === userId);
  const had = at === -1 ? undefined : entries[at][1];
  // What another client left under the partner is kept as far as it can be.
  let rooms: unknown[] = [];
  if (Array.isArray(had)) rooms = had;
  else if (typeof had === 'string') rooms = [had];
  const entry: [string, unknown] = [userId, rooms.includes(roomId) ? rooms : [...rooms, roomId]];
  if (at === -1) entries.push(entry);
  else entries[at] = entry;
  return Object.fromEntries(entries);
};

/** The content with the room no longer a direct chat with anyone. */
export const withoutDirectRoom = (content: DirectContent, roomId: string): DirectContent =>
  Object.fromEntries(removeRoom(content, roomId));

export type DirectChatIo = {
  /** The room's complete member list; rejects when it cannot be had. */
  members: () => Promise<MemberStateEvent[]>;
  /** The account's `m.direct` as the homeserver has it now. */
  readDirect: () => Promise<DirectContent>;
  writeDirect: (content: DirectContent) => Promise<unknown>;
};

/** The two backend commands the conversions use: `raw.request` and `account.setData`. */
export type DirectChatBackend = {
  raw: (method: 'GET', path: string) => Promise<unknown>;
  setAccountData: (type: string, content: DirectContent) => Promise<unknown>;
};

const DIRECT = 'm.direct';

/**
 * Reads what the conversions need from the homeserver itself, never from
 * what this device has cached: the room's full member list, and the
 * account's direct chats as they are now.
 */
export const directChatIo = (
  backend: DirectChatBackend,
  roomId: string,
  account: string
): DirectChatIo => ({
  members: async () => {
    const response = (await backend
      .raw('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/members`)
      .catch(() => null)) as { chunk?: MemberStateEvent[] } | null;
    if (!Array.isArray(response?.chunk)) {
      throw new Error("the room's members could not be read, so nothing was changed");
    }
    return response.chunk;
  },
  readDirect: async () => {
    let content: unknown;
    try {
      content = await backend.raw(
        'GET',
        `/_matrix/client/v3/user/${encodeURIComponent(account)}/account_data/${DIRECT}`
      );
    } catch (error) {
      // An account that never had direct chats has no such data.
      if ((error as { matrix?: { status?: number } } | null)?.matrix?.status === 404) return {};
      throw error;
    }
    // Anything but an object would be overwritten: refuse instead.
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new Error('the list of direct chats could not be read');
    }
    return content as DirectContent;
  },
  writeDirect: (content) => backend.setAccountData(DIRECT, content),
});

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
