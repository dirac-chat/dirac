import {
  type Capability,
  EventDirection,
  MatrixCapabilities,
  WidgetEventCapability,
} from 'matrix-widget-api';
import { EventType } from 'matrix-js-sdk';

/**
 * Capabilities granted to the embedded Element Call widget. Mirrors exactly what
 * Element Call 0.26 requests in `src/widget.ts` (`initializeWidget` with the default
 * `m.call` application), scoped to the call room and our own user/device.
 */
export function getCallCapabilities(
  roomId: string,
  userId: string,
  deviceId: string
): Set<Capability> {
  const capabilities: Set<Capability> = new Set();

  capabilities.add(MatrixCapabilities.AlwaysOnScreen);
  capabilities.add(MatrixCapabilities.MSC4039DownloadFile);
  capabilities.add(MatrixCapabilities.MSC4157SendDelayedEvent);
  capabilities.add(MatrixCapabilities.MSC4157UpdateDelayedEvent);
  capabilities.add(MatrixCapabilities.MSC4407SendStickyEvent);
  capabilities.add(MatrixCapabilities.MSC4407ReceiveStickyEvent);
  capabilities.add(MatrixCapabilities.MSC4515RtcTransports);
  capabilities.add(`org.matrix.msc2762.timeline:${roomId}`);

  [
    EventType.RoomCreate,
    EventType.RoomName,
    EventType.RoomMember,
    EventType.RoomEncryption,
    EventType.GroupCallMemberPrefix,
  ].forEach((type) => {
    capabilities.add(WidgetEventCapability.forStateEvent(EventDirection.Receive, type).raw);
  });

  [
    // Legacy call membership
    userId,
    // Session membership (MSC4143), and the variant without the leading underscore for
    // room versions whose auth rules allow it
    `_${userId}_${deviceId}_m.call`,
    `${userId}_${deviceId}_m.call`,
  ].forEach((stateKey) => {
    capabilities.add(
      WidgetEventCapability.forStateEvent(
        EventDirection.Send,
        EventType.GroupCallMemberPrefix,
        stateKey
      ).raw
    );
  });

  // Ringing / notification of the call (call.notify is a deprecated fallback)
  [EventType.CallNotify, EventType.RTCNotification].forEach((type) => {
    capabilities.add(WidgetEventCapability.forRoomEvent(EventDirection.Send, type).raw);
  });

  [
    'org.matrix.rageshake_request',
    EventType.CallEncryptionKeysPrefix,
    EventType.Reaction,
    EventType.RoomRedaction,
    'io.element.call.reaction',
    EventType.RTCDecline,
    // MSC4143 membership, sent as a sticky event (MSC4354) when the homeserver supports it
    EventType.RTCMembership,
  ].forEach((type) => {
    capabilities.add(WidgetEventCapability.forRoomEvent(EventDirection.Send, type).raw);
    capabilities.add(WidgetEventCapability.forRoomEvent(EventDirection.Receive, type).raw);
  });

  [
    EventType.CallInvite,
    EventType.CallCandidates,
    EventType.CallAnswer,
    EventType.CallHangup,
    EventType.CallReject,
    EventType.CallSelectAnswer,
    EventType.CallNegotiate,
    EventType.CallSDPStreamMetadataChanged,
    EventType.CallSDPStreamMetadataChangedPrefix,
    EventType.CallReplaces,
    EventType.CallEncryptionKeysPrefix,
  ].forEach((type) => {
    capabilities.add(WidgetEventCapability.forToDeviceEvent(EventDirection.Send, type).raw);
    capabilities.add(WidgetEventCapability.forToDeviceEvent(EventDirection.Receive, type).raw);
  });

  return capabilities;
}
