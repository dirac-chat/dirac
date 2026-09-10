import type { MatrixClient, Room } from 'matrix-js-sdk';

/** Match the room profile, without the SDK's disambiguation suffix. */
export const getNotificationDisplayName = (
  mx: MatrixClient,
  room: Room | null | undefined,
  userId = mx.getUserId()
): string | undefined => {
  if (!userId) return undefined;
  const name = room?.getMember(userId)?.rawDisplayName;
  return name?.trim() && name !== userId ? name : mx.getUser(userId)?.displayName;
};
