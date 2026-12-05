import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';

/** The unstable MSC3381 type used for a plaintext poll. */
export const POLL_START_TYPE = 'org.matrix.msc3381.poll.start';

/** The stable MSC3381 type, which a change of a poll sent in it goes as. */
export const STABLE_POLL_START_TYPE = 'm.poll.start';

/** Whether the room permits the event type a poll start of `type` uses on the wire. */
export const useCanStartPoll = (roomId: string, type: string = POLL_START_TYPE): boolean => {
  const details = useRoomDetails(roomId);
  return useOwnPermissions(details).event(details?.summary.encrypted ? 'm.room.encrypted' : type);
};

export const POLL_REFUSED = 'You are not allowed to start a poll in this room.';
