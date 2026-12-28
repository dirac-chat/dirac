import type { Replica } from '../../../backend/replica';
import type { ChangeWatch } from './publicSearch';
import { changesSince } from './usePublicSearchChanges';

/** The longest a page of results waits to hear what changes in its rooms. */
export const FOLLOW_WAIT_MS = 1_500;
/** How long the changes are still followed after the page: a list that shows it follows them itself. */
export const FOLLOW_ON_MS = 30_000;

/** Of a `Replica`, what following a room's changes takes. */
type Changes = Pick<Replica, 'store' | 'retain' | 'release'>;

/**
 * Follows what is edited or deleted in rooms while a page of results is read
 * from the homeserver, for one page: `release` ends it.
 */
export const watchChanges = (
  replica: Changes,
  account: string,
  signIn: string | undefined
): ChangeWatch => {
  const follow = (roomId: string) => replica.store('eventChanges', { roomId }, account, signIn);
  const followed = new Map<string, ReturnType<typeof follow>>();
  const known = (roomId: string) => followed.get(roomId)?.get();

  const heard = (roomId: string) =>
    new Promise<void>((resolve) => {
      const stream = followed.get(roomId);
      if (!stream || stream.get() !== undefined) {
        resolve();
        return;
      }
      let stop = () => {};
      const timer = setTimeout(() => {
        stop();
        resolve();
      }, FOLLOW_WAIT_MS);
      stop = stream.subscribe(() => {
        if (stream.get() === undefined) return;
        clearTimeout(timer);
        stop();
        resolve();
      });
    });

  return {
    open: async (roomIds) => {
      const more = roomIds.filter((roomId) => !followed.has(roomId));
      more.forEach((roomId) => {
        const stream = follow(roomId);
        followed.set(roomId, stream);
        replica.retain(stream);
      });
      await Promise.all(more.map(heard));
    },
    seq: (roomId) => known(roomId)?.seq ?? 0,
    since: (roomId, seq) => changesSince(known(roomId), seq),
    release: () => {
      followed.forEach((stream) => replica.release(stream, FOLLOW_ON_MS));
      followed.clear();
    },
  };
};
