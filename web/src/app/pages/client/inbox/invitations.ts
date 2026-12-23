import type { RoomSummary } from '../../../../backend/protocol.gen';
import { userIdName } from '../../../hooks/useMembers';
import type { FiledInvites } from './inviteFiling';

export type Invitation = {
  roomId: string;
  room: RoomSummary;
  /** The address of who sent it; `NOBODY` where the invitation does not say. */
  senderId: string;
  /** Their name, which they choose themselves. */
  sender?: string;
};

/** Stands for the sender of an invitation that names none. */
export const NOBODY = 'Unknown';

/** The account's invitations, the newest first. */
export const invitationsIn = (rooms: readonly RoomSummary[]): Invitation[] =>
  rooms
    .filter((room) => room.membership === 'invited')
    .map((room) => ({
      roomId: room.roomId,
      room,
      senderId: room.inviter?.userId ?? NOBODY,
      sender: room.inviter && (room.inviter.displayName || userIdName(room.inviter.userId)),
    }))
    .sort((a, b) => (b.room.latest?.ts ?? 0) - (a.room.latest?.ts ?? 0));

/** Whether a bad word stands anywhere in what the sender chose to show. */
export const saysBadWords = (
  { room, sender, senderId }: Invitation,
  isBad: (words: string) => boolean
): boolean =>
  [room.name, room.topic, room.inviteReason, sender, senderId].some(
    (words) => words !== undefined && isBad(words)
  );

/** The groups an invitation can be filed in. */
export type InviteGroup = 'known' | 'unknown' | 'spam';
const GROUPS: readonly InviteGroup[] = ['known', 'unknown', 'spam'];

export type Filed = ReadonlyMap<string, InviteGroup>;

/** The group of each invitation that has one. */
export const groupsOf = (filed: FiledInvites<Invitation>): Filed =>
  new Map(GROUPS.flatMap((group) => filed[group].map(({ roomId }) => [roomId, group] as const)));

/**
 * Keeps every invitation in the group it was first filed in, for as long as
 * someone looks: accepting one from a stranger would otherwise move the
 * stranger's others, since there is a room to share now.
 */
export const keepGroups = (
  filed: FiledInvites<Invitation>,
  before: Filed
): FiledInvites<Invitation> => {
  const groups = groupsOf(filed);
  const next: FiledInvites<Invitation> = { known: [], unknown: [], spam: [], pending: [] };
  const all = [...filed.known, ...filed.unknown, ...filed.spam, ...filed.pending].sort(
    (a, b) => (b.room.latest?.ts ?? 0) - (a.room.latest?.ts ?? 0)
  );
  all.forEach((one) =>
    next[before.get(one.roomId) ?? groups.get(one.roomId) ?? 'pending'].push(one)
  );
  return next;
};

export const sameFiled = (a: Filed, b: Filed): boolean =>
  a.size === b.size && Array.from(a).every(([roomId, group]) => b.get(roomId) === group);
