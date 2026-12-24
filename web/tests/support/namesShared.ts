import type { NamesSharedParams, UserRef } from '../../src/backend/protocol.gen';

/** As the eye takes a name: whatever its case, and a Cyrillic i is an i. */
const looks = ({ userId, displayName }: UserRef) =>
  (displayName || userId.slice(1, userId.indexOf(':'))).toLowerCase().replace(/\u0456/g, 'i');

/** What `user.namesShared` answers, of a room with these people in it. */
export const namesShared = (
  { people }: NamesSharedParams,
  inRoom: readonly UserRef[] = []
): string[] => {
  const asked = new Set(people.map(({ userId }) => userId));
  const all = [...people, ...inRoom.filter(({ userId }) => !asked.has(userId))];
  return people
    .filter((one) =>
      all.some((other) => other.userId !== one.userId && looks(other) === looks(one))
    )
    .map(({ userId }) => userId);
};
