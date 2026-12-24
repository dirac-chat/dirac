import { useCallback, useMemo } from 'react';
import {
  useAccount,
  useStreamItem,
  useStreamItems,
  useStreamItemsByKey,
  useStreamLookup,
  useStreamStatus,
} from '../../backend/hooks';
import { Member, UserRef } from '../../backend/protocol.gen';
import { getMxIdLocalPart } from '../utils/matrix';

/** What a user is called where no display name is known. */
export const userIdName = (userId: string): string => getMxIdLocalPart(userId) ?? userId;

/** The name to show for a member, or for a user the room does not know. */
export const memberName = (member: Member | UserRef | undefined, userId: string): string =>
  member?.displayName || userIdName(userId);

/**
 * The name to show for who sent an event. A member's own name can change
 * before the event's sender profile does; of someone who is not in the room
 * any more the profile still has the name.
 */
export const senderNameOf = (
  member: Member | undefined,
  profile: UserRef | undefined,
  userId: string
): string => memberName(member?.membership === 'joined' ? member : profile ?? member, userId);

/**
 * Whether the name of who sent an event does not tell who it is, so that the
 * user ID belongs beside it. `profile` is what the event says of it, which
 * counts where the name does come from there (`senderNameOf`).
 */
export const senderNameShared = (member: Member | undefined, profile?: boolean): boolean =>
  member?.membership === 'joined' ? member.nameAmbiguous : !!profile;

/**
 * A name where nothing can stand beside it, as in a sentence, a tooltip or a
 * notification: with the user ID after it where the name does not tell who it
 * is. The backend writes the same in notifications (`name_apart`).
 */
export const nameWithId = (name: string, userId: string, shared: boolean): string =>
  shared ? `${name} (${userId})` : name;

/** A member's name as `nameWithId` has it. */
export const memberNameWithId = (member: Member | undefined, userId: string): string =>
  nameWithId(memberName(member, userId), userId, !!member?.nameAmbiguous);

/** One member of a room, re-rendering when they change. */
export const useMember = (roomId: string, userId: string): Member | undefined =>
  useStreamItem('members', { roomId }, useAccount(), userId);

/** Every member of a room. Re-renders on every membership or profile change. */
export const useMembers = (roomId: string): ReadonlyArray<Member> =>
  useStreamItems('members', { roomId }, useAccount());

/**
 * Whether the members this device has of a room are here. Before that, and
 * where they could not be read, nobody can be told from someone who is not in
 * the room.
 */
export const useMembersKnown = (roomId: string): boolean => {
  const status = useStreamStatus('members', { roomId }, useAccount());
  return status === 'ready' || status === 'refreshing';
};

/**
 * Looks members of a room up by user ID. The function keeps its identity and
 * does not re-render the component when a member changes, so use it for
 * names read while rendering something else.
 */
export const useMemberLookup = (roomId: string): ((userId: string) => Member | undefined) =>
  useStreamLookup('members', { roomId }, useAccount());

/**
 * Looks some members of a room up by user ID, re-rendering when one of them
 * changes or arrives: for what shows nothing but those members, such as the
 * people who read a message. The member list can arrive after the timeline,
 * and a lookup that does not re-render would keep showing them without a
 * picture.
 */
export const useMembersOf = (
  roomId: string,
  userIds: ReadonlyArray<string>
): ((userId: string) => Member | undefined) => {
  const members = useStreamItemsByKey('members', { roomId }, useAccount(), userIds);
  return useMemo(() => {
    const byId = new Map<string, Member>();
    members.forEach((member) => {
      if (member) byId.set(member.userId, member);
    });
    return (userId: string) => byId.get(userId);
  }, [members]);
};

/** Names of the members of a room as a sentence has them (`memberNameWithId`). */
export const useMemberNames = (roomId: string): ((userId: string) => string) => {
  const lookup = useMemberLookup(roomId);
  return useCallback((userId: string) => memberNameWithId(lookup(userId), userId), [lookup]);
};
