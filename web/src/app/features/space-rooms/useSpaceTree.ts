import { useMemo, useSyncExternalStore } from 'react';
import { useAccount, useReplica, useRetainStream, useSignIn } from '../../../backend/hooks';
import { listingsOf } from './spaceListings';
import type { SpaceTree } from './spaceTree';
import { SpaceTreeView } from './spaceTreeView';

/**
 * The groups of the page of `spaceId`, and what the homeserver says of the
 * rooms in them.
 *
 * - One request per joined space on the page and per hundred rooms in it, by
 *   `readSpaceListing`, when `listingIsDue` says so. None for a space the
 *   account is not in: the space above it describes it; none for one that
 *   lists nothing. A few at a time (`SpaceListings`). Two pages with the
 *   same space, or one mounted twice, ask once. Nothing is asked, and no
 *   retry waits, once no page shows it.
 * - What is shown stays while it is asked for again: a first answer shows page
 *   by page, a later one takes the place of the one before it as a whole.
 *   An answer kept in memory shows in the first render of a page opened again.
 * - Which rooms the homeserver called spaces is kept on the device for each
 *   account under `spaceRooms<user ID>` (a JSON list of room IDs), as before,
 *   so that a space not joined does not show as a room first at the next
 *   visit; one that a later answer calls a room leaves that list. The key goes with the
 *   account (`state/accountStorage.ts`). What is kept may be of any shape.
 * - Everything belongs to the account of the nearest `AccountProvider`.
 * - `groups`, each group and each listing keep their identity while nothing
 *   in them changes, whatever else happens to the account's rooms: a space
 *   may list 2,000 rooms.
 */
export const useSpaceTree = (spaceId: string): SpaceTree => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  useRetainStream('spaces', {}, account);
  useRetainStream('rooms', {}, account);
  const view = useMemo(
    () =>
      new SpaceTreeView(
        listingsOf(replica.client, account, signIn),
        replica.store('spaces', {}, account, signIn),
        replica.store('rooms', {}, account, signIn),
        spaceId
      ),
    [replica, account, signIn, spaceId]
  );
  return useSyncExternalStore(view.subscribe, view.get);
};
