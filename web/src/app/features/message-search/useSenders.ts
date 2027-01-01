import { useMemo } from 'react';
import type { Member } from '../../../backend/protocol.gen';
import { senderNameShared, useMembersKnown, useMembersOf } from '../../hooks/useMembers';
import { useNamesShared } from '../../hooks/useNamesShared';
import type { FoundMessage } from './searchResults';
import type { SearchProfile } from './useMessageSearch';

/** What the results say of the people in them: the last that says anything counts. */
export const profilesOf = (items: readonly FoundMessage[]): ReadonlyMap<string, SearchProfile> => {
  const profiles = new Map<string, SearchProfile>();
  items.forEach(({ context }) =>
    Object.entries(context.profile_info).forEach(([userId, told]) => {
      const known = profiles.get(userId);
      profiles.set(userId, {
        displayname: told?.displayname || known?.displayname,
        avatar_url: told?.avatar_url || known?.avatar_url,
      });
    })
  );
  return profiles;
};

/** Who wrote the results of a room, as its members, and whose name does not tell who they are. */
export const useSenders = (
  roomId: string,
  items: readonly FoundMessage[],
  profiles: ReadonlyMap<string, SearchProfile>
): { memberOf: (userId: string) => Member | undefined; shared: (userId: string) => boolean } => {
  const senders = useMemo(() => [...new Set(items.map(({ event }) => event.sender))], [items]);
  const memberOf = useMembersOf(roomId, senders);
  const known = useMembersKnown(roomId);
  // The member list compares its own. A stranger is compared with everybody
  // here whose name shows as it is now, which can tell of a member too that
  // their name is not theirs alone.
  const strangers = known && senders.some((userId) => !memberOf(userId));
  const compared = strangers
    ? senders.flatMap((userId) => {
        const member = memberOf(userId);
        if (member && member.membership !== 'joined') return [];
        return [{ userId, displayName: member?.displayName ?? profiles.get(userId)?.displayname }];
      })
    : [];
  const alike = useNamesShared(compared, roomId);
  return {
    memberOf,
    shared: (userId) => senderNameShared(memberOf(userId)) || (strangers && alike.has(userId)),
  };
};
