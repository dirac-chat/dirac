import type {
  Deliverable,
  Notification,
  ReadElsewhere,
  RoomSummary,
} from '../../backend/protocol.gen';
import type { NotificationPicture } from '../utils/media/avatarNotification';
import { isSealed, notificationBody } from './body';
import type { NotificationDeliveryLedger, NotificationDeliveryRecord } from './delivery';
import type { Deliver } from './tabClaims';

/** A message's notification on the screen, as far as the page is the one to change it. */
export type ShownMessage = {
  /** Says something else of the same message. */
  say?: (body: string) => void;
  close?: () => void;
};

/** What is told within this long of a ring has that one. */
const RING_MS = 1000;

export type MessageNoticesIO = {
  room: (roomId: string) => RoomSummary | undefined;
  /** What this device is to do with the account's news now. */
  wants: () => { show: boolean; sound: boolean; content: boolean };
  /** Whether the person sees the room, or the page of notifications, at this moment. */
  inFront: (roomId: string) => boolean;
  /** Whether the account ignores them by now, wherever that was chosen. */
  ignores: (sender: string) => boolean;
  /** What may still be told of the message; null if it was read or deleted meanwhile. */
  canDeliver: (roomId: string, eventId: string) => Promise<Deliverable | null>;
  picture: (room: RoomSummary) => Promise<NotificationPicture>;
  /** Shows the message; undefined if nothing could be shown. */
  show: (
    notification: Notification,
    room: RoomSummary,
    body: string,
    picture: NotificationPicture
  ) => Promise<ShownMessage | undefined>;
  play: () => Promise<boolean>;
  /** Lets one tab of the browser tell a message. */
  claim: (eventId: string, deliver: Deliver) => Promise<void>;
  ledger: Pick<
    NotificationDeliveryLedger,
    'hasDesktopDelivered' | 'hasSoundDelivered' | 'markDesktopDelivered' | 'markSoundDelivered'
  >;
};

type OnScreen = {
  roomId: string;
  eventId: string;
  room: RoomSummary | undefined;
  shown: ShownMessage;
  /** What it tells of; not known of one left by a page before this one. */
  said?: Notification;
};

/**
 * Tells the messages of one account: once each, unless the person sees them,
 * and with one notification on the screen at a time, which goes again when
 * its message is read or deleted anywhere.
 */
export const messageNotices = (io: MessageNoticesIO) => {
  /** What was last heard of each message on its way to the screen. */
  const underWay = new Map<string, Notification>();
  /** Told of rooms that the list has not brought yet, or that wait to be joined. */
  const waiting = new Map<string, Notification>();
  let onScreen: OnScreen | undefined;
  /** Counts what was heard of messages read or lost. */
  let readings = 0;
  let ring: { at: number; played: Promise<boolean> } | undefined;
  let stopped = false;

  const bodyOf = (notification: Notification, room: RoomSummary, content = io.wants().content) =>
    notificationBody(notification, room.isDirect, content);

  const takeAway = () => {
    const taken = onScreen;
    onScreen = undefined;
    taken?.shown.close?.();
  };

  let looking = false;
  let lookAgain = false;
  /** Takes the notification away if its message is no news any more. */
  const look = async () => {
    lookAgain = looking;
    if (looking || !onScreen) return;
    looking = true;
    const asked = onScreen;
    const still = await io.canDeliver(asked.roomId, asked.eventId).catch(() => undefined);
    if (still === null && onScreen === asked) takeAway();
    looking = false;
    if (lookAgain) look();
  };

  /** Its text can come after the message was told without it. */
  const readable = (notification: Notification) => {
    if (onScreen?.eventId !== notification.eventId) return;
    const { said, room, shown } = onScreen;
    if (!said || !room || !isSealed(said) || isSealed(notification)) return;
    onScreen.said = notification;
    shown.say?.(bodyOf(notification, room));
  };

  /** Messages that come together ring once, and share whether that was heard. */
  const ringOnce = (): Promise<boolean> => {
    const at = performance.now();
    if (!ring || at - ring.at >= RING_MS) ring = { at, played: io.play() };
    return ring.played;
  };

  const deliver = async (
    eventId: string,
    previous: NotificationDeliveryRecord,
    confirm: (channel: keyof NotificationDeliveryRecord, at: number) => void
  ): Promise<true | void> => {
    const first = underWay.get(eventId);
    if (stopped || !first) return undefined;
    const { roomId } = first;
    const wants = io.wants();
    const toShow =
      wants.show && !previous.desktopDeliveredAt && !io.ledger.hasDesktopDelivered(eventId);
    const toPlay =
      wants.sound && !previous.soundDeliveredAt && !io.ledger.hasSoundDelivered(eventId);
    const known = io.room(roomId);
    if (!known || io.inFront(roomId) || !(toShow || toPlay)) return true;

    const picture = toShow ? await io.picture(known) : undefined;
    const heard = readings;
    // Asked last: it may have been read while the tabs agreed and the picture came.
    const may = await io.canDeliver(roomId, eventId).catch((): Deliverable => ({}));
    const room = io.room(roomId);
    if (stopped) return undefined;
    if (!may || !room || io.inFront(roomId) || io.ignores(first.sender)) return true;

    const show = async (): Promise<boolean> => {
      if (!picture) return true;
      const said = underWay.get(eventId) ?? first;
      const shown = await io.show(said, room, bodyOf(said, room), picture);
      if (!shown) return false;
      const now = Date.now();
      io.ledger.markDesktopDelivered(eventId, now);
      confirm('desktopDeliveredAt', now);
      takeAway();
      onScreen = { roomId, eventId, room, shown, said };
      if (stopped) takeAway();
      else readable(underWay.get(eventId) ?? said);
      // Read while the browser was showing it.
      if (heard !== readings || io.room(roomId) !== room) look();
      return true;
    };
    const play = async (): Promise<boolean> => {
      if (!toPlay || !(may.ordinarySound ?? first.sound)) return true;
      if (!(await ringOnce())) return false;
      const now = Date.now();
      io.ledger.markSoundDelivered(eventId, now);
      confirm('soundDeliveredAt', now);
      return true;
    };
    const done = await Promise.all([show(), play()]);
    // What this tab was refused is left to another one.
    return done.every(Boolean) ? true : undefined;
  };

  const hear = (notification: Notification) => {
    const { eventId, roomId, type } = notification;
    // An invitation a push brought: the room list tells of those.
    if (type === 'm.room.member') return;
    if (underWay.has(eventId)) {
      underWay.set(eventId, notification);
      readable(notification);
      return;
    }
    if (onScreen?.eventId === eventId) {
      readable(notification);
      return;
    }
    const room = io.room(roomId);
    if (!room || room.membership === 'invited') {
      waiting.set(eventId, notification);
      return;
    }
    if (room.membership !== 'joined' || room.isSpace) return;
    underWay.set(eventId, notification);
    io.claim(eventId, (previous, confirm) => deliver(eventId, previous, confirm))
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('could not tell a message', error);
      })
      .finally(() => underWay.delete(eventId));
  };

  return {
    hear,

    /** The room list changed: a room may have come, been read, or be gone. */
    roomsChanged() {
      [...waiting.values()].forEach((notification) => {
        const room = io.room(notification.roomId);
        if (!room || room.membership === 'invited') return;
        waiting.delete(notification.eventId);
        hear(notification);
      });
      if (!onScreen) return;
      const room = io.room(onScreen.roomId);
      if (room === onScreen.room) return;
      onScreen.room = room;
      if (room?.membership === 'joined') look();
      else takeAway();
    },

    /** What the account read, or lost, on another device. */
    readElsewhere({ roomId, eventId, unreadRooms, through }: ReadElsewhere) {
      readings += 1;
      if (!onScreen || (roomId && roomId !== onScreen.roomId)) return;
      if (eventId) {
        if (eventId === onScreen.eventId) takeAway();
        return;
      }
      const seq = onScreen.said?.seq;
      const toldSince = seq !== undefined && through !== undefined && seq > through;
      if (toldSince || (!roomId && unreadRooms?.includes(onScreen.roomId))) return;
      takeAway();
    },

    /** The switches changed: what they no longer allow goes from the screen. */
    settingsChanged() {
      const { show, content } = io.wants();
      if (!onScreen || (show && content)) return;
      const { said, room, shown } = onScreen;
      if (show && said && room) shown.say?.(bodyOf(said, room, false));
      else takeAway();
    },

    /** Takes over one that a page before this left on the screen. */
    adopt(roomId: string, eventId: string, shown: ShownMessage) {
      if (onScreen || stopped) {
        shown.close?.();
        return;
      }
      onScreen = { roomId, eventId, room: io.room(roomId), shown };
      look();
    },

    /** The account is gone from the page, and its notification with it. */
    stop() {
      stopped = true;
      takeAway();
    },
  };
};
