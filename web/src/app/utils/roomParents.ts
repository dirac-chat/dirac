import type { RoomToParents } from '../../types/matrix/room';

/**
 * Every space the room is in, directly or around those, never the room itself.
 * Each comes with all that is around it before the next: a room opens in the
 * first of its spaces.
 */
export const getAllParents = (roomToParents: RoomToParents, roomId: string): Set<string> => {
  const found = new Set<string>();
  const parentsOf = (id: string) => Array.from(roomToParents.get(id) ?? []).reverse();
  /** The next at the end. */
  const waiting = parentsOf(roomId);
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id !== roomId && !found.has(id)) {
      found.add(id);
      waiting.push(...parentsOf(id));
    }
  }
  return found;
};

/** Adds a space to the parents of its rooms, in the map given. */
export const mapParentWithChildren = (
  roomToParents: RoomToParents,
  roomId: string,
  children: string[]
): void => {
  const around = getAllParents(roomToParents, roomId);
  children.forEach((child) => {
    // A space inside itself would be in no list of outermost spaces.
    if (child === roomId || around.has(child)) return;
    const parents = roomToParents.get(child);
    if (parents) parents.add(roomId);
    else roomToParents.set(child, new Set([roomId]));
  });
};

/** The outermost of the spaces the room is in. */
export const getOrphanParents = (roomToParents: RoomToParents, roomId: string): string[] =>
  Array.from(getAllParents(roomToParents, roomId)).filter(
    (parent) => !roomToParents.get(parent)?.size
  );
