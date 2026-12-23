/** What tells whether there is a chat with someone. */
export type ChatSources = {
  /** The chat with them among the rooms the app has. */
  chat: () => string | undefined;
  /** Whether a room the app has can be written in; undefined for one it does not have. */
  open: (roomId: string) => boolean | undefined;
  /** The chat made with them that the account's list does not have yet. */
  made: () => Promise<string | undefined>;
  /** Whether they are in a room, or invited to it. */
  withThem: (roomId: string) => Promise<boolean>;
  /** The account's list of direct chats (`m.direct`) as of this run's first sync. */
  direct: () => Promise<unknown>;
  /** The rooms the homeserver has the account in. */
  joined: () => Promise<readonly string[]>;
};

/** The rooms a list of direct chats names for someone, the one added last first. */
export const directRooms = (list: unknown, userId: string): string[] => {
  const rooms = (list as Record<string, unknown> | null | undefined)?.[userId];
  return Array.isArray(rooms)
    ? rooms.filter((id): id is string => typeof id === 'string').reverse()
    : [];
};

/**
 * The chat there is with someone. After a login the app knows whom the account
 * has chats with before it has all of the rooms: the homeserver is asked only
 * where the list names one that the app does not have. One just made counts
 * before the list has it, unless it was left or they refused it. It fails
 * where that cannot be known, so that no second chat is made by mistake.
 */
export const findChat = async (
  userId: string,
  sources: ChatSources
): Promise<string | undefined> => {
  const chat = sources.chat();
  if (chat) return chat;
  const made = await sources.made();
  const named = directRooms(await sources.direct(), userId);
  if (made && !named.includes(made)) {
    const here = sources.open(made) ?? (await sources.joined()).includes(made);
    if (here && (await sources.withThem(made))) return made;
  }
  const there = () => sources.chat() ?? named.find((roomId) => sources.open(roomId));
  const missing = named.filter((roomId) => sources.open(roomId) === undefined);
  if (there() || missing.length === 0) return there();
  const joined = new Set(await sources.joined());
  return there() ?? missing.find((roomId) => joined.has(roomId));
};
