/** Close the menu as part of the click, independently of the read request. */
export const markAsReadFromMenu = (
  disabled: boolean,
  close: () => void,
  mark: () => void
): void => {
  if (disabled) return;
  close();
  mark();
};

/** How many rooms are marked at once: a space can hold hundreds. */
export const MARK_AT_ONCE = 4;

/**
 * Marks each room as read, at most `atOnce` at a time, and resolves to the
 * rooms that could not be marked. It never rejects.
 */
export const markRoomsRead = async (
  roomIds: string[],
  markOne: (roomId: string) => Promise<unknown>,
  atOnce = MARK_AT_ONCE
): Promise<string[]> => {
  const failed = new Set<string>();
  let next = 0;
  const work = async () => {
    while (next < roomIds.length) {
      const roomId = roomIds[next];
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await markOne(roomId);
      } catch {
        failed.add(roomId);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, roomIds.length) }, work));
  return roomIds.filter((roomId) => failed.has(roomId));
};

/** The key of an operation on a set of rooms, whatever their order. */
export const roomSetKey = (roomIds: string[]): string => [...roomIds].sort().join(' ');

/** What a menu says when some of the rooms it marked stayed unread. */
export const markAsReadFailure = (failed: number, total: number): string => {
  if (total === 1) return 'Could not mark the room as read.';
  if (failed === total) return 'Could not mark the rooms as read.';
  return `Could not mark ${failed} of ${total} rooms as read.`;
};
