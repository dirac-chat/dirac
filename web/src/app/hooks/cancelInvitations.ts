import type { StateContent } from '../utils/homeserverState';
import { rateLimited } from '../utils/rateLimited';

/**
 * Cancels the users' invitations. Taking an invitation back and removing a
 * member are one request to a homeserver, and so is lifting a ban: each
 * user's membership is read first, and only who is still invited is asked
 * about. Gives a sentence for everyone left alone, and whose invitation could
 * not be cancelled.
 */
export const cancelInvitations = async (
  users: string[],
  readMember: (userId: string) => Promise<StateContent | undefined>,
  remove: (userId: string) => Promise<unknown>
): Promise<{ leftAlone: string[]; failures: { item: string; error: unknown }[] }> => {
  const leftAlone: string[] = [];
  const failures = await rateLimited([...new Set(users)], async (userId) => {
    const membership = (await readMember(userId))?.membership;
    if (membership === 'invite') await remove(userId);
    else if (membership === 'join') leftAlone.push(`${userId} has already joined this room.`);
    else leftAlone.push(`${userId} has no pending invitation to this room.`);
  });
  return { leftAlone, failures };
};
