/**
 * Marks each room as read, all at once, and resolves to the rooms that could
 * not be marked. It never rejects.
 */
export const markRoomsRead = async (
  roomIds: string[],
  markOne: (roomId: string) => Promise<unknown>
): Promise<string[]> => {
  const results = await Promise.allSettled(
    roomIds.map((roomId) => Promise.resolve().then(() => markOne(roomId)))
  );
  return roomIds.filter((_, index) => results[index].status === 'rejected');
};

/** What a menu says when some of the rooms it marked stayed unread. */
export const markAsReadFailure = (failed: number, total: number): string => {
  if (total === 1) return 'Could not mark the room as read.';
  if (failed === total) return 'Could not mark the rooms as read.';
  return `Could not mark ${failed} of ${total} rooms as read.`;
};
