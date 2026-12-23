import { ListedNotification } from '../../../../backend/protocol.gen';

/** A room of the page with its messages, newest first. */
export type RoomRows = { roomId: string; rows: ListedNotification[] };

/**
 * One group for each room, from rows that come newest first. Without an
 * `order` the room with the newest message is on top. With the one the page
 * shows, every room keeps its place, whatever came to it: only a room that
 * was not there is put in, above the first whose newest message is older. So
 * a room that a new message brings is on top, and one that a further page
 * brings is further down.
 */
export const groupByRoom = (
  rows: readonly ListedNotification[],
  order?: readonly string[]
): RoomRows[] => {
  const byRoom = new Map<string, ListedNotification[]>();
  rows.forEach((row) => {
    const own = byRoom.get(row.roomId);
    if (own) own.push(row);
    else byRoom.set(row.roomId, [row]);
  });
  // A room comes into the map with its newest row.
  const found = Array.from(byRoom, ([roomId, own]) => ({ roomId, rows: own }));
  if (!order) return found;

  const known = new Set(order);
  const groups = order.flatMap((roomId) => {
    const own = byRoom.get(roomId);
    return own ? [{ roomId, rows: own }] : [];
  });
  found.forEach((group) => {
    if (known.has(group.roomId)) return;
    const below = groups.findIndex(({ rows: [newest] }) => newest.ts < group.rows[0].ts);
    groups.splice(below === -1 ? groups.length : below, 0, group);
  });
  return groups;
};
