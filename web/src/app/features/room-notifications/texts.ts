import type { Level } from '../preferences/store';

/*
 * What each choice of the notifications does, in one place. The names of the
 * choices are in `preferences/levels.ts`.
 */

/** What stands beside the menu of a room, and under each option on the page of its settings. */
type RoomTexts = {
  mute: {
    /** On a device that keeps to itself what is set for its rooms. */
    here: string;
    synced: string;
  };
  regular: Record<Level | 'usual', string>;
  special: Record<Level | 'usual', string>;
  atRoom: string;
};

const SPECIAL: RoomTexts['special'] = {
  usual: 'Use your separate settings for mentions, your name, and keywords.',
  sound: 'Get a notification with sound, even in threads.',
  silent: 'See a notification without sound, even in threads.',
  mark: 'See a red count without an alert.',
  off: 'No alert or count, even if other messages notify you.',
};
const AT_ROOM = 'When off, @room is just text. The message can still notify you.';

export const TEXTS: Record<'room' | 'direct', RoomTexts> = {
  room: {
    mute: {
      here: 'No alerts or unread marks here. Unmuting also lifts any mute on your account.',
      synced: 'No alerts or unread marks. Changes here can affect your other Matrix apps.',
    },
    regular: {
      usual: 'Follow your default for rooms.',
      sound: 'Get a notification with sound and a red unread count.',
      silent: 'Get a quiet notification and an unread count.',
      mark: 'See a dot in the sidebar without an alert or count.',
      off: 'No alert or sidebar dot. The chat name still turns bold.',
    },
    special: SPECIAL,
    atRoom: AT_ROOM,
  },
  direct: {
    mute: {
      here: 'No alerts or unread marks. Calls won’t ring here. Unmuting can affect other apps.',
      synced: 'No alerts or unread marks. Calls won’t ring. Changes here can affect other apps.',
    },
    regular: {
      usual: 'Follow your default for direct messages.',
      sound: 'Get a notification with sound and a red unread count.',
      silent: 'See a notification without sound. The count still turns red.',
      mark: 'See a dot in the sidebar without an alert or count.',
      off: 'No alert or sidebar dot. The chat name still turns bold.',
    },
    special: SPECIAL,
    atRoom: AT_ROOM,
  },
};

/** In Settings > Notifications, a line for each level under the table: for every kind of message and chat. */
export const TABLE: Record<Level, string> = {
  sound: 'Get a notification with sound and a red unread count.',
  silent: 'Get a notification without sound. Unread messages still count.',
  mark: 'No alert. Mentions, your name, and keywords get a red count. Other messages get a dot.',
  off: 'No alert or count. The chat name still turns bold.',
};

/** On the row "Notifications" of a room's menu, where only mentions or @room are set apart there. */
export const CHANGED = 'Custom';
