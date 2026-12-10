import type { UserRooms } from '../../../../backend/protocol.gen';

export type SenderRooms = Pick<UserRooms, 'shared' | 'bannedIn'>;

export type FiledInvites<T> = {
  known: T[];
  unknown: T[];
  spam: T[];
  /** Invites whose sender is not looked up yet: shown once they are. */
  pending: T[];
};

/**
 * Files each invite on its own: one whose sender is not looked up yet waits
 * in `pending`, and every other one goes to its list at once. A new invite
 * from a new sender therefore never takes the filed ones off the screen, and
 * no invite moves between lists while its sender is looked up.
 */
export const fileInvites = <T extends { senderId: string }>(
  invites: readonly T[],
  senders: ReadonlyMap<string, SenderRooms>,
  isSpam: (invite: T) => boolean,
  /** The sender of an invite that names none: never looked up. */
  noSender = 'Unknown'
): FiledInvites<T> => {
  const filed: FiledInvites<T> = { known: [], unknown: [], spam: [], pending: [] };
  invites.forEach((invite) => {
    const met = senders.get(invite.senderId);
    if (isSpam(invite) || (met && met.bannedIn.length > 0)) filed.spam.push(invite);
    else if (!met && invite.senderId !== noSender) filed.pending.push(invite);
    else if (!met || met.shared.length === 0) filed.unknown.push(invite);
    else filed.known.push(invite);
  });
  return filed;
};

/**
 * The senders looked up now, and for a sender of `wanted` whose lookup has
 * nothing at the moment (a stream opened again), what it last said: a filed
 * invite stays filed.
 */
export const withLastLooked = (
  looked: ReadonlyMap<string, SenderRooms>,
  last: ReadonlyMap<string, SenderRooms>,
  wanted: readonly string[]
): Map<string, SenderRooms> => {
  const senders = new Map(looked);
  wanted.forEach((senderId) => {
    const kept = last.get(senderId);
    if (!senders.has(senderId) && kept) senders.set(senderId, kept);
  });
  return senders;
};
