import type { Notification, RoomSummary } from '../../backend/protocol.gen';
import { getMxIdLocalPart } from '../utils/matrix';

/** The type of a message told before this device could read it. */
const SEALED = 'm.room.encrypted';

export const isSealed = (notification: Notification) => notification.type === SEALED;

// A notification is plain text: line breaks and other controls, and the
// characters that turn the direction of the text, would reach past the name.
// eslint-disable-next-line no-control-regex
const NOT_OF_A_NAME = /[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;
/** Characters of which none is seen by itself. */
const UNSEEN = /[\p{C}\p{Z}\u115f\u1160\u2800\u3164\uffa0]/gu;

/** A name as it stands in a line of plain text; none when nothing of it is seen. */
const plainName = (name = ''): string | undefined =>
  name.replace(UNSEEN, '') ? name.replace(NOT_OF_A_NAME, ' ').trim() : undefined;

/** Whether the chat's name says already who wrote: a direct chat of two people. */
export const saysSender = (
  room: Pick<RoomSummary, 'isDirect' | 'directTargets' | 'joinedCount'>
): boolean => room.isDirect && room.directTargets.length < 2 && room.joinedCount <= 2;

/**
 * What a notification says under the chat's name: what the message says,
 * after its sender where that is not the chat's name already, or only who
 * sent it with Show Message Content off. The desktop app writes its own
 * (`shell_notifications.rs`).
 */
export const notificationBody = (
  { sender, senderName, text }: Notification,
  direct: boolean,
  content: boolean
): string => {
  const name = plainName(senderName) ?? plainName(getMxIdLocalPart(sender)) ?? sender;
  if (!content) return `New inbox notification from ${name}`;
  return direct ? text : `${name}: ${text}`;
};
