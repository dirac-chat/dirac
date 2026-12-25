import type { AccountDestination } from './accountSwitch';

/** A tap on one of the Android or the iOS app's notifications. */
export type NotificationTap = {
  account: string;
  /** A room's notification, the call that goes on in a room, the account's invitations, its verification request, or its group. */
  opens: 'room' | 'call' | 'invites' | 'verification' | 'account';
  roomId?: string;
  eventId?: string;
};

/** Where a notification of a room leads: to its message, while that is known. */
export const notifiedPlace = (roomId: string, eventId: string | undefined): AccountDestination =>
  eventId ? { kind: 'message', roomId, eventId } : { kind: 'room', roomId };

/**
 * Where a tap opens: the message in its room or thread, the invitations, or Home. A
 * verification request opens over whatever its account shows
 * (`useOpenVerification`).
 */
export const tapDestination = (tap: NotificationTap): AccountDestination => {
  if (tap.opens === 'invites') return { kind: 'invites' };
  if (tap.opens === 'room' && tap.roomId) return notifiedPlace(tap.roomId, tap.eventId);
  if (tap.opens === 'call' && tap.roomId) return { kind: 'room', roomId: tap.roomId };
  return { kind: 'home' };
};
