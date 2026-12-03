import type { RoomCall } from '../../../backend/protocol.gen';

/** One membership in a call, as the call bar lists it. */
export type CallEntry = { key: string; userId: string };

/**
 * The call bar's entries: one per membership, the one who joined first
 * first, so that someone in the call on two devices counts and shows twice,
 * as each device is a membership of its own.
 */
export const callEntries = (call: RoomCall | undefined): CallEntry[] =>
  (call?.members ?? []).map((member) => ({
    key: `${member.userId}|${member.deviceId}`,
    userId: member.userId,
  }));

/**
 * The entries shown as speaking. Element Call tells who speaks by user, not
 * by device, so an account in the call on two devices or more shows on
 * neither as speaking: the outline would light every one of its devices.
 */
export const speakingKeys = (entries: CallEntry[], speakers: Set<string>): Set<string> => {
  const devices = new Map<string, number>();
  entries.forEach(({ userId }) => devices.set(userId, (devices.get(userId) ?? 0) + 1));
  return new Set(
    entries
      .filter(({ userId }) => speakers.has(userId) && devices.get(userId) === 1)
      .map(({ key }) => key)
  );
};
