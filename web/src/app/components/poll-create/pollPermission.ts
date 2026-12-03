import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';

/**
 * The event type a poll is sent as: MSC3381's unstable name, the one the
 * SDK reads. A room's power levels are checked for this type, not for the
 * stable `m.poll.start`, which nothing here sends.
 */
export const POLL_START_TYPE = 'org.matrix.msc3381.poll.start';

/** Whether the room lets the user start a poll. */
export const useCanStartPoll = (roomId: string): boolean =>
  useOwnPermissions(useRoomDetails(roomId)).event(POLL_START_TYPE);

export const POLL_REFUSED = 'You are not allowed to start a poll in this room.';
