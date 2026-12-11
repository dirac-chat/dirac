import type { AccountDestination } from './accountSwitch';

/** A tap on one of the Android app's notifications. */
export type NotificationTap = {
  account: string;
  /** A room's notification, the account's invitations, its verification request, or its group. */
  opens: 'room' | 'invites' | 'verification' | 'account';
  roomId?: string;
  eventId?: string;
};

/**
 * Where a tap opens: the room at the event, the invitations, or Home. A
 * verification request opens over whatever its account shows
 * (`useOpenVerification`).
 */
export const tapDestination = (tap: NotificationTap): AccountDestination => {
  if (tap.opens === 'invites') return { kind: 'invites' };
  if (tap.opens === 'room' && tap.roomId) {
    return { kind: 'room', roomId: tap.roomId, eventId: tap.eventId };
  }
  return { kind: 'home' };
};
