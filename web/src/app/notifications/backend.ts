import { Notification } from '../../backend/protocol.gen';
import { getMxIdLocalPart } from '../utils/matrix';
import { classifyNotificationEvent } from './classifier';
import { getNotificationTraits } from './matrix';
import { EventNotificationOutcome, NotificationSettings, NotificationTarget } from './types';

// What can be worth a notification at all: something a person wrote.
const NOTIFYING_TYPES = new Set([
  'm.room.message',
  'm.sticker',
  'm.poll.start',
  'org.matrix.msc3381.poll.start',
]);

type Relation = {
  rel_type?: string;
  is_falling_back?: boolean;
};

export type BackendNotificationContext = {
  myUserId: string;
  /** The name the account goes by, to find it written out in a message. */
  displayName?: string;
  settings: NotificationSettings;
  /** The kind of room the event is from. */
  target: NotificationTarget;
};

/**
 * What the user's own notification settings make of an event the backend
 * reported. The backend goes by the homeserver's push rules, which only say
 * that an event may be worth telling about; `undefined` means it is not.
 */
export const classifyBackendNotification = (
  notification: Pick<Notification, 'roomId' | 'sender' | 'type' | 'content'>,
  context: BackendNotificationContext
): EventNotificationOutcome | undefined => {
  const { myUserId, displayName, settings, target } = context;
  if (notification.sender === myUserId) return undefined;
  if (!NOTIFYING_TYPES.has(notification.type)) return undefined;

  const { content } = notification;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return undefined;
  const fields = content as Record<string, unknown>;

  const relation = fields['m.relates_to'] as Relation | undefined;
  const relationType = relation?.rel_type;
  if (relationType === 'm.annotation' || relationType === 'm.reference') return undefined;
  // A reply in a thread belongs to the thread, not to the room.
  if (relationType === 'm.thread' && relation?.is_falling_back === true) return undefined;

  const isEdit = relationType === 'm.replace';
  if (isEdit) {
    const replacement = fields['m.new_content'];
    if (
      notification.type !== 'm.room.message' ||
      typeof replacement !== 'object' ||
      replacement === null ||
      Array.isArray(replacement)
    ) {
      return undefined;
    }
  }

  const traits = getNotificationTraits({
    content: fields,
    myUserId,
    displayName,
    username: getMxIdLocalPart(myUserId),
    keywords: settings.keywords,
    keywordMatchMode: settings.keywordMatchMode,
    isRegularMessage: true,
    isEdit,
  });
  return classifyNotificationEvent(settings, notification.roomId, target, traits);
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** How much of a head start the tab the user is looking at gets. */
const FOCUS_HEAD_START_MS = 250;
/** How long a tab keeps an event to itself: longer than any tab takes to ask. */
const CLAIM_MS = 5000;

/**
 * Lets one tab out of the tabs the app is open in handle an event. Every tab
 * hears about every event; the tab in front asks first, so it is the one to
 * decide, and the others find the event taken. Resolves to whether this tab
 * is the one.
 */
export const claimNotification = async (
  eventId: string,
  focused: () => boolean = () => document.hasFocus()
): Promise<boolean> => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  // A single tab, or a browser that cannot coordinate tabs: the system
  // notification's tag keeps a second one from piling up.
  if (!locks) return true;

  if (!focused()) await pause(FOCUS_HEAD_START_MS);
  return new Promise<boolean>((resolve) => {
    locks
      .request(`dirac-notification:${eventId}`, { ifAvailable: true }, async (lock) => {
        resolve(lock !== null);
        if (lock) await pause(CLAIM_MS);
      })
      .catch(() => resolve(true));
  });
};
