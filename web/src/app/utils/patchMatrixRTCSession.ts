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

const sessionProto = MatrixRTCSession.prototype as PatchedMatrixRTCSessionProto;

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
      const response = await (this as MatrixRTCSession).client.sendEvent(
        (this as MatrixRTCSession).roomSubset.roomId,
        EventType.RTCNotification,
        content
      );
      return { response, content };
    };

    sendNotificationEvent()
      .then((notification) => {
        const newResult = { ...notification.response, ...notification.content };
        (this as MatrixRTCSession).emit(
          MatrixRTCSessionEvent.DidSendCallNotification,
          newResult
        );
      })
      .catch((err: unknown) => {
        if (Array.isArray(err)) {
          const [legacyError, errorNew] = err;
          (this as MatrixRTCSession).logger.error(
            'Failed to send call notification',
            legacyError,
            errorNew
          );
        } else {
          (this as MatrixRTCSession).logger.error(
            'Failed to send call notification',
            err
          );
        }
      });
  };

  sessionProto.__diracPatchedSendCallNotify = true;
}
