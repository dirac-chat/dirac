import { RoomDetails } from '../../backend/protocol.gen';

type PeopleOf = Pick<RoomDetails, 'creators' | 'powerLevels'>;

/**
 * The people who stand out in a room: its creators, in every room version,
 * and everyone with more power than its members get by default.
 */
const prominent = (details: PeopleOf | undefined): Set<string> => {
  const people = new Set<string>(details?.creators ?? []);
  const levels = details?.powerLevels as
    | { users?: Record<string, unknown>; users_default?: unknown }
    | undefined;
  const usersDefault = typeof levels?.users_default === 'number' ? levels.users_default : 0;
  Object.entries(levels?.users ?? {}).forEach(([userId, level]) => {
    // Rooms from older servers may carry a level as a string ("50"), which
    // counts as the number it spells.
    if (Number(level) > usersDefault) people.add(userId);
  });
  return people;
};

/**
 * Of the spaces a room is in, the one it most likely belongs to: the one
 * that shares the most prominent people with it. `undefined` when none
 * shares anyone, or nothing is known about the room.
 */
export const guessBestParent = (
  roomId: string,
  parents: string[],
  detailsOf: (roomId: string) => PeopleOf | undefined
): string | undefined => {
  if (parents.length === 1) return parents[0];
  const roomPeople = prominent(detailsOf(roomId));
  let best: string | undefined;
  let score = 0;
  parents.forEach((parentId) => {
    const shared = Array.from(prominent(detailsOf(parentId))).filter((userId) =>
      roomPeople.has(userId)
    ).length;
    if (shared > score) {
      score = shared;
      best = parentId;
    }
  });
  return best;
};
