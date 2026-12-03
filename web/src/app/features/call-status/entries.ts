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
