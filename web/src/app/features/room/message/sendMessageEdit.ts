import {
  EventStatus,
  IContent,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
} from 'matrix-js-sdk';
import { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';
import { prepareMessageEditUsage } from '../../../plugins/emoji-usage-store';

// Transaction IDs survive the local-echo -> server-ID transition. Include the
// sender because transaction IDs are only unique within a sending client.
export const getMessageEditKey = (event: MatrixEvent): string => {
  const txnId = event.getTxnId() ?? event.getUnsigned().transaction_id;
  return txnId ? `txn:${event.getSender()}:${txnId}` : `event:${event.getId()}`;
};

export const waitForMessageEditTarget = (
  event: MatrixEvent,
  signal: AbortSignal
): Promise<string> =>
  new Promise((resolve, reject) => {
    // These callbacks share cleanup and are only invoked after setup completes.
    /* eslint-disable no-use-before-define */
    const cleanup = () => {
      clearTimeout(timeout);
      event.removeListener(MatrixEventEvent.LocalEventIdReplaced, check);
      event.removeListener(MatrixEventEvent.Status, check);
      signal.removeEventListener('abort', abort);
    };
    /* eslint-enable no-use-before-define */
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const abort = () => fail(new Error('Edit cancelled'));
    const check = () => {
      if (signal.aborted) {
        abort();
        return;
      }
      if (event.status === EventStatus.NOT_SENT || event.status === EventStatus.CANCELLED) {
        fail(new Error('The original message has not been sent'));
        return;
      }
      const eventId = event.getId();
      if (eventId && !eventId.startsWith('~')) {
        cleanup();
        resolve(eventId);
      }
    };
    const timeout = setTimeout(
      () => fail(new Error('Still waiting for the original message')),
      30000
    );
    event.on(MatrixEventEvent.LocalEventIdReplaced, check);
    event.on(MatrixEventEvent.Status, check);
    signal.addEventListener('abort', abort);
    check();
  });

export const sendMessageEdit = async (
  mx: MatrixClient,
  room: Room,
  event: MatrixEvent,
  content: IContent,
  signal: AbortSignal
) => {
  // Never send a relation to a temporary ID. Apart from the server rejecting
  // it, the SDK's pending-relation path requires detached pending events, while
  // our timeline uses chronological pending events.
  const eventId = await waitForMessageEditTarget(event, signal);
  if (signal.aborted) throw new Error('Edit cancelled');
  const txnId = mx.makeTxnId();
  prepareMessageEditUsage(mx, txnId, event.getContent());
  try {
    return await mx.sendMessage(
      room.roomId,
      {
        ...content,
        'm.relates_to': { ...content['m.relates_to'], event_id: eventId },
      } as RoomMessageEventContent,
      txnId
    );
  } catch (error) {
    // Failed replacement echoes have no standalone retry UI. Remove the echo
    // so it cannot masquerade as a successful edit or make a retry a no-op.
    const pendingEvent = room.findEventById(`~${room.roomId}:${txnId}`);
    if (pendingEvent?.status === EventStatus.NOT_SENT) {
      try {
        mx.cancelPendingEvent(pendingEvent);
      } catch (cancelError) {
        console.error('[MessageEditor] Failed to discard failed edit echo:', cancelError);
      }
    }
    throw error;
  }
};
