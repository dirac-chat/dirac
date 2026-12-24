import type { Notification } from '../../backend/protocol.gen';
import { getMxIdLocalPart } from '../utils/matrix';
import { nameInWords } from '../utils/nameInWords';

/** The type of a message told before this device could read it. */
const SEALED = 'm.room.encrypted';

export const isSealed = (notification: Notification) => notification.type === SEALED;

/**
 * What a notification says under the chat's name: what the message says,
 * after its sender where that is not the chat's name already, or only who
 * sent it with Show Message Content off. The desktop app writes the same
 * (`shell_notifications.rs`).
 */
export const notificationBody = (
  { sender, senderName, text }: Notification,
  direct: boolean,
  content: boolean
): string => {
  const name = senderName?.trim() ? senderName : getMxIdLocalPart(sender) ?? sender;
  if (!content) return `New inbox notification from ${nameInWords(name)}`;
  return direct ? text : `${nameInWords(name)}: ${text}`;
};
