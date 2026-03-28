import { MatrixClient, RoomMember, User, UserEvent, UserEventHandlerMap } from 'matrix-js-sdk';
import { useEffect, useMemo, useState } from 'react';
import { MembershipFilter, MembershipFilterItem } from './useMemberFilter';
import { GetMemberPowerTag, flattenPowerTagMembers, MemberListHeader } from './useMemberPowerTag';
import { MemberSortFn, MemberSortItem } from './useMemberSort';
import { Presence } from './useUserPresence';

const OFFLINE_MEMBER_TAG: MemberListHeader = {
  name: 'Offline',
  count: 0,
};

const isOfflineMember = (mx: MatrixClient, userId: string): boolean => {
  const presence = mx.getUser(userId)?.presence as Presence | undefined;
  return !presence || presence === Presence.Offline;
};

export const useMemberListItems = (
  mx: MatrixClient,
  members: RoomMember[],
  membershipFilter: MembershipFilterItem,
  memberSort: MemberSortItem,
  memberPowerSort: MemberSortFn,
  getPowerTag: GetMemberPowerTag
): Array<MemberListHeader | RoomMember> => {
  const [, setPresenceVersion] = useState(0);

  const memberIds = useMemo(() => new Set(members.map((member) => member.userId)), [members]);

  useEffect(() => {
    const handlePresence: UserEventHandlerMap[UserEvent.Presence] = (_event, user: User) => {
      if (!memberIds.has(user.userId)) return;
      setPresenceVersion((version) => version + 1);
    };

    mx.on(UserEvent.Presence, handlePresence);
    return () => {
      mx.removeListener(UserEvent.Presence, handlePresence);
    };
  }, [mx, memberIds]);

  const powerSortedMembers = Array.from(members).sort(memberPowerSort);

  if (membershipFilter.filterFn !== MembershipFilter.filterJoined) {
    return flattenPowerTagMembers(powerSortedMembers, getPowerTag);
  }

  const onlineMembers: RoomMember[] = [];
  const offlineMembers: RoomMember[] = [];

  powerSortedMembers.forEach((member) => {
    if (isOfflineMember(mx, member.userId)) {
      offlineMembers.push(member);
      return;
    }

    onlineMembers.push(member);
  });

  const listItems = flattenPowerTagMembers(onlineMembers, getPowerTag);
  if (offlineMembers.length === 0) {
    return listItems;
  }

  return [
    ...listItems,
    { ...OFFLINE_MEMBER_TAG, count: offlineMembers.length },
    ...offlineMembers.sort(memberSort.sortFn),
  ];
};
