import { Focus } from '../../../backend/protocol.gen';
import { useAccount, useStreamStatus, useStreamValue } from '../../../backend/hooks';

export type EventReadersState = {
  /** Everyone who has read the event or anything after it, the account included. */
  userIds: string[];
  /** The backend could not say, and has said nothing yet. */
  failed: boolean;
};

/**
 * Who has read an event, as the backend follows it in the timeline the event
 * belongs to. The backend stops following when the list closes.
 */
export const useEventReaders = (
  roomId: string,
  eventId: string,
  focus: Focus
): EventReadersState => {
  const account = useAccount();
  const params = { roomId, eventId, focus };
  const userIds = useStreamValue('readers', params, account);
  const status = useStreamStatus('readers', params, account);
  return { userIds: userIds ?? [], failed: userIds === undefined && status === 'ended' };
};
