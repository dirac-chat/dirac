import { EventType, RelationType } from 'matrix-js-sdk/lib/@types/event';
import { ISendEventResponse } from 'matrix-js-sdk/lib/@types/requests';
import {
  IRTCNotificationContent,
  RTCNotificationType,
  RTCCallIntent,
} from 'matrix-js-sdk/lib/matrixrtc/types';
import {
  MatrixRTCSession,
  MatrixRTCSessionEvent,
} from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession';

type PatchedMatrixRTCSessionProto = {
  sendCallNotify?: (
    parentEventId: string,
    notificationType: RTCNotificationType,
    callIntent?: RTCCallIntent
  ) => void;
  __diracPatchedSendCallNotify?: boolean;
};

// Members the patch reaches at runtime that the SDK marks private/protected.
type MatrixRTCSessionInternals = Pick<MatrixRTCSession, 'emit'> & {
  client: {
    sendEvent: (
      roomId: string,
      eventType: EventType,
      content: IRTCNotificationContent
    ) => Promise<ISendEventResponse>;
  };
  roomSubset: { roomId: string };
  logger: { error: (...args: unknown[]) => void };
};

const asInternals = (session: unknown): MatrixRTCSessionInternals =>
  session as MatrixRTCSessionInternals;

const sessionProto = MatrixRTCSession.prototype as unknown as PatchedMatrixRTCSessionProto;

if (!sessionProto.__diracPatchedSendCallNotify && typeof sessionProto.sendCallNotify === 'function') {
  sessionProto.sendCallNotify = function patchedSendCallNotify(
    parentEventId: string,
    notificationType: RTCNotificationType,
    callIntent?: RTCCallIntent
  ) {
    const sendNotificationEvent = async (): Promise<{
      response: ISendEventResponse;
      content: IRTCNotificationContent;
    }> => {
      const content: IRTCNotificationContent = {
        'm.mentions': { user_ids: [], room: true },
        notification_type: notificationType,
        'm.relates_to': {
          event_id: parentEventId,
          rel_type: RelationType.Reference,
        },
        sender_ts: Date.now(),
        lifetime: 30_000,
      };
      if (callIntent) {
        content['m.call.intent'] = callIntent;
      }
      const response = await asInternals(this).client.sendEvent(
        asInternals(this).roomSubset.roomId,
        EventType.RTCNotification,
        content
      );
      return { response, content };
    };

    sendNotificationEvent()
      .then((notification) => {
        const newResult = { ...notification.response, ...notification.content };
        asInternals(this).emit(
          MatrixRTCSessionEvent.DidSendCallNotification,
          newResult
        );
      })
      .catch((err: unknown) => {
        if (Array.isArray(err)) {
          const [legacyError, errorNew] = err;
          asInternals(this).logger.error(
            'Failed to send call notification',
            legacyError,
            errorNew
          );
        } else {
          asInternals(this).logger.error(
            'Failed to send call notification',
            err
          );
        }
      });
  };

  sessionProto.__diracPatchedSendCallNotify = true;
}
