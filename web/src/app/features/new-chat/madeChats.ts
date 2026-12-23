import type { RoomSummary } from '../../../backend/protocol.gen';

/** The part of the list of rooms that tells when a chat is known without this. */
type Rooms = {
  get: (roomId: string) => Pick<RoomSummary, 'membership' | 'directTargets'> | undefined;
  subscribe: (listener: () => void) => () => void;
};

const made = new Map<string, Promise<string>>();

const keyOf = (account: string, signIn: string | undefined, userId: string) =>
  [account, signIn, userId].join('\n');

/** The chat made with someone that the account's list of direct chats does not have yet. */
export const madeChat = async (
  account: string,
  signIn: string | undefined,
  userId: string
): Promise<string | undefined> =>
  // One that was not made is none; whoever made it heard why.
  made.get(keyOf(account, signIn, userId))?.catch(() => undefined);

/**
 * Keeps a chat from the moment it is asked for until the list of rooms shows
 * it as one with them, or it is left: from then on the list alone counts.
 */
export const keepMade = (
  account: string,
  signIn: string | undefined,
  userId: string,
  rooms: Rooms,
  making: Promise<string>
): Promise<string> => {
  const key = keyOf(account, signIn, userId);
  const forget = () => {
    if (made.get(key) === making) made.delete(key);
  };
  made.set(key, making);
  making.then((roomId) => {
    let joined = false;
    let stop: (() => void) | undefined;
    const look = () => {
      const room = rooms.get(roomId);
      const here = room?.membership === 'joined';
      if (room?.directTargets.includes(userId) || (joined && !here)) {
        forget();
        stop?.();
      }
      joined ||= here;
    };
    stop = rooms.subscribe(look);
    look();
  }, forget);
  return making;
};
