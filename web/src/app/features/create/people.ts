import type { UserRef } from '../../../backend/protocol.gen';
import { getMxIdLocalPart, isUserId } from '../../utils/matrix';
import { compareNames } from '../../utils/unicode';

export const nameOf = ({ userId, displayName }: UserRef): string =>
  displayName || getMxIdLocalPart(userId) || userId;

/** How well typed text fits someone: a name or address that begins so, a word of it, any part. */
const rank = (person: UserRef, typed: string): number => {
  const words = nameOf(person).toLowerCase();
  const address = person.userId.toLowerCase();
  if (words.startsWith(typed)) return 0;
  if (address.startsWith(typed.startsWith('@') ? typed : `@${typed}`)) return 0;
  if (words.split(/\s+/).some((word) => word.startsWith(typed))) return 1;
  return words.includes(typed) ? 2 : Infinity;
};

/**
 * Whom typed text can mean: people known already by name or address, and an
 * address written out in full, known or not. Those chosen are left out.
 */
export const suggested = (
  known: Iterable<UserRef>,
  typed: string,
  chosen: readonly string[],
  most = 4
): UserRef[] => {
  const text = typed.trim().toLowerCase();
  if (!text) return [];
  const found = [...known]
    .filter((person) => !chosen.includes(person.userId) && rank(person, text) < Infinity)
    .sort(
      (a, b) =>
        rank(a, text) - rank(b, text) ||
        compareNames(nameOf(a), nameOf(b)) ||
        a.userId.localeCompare(b.userId)
    )
    .slice(0, most);
  const address = typed.trim();
  const whole = isUserId(address) && !chosen.includes(address);
  if (!whole || found.some(({ userId }) => userId === address)) return found;
  return [{ userId: address }, ...found];
};
