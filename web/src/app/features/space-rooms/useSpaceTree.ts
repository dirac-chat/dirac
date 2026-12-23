import { useMemo } from 'react';
import { useAccount, useCommand, useStreamItems } from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';
import { ListedRoom, SpaceListing, SpaceTree, readSpaceListing, spaceGroups } from './spaceTree';

type Answer = Record<string, { rooms: ReadonlyMap<string, ListedRoom>; problem?: unknown }>;

/**
 * The groups of the page of `spaceId`, and what the homeserver says of the
 * rooms in them.
 *
 * - One request per joined space on the page and per hundred rooms in it, by
 *   `readSpaceListing`, when `listingIsDue` says so. None for a space the
 *   account is not in: the space above it describes it. Two pages with the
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
  // Stand-in: asks for all spaces of the page as one read, and again at every visit.
  const account = useAccount();
  const command = useCommand();
  const nodes = useStreamItems('spaces', {}, account);
  const spaces = useMemo(() => new Map(nodes.map((node) => [node.roomId, node])), [nodes]);
  const asked = useMemo(
    () => spaceGroups(spaceId, spaces, new Set()).map((group) => group.spaceId),
    [spaceId, spaces]
  );
  const { data, loading, refetch } = useKeptRead<Answer>({
    view: [account, 'space-tree', spaceId],
    revision: asked.join(' '),
    read: async () => {
      const io = {
        request: (params: Parameters<typeof command<'raw.request'>>[1]) =>
          command('raw.request', params),
        wait: async () => undefined,
      };
      const nothing = { page: () => undefined, problem: () => undefined };
      const { signal } = new AbortController();
      const answers = await Promise.all(
        asked.map((id) =>
          readSpaceListing(io, id, nothing, signal).then(
            (rooms) => [id, { rooms }] as const,
            (problem: unknown) => [id, { rooms: new Map(), problem }] as const
          )
        )
      );
      return Object.fromEntries(answers);
    },
  });
  return useMemo(() => {
    const known = Object.values(data ?? {}).flatMap(({ rooms }) => [...rooms.values()]);
    const groups = spaceGroups(
      spaceId,
      spaces,
      new Set(known.filter((room) => room.isSpace).map((room) => room.roomId))
    );
    const listings = new Map(
      groups
        .filter((group) => group.rooms)
        .map((group): [string, SpaceListing] => {
          const answer = data?.[group.spaceId];
          return [
            group.spaceId,
            {
              rooms: answer?.rooms ?? new Map(),
              complete: !!answer && !answer.problem,
              loading,
              problem: answer?.problem,
            },
          ];
        })
    );
    return { groups, listings, retry: () => refetch() };
  }, [spaceId, spaces, data, loading, refetch]);
};
