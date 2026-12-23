import { BackendError } from '../../../backend/client';
import type { JsonValue, RoomSummary } from '../../../backend/protocol.gen';
import { ErrorCode } from '../../cs-errorcode';

/**
 * The chat there is with someone: a room one is in that is marked as a direct
 * chat with them. One with them alone comes before one with others too, then
 * the one used last.
 */
export const chatWith = (rooms: readonly RoomSummary[], userId: string): string | undefined => {
  const others = (room: RoomSummary) => room.directTargets.length;
  const [chat] = rooms
    .filter(
      (room) =>
        room.membership === 'joined' &&
        room.isDirect &&
        !room.isSpace &&
        !room.tombstoned &&
        room.directTargets.includes(userId)
    )
    .sort((a, b) => others(a) - others(b) || (b.recencyTs ?? 0) - (a.recencyTs ?? 0));
  return chat?.roomId;
};

/** The body of the request that makes a chat. The backend marks the room as direct. */
export const newChatRequest = (userId: string, encrypted: boolean): JsonValue => ({
  is_direct: true,
  invite: [userId],
  visibility: 'private',
  preset: 'trusted_private_chat',
  initial_state: encrypted
    ? [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ]
    : [],
});

/** Why the chat was not made: the server's words, or how long to wait. */
export const newChatProblem = (error: unknown): string => {
  if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
    const minutes = Math.max(1, Math.ceil((error.matrix?.retryAfterMs ?? 0) / 60_000));
    return `Too many requests. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
  }
  return error instanceof Error ? error.message : String(error);
};
