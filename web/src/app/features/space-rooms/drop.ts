/*
 * Where something dragged would go, from where things stand on the screen.
 */

/** Where a row or a group stands, from top to bottom. */
export type Span = { id: string; top: number; bottom: number };

/** A group that rooms can be dropped into, with its rooms in order. */
export type DropGroup = { spaceId: string; top: number; bottom: number; rooms: Span[] };

export type Drop = { spaceId: string; before: string | undefined; line: number };

/**
 * The place for a room held at `y`: in the group it is over or, between two,
 * in the nearer one; before the first of its rooms whose middle lies below.
 */
export const roomDrop = (
  groups: readonly DropGroup[],
  y: number,
  dragged: string
): Drop | undefined => {
  let nearest: DropGroup | undefined;
  let least = Infinity;
  groups.forEach((group) => {
    const away = Math.max(group.top - y, y - group.bottom, 0);
    if (away < least) {
      least = away;
      nearest = group;
    }
  });
  if (!nearest) return undefined;
  const { spaceId, rooms, bottom } = nearest;
  const others = rooms.filter(({ id }) => id !== dragged);
  const next = others.find((room) => (room.top + room.bottom) / 2 > y);
  const last = rooms[rooms.length - 1];
  return { spaceId, before: next?.id, line: next?.top ?? last?.bottom ?? bottom };
};

/** The place for a group held at `y`: at the nearest edge between the groups. */
export const groupDrop = (
  groups: readonly Span[],
  y: number,
  dragged: string
): { before: string | undefined; line: number } | undefined => {
  if (groups.length === 0) return undefined;
  const edges = [
    ...groups.map(({ id, top }) => ({ before: id as string | undefined, line: top })),
    { before: undefined, line: groups[groups.length - 1].bottom },
  ];
  const nearest = edges.reduce((best, edge) =>
    Math.abs(edge.line - y) < Math.abs(best.line - y) ? edge : best
  );
  if (nearest.before !== dragged) return nearest;
  // Its own edge: before the one after it, which is where it stands.
  const at = groups.findIndex(({ id }) => id === dragged);
  return { before: groups[at + 1]?.id, line: nearest.line };
};

/** How far the page scrolls on, per frame, with something held near its edge. */
export const edgeScroll = (y: number, top: number, bottom: number): number => {
  const EDGE = 56;
  const FASTEST = 14;
  if (y < top + EDGE) return -Math.ceil(Math.min((top + EDGE - y) / EDGE, 1) * FASTEST);
  if (y > bottom - EDGE) return Math.ceil(Math.min((y - bottom + EDGE) / EDGE, 1) * FASTEST);
  return 0;
};
