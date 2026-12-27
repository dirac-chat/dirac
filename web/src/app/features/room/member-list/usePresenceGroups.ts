import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount } from '../../../../backend/hooks';
import { presenceForGrouping } from '../../../hooks/presenceState';
import { Presence, useOwnPresence, useRoomPresence } from '../../../hooks/useUserPresence';
import { useSetting } from '../../../state/preferences';
import { MemberGroup, memberGroup, presenceSplitsMembers } from '../memberList';

type PresenceMap = ReadonlyMap<string, Presence | undefined>;

/** The accounts whose homeserver was seen to keep presence, while the app runs. */
const presenceKept = new Set<string>();

/**
 * The presence of a room's members, and who of them stands apart for it:
 * `groupOf` is undefined while nobody does. While the list is `held`, it goes
 * on as it was, whatever changes.
 */
export const usePresenceGroups = (
  roomId: string,
  inView: readonly string[],
  held: boolean,
  wanted: boolean
): { presence: PresenceMap; groupOf?: (userId: string) => MemberGroup } => {
  const account = useAccount();
  const [asks] = useSetting('whoIsOnline');
  const none = useOwnPresence()?.disabled === true;
  const presence = useRoomPresence(roomId, inView);

  const last = useRef<PresenceMap>(undefined);
  const grouped = presenceForGrouping(presence, held, last.current);
  useEffect(() => {
    last.current = grouped;
  }, [grouped]);

  const [already, setAlready] = useState(false);
  const splits =
    asks &&
    !none &&
    presenceSplitsMembers(grouped, inView, account, already, presenceKept.has(account));
  if (splits !== already) setAlready(splits);

  const seen = useMemo(
    () => [...presence].some(([userId, state]) => userId !== account && state === Presence.Offline),
    [presence, account]
  );
  useEffect(() => {
    if (none) presenceKept.delete(account);
    else if (seen && asks) presenceKept.add(account);
  }, [none, seen, asks, account]);

  const groupOf = useCallback((userId: string) => memberGroup(grouped.get(userId)), [grouped]);
  return { presence, groupOf: wanted && splits ? groupOf : undefined };
};
