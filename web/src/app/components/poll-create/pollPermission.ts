import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';

/** The unstable MSC3381 type used for a plaintext poll. */
export const POLL_START_TYPE = 'org.matrix.msc3381.poll.start';

/** Whether the room permits the event type a new poll uses on the wire. */
export const useCanStartPoll = (roomId: string): boolean => {
  const details = useRoomDetails(roomId);
  return useOwnPermissions(details).event(
    details?.summary.encrypted ? 'm.room.encrypted' : POLL_START_TYPE
  );
};

export const POLL_REFUSED = 'You are not allowed to start a poll in this room.';
