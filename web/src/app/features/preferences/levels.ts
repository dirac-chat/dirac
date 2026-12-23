import { IconSrc, Icons } from 'folds';
import type {
  NotificationTarget,
  RegularNotificationLevel,
  RoomNotificationOverride,
  SpecialNotificationKind,
  SpecialNotificationLevel,
} from '../../notifications/types';
import type { NotifyLevels } from './store';

/** What a message does, from the loudest to nothing. */
export type Level = 'sound' | 'silent' | 'mark' | 'off';

export const LEVELS: { level: Level; name: string; icon: IconSrc; note: string }[] = [
  { level: 'sound', name: 'Sound', icon: Icons.BellRing, note: 'a notification with a sound' },
  { level: 'silent', name: 'Silent', icon: Icons.Bell, note: 'a notification without a sound' },
  { level: 'mark', name: 'Mark', icon: Icons.MessageUnread, note: 'only a mark in the list' },
  { level: 'off', name: 'Nothing', icon: Icons.BellMute, note: 'nothing at all' },
];

export const levelName = (level: Level): string =>
  LEVELS.find((one) => one.level === level)?.name ?? level;

const REGULAR: Record<Level, RegularNotificationLevel> = {
  sound: 'notify_loud',
  silent: 'notify_silent',
  mark: 'show_unread',
  off: 'ignore',
};
const SPECIAL: Record<Level, SpecialNotificationLevel> = {
  sound: 'notify_loud',
  silent: 'notify_silent',
  mark: 'show_ping',
  off: 'disable',
};

/** The level a kept value stands for; none for a value no version knew. */
export const levelOf = (kept: string | undefined): Level | undefined =>
  LEVELS.find(({ level }) => REGULAR[level] === kept || SPECIAL[level] === kept)?.level;

export const regularOf = (level: Level): RegularNotificationLevel => REGULAR[level];
export const specialOf = (level: Level): SpecialNotificationLevel => SPECIAL[level];

export type LineKind = 'dm' | 'room' | 'mention' | 'name' | 'atRoom' | 'keyword';

/**
 * What each line of the grid stands for in the account: some for two kinds
 * that were set apart once, named here for as long as they differ.
 */
export const LINES: Record<
  LineKind,
  { kind: NotificationTarget | SpecialNotificationKind; name: string }[]
> = {
  dm: [
    { kind: 'dm', name: 'Not encrypted' },
    { kind: 'encrypted_dm', name: 'encrypted' },
  ],
  room: [
    { kind: 'room', name: 'Not encrypted' },
    { kind: 'encrypted_room', name: 'encrypted' },
  ],
  mention: [{ kind: 'user_mention', name: 'Mention' }],
  name: [
    { kind: 'display_name', name: 'Display name' },
    { kind: 'username', name: 'username' },
  ],
  atRoom: [
    { kind: 'room_mention', name: 'As a mention' },
    { kind: 'at_room', name: 'as text' },
  ],
  keyword: [{ kind: 'keyword', name: 'Keyword' }],
};

/** The levels a line has now: one, or two while its halves differ. */
export const lineLevels = (levels: NotifyLevels, line: LineKind): Level[] => {
  const all = LINES[line].map(({ kind }) => levelOf(levels[kind]));
  return LEVELS.map(({ level }) => level).filter((level) => all.includes(level));
};

/** Which half has which level, in words; nothing while they agree. */
export const halvesOf = (levels: NotifyLevels, line: LineKind): string | undefined => {
  const all = LINES[line].map(({ kind, name }) => ({ name, level: levelOf(levels[kind]) }));
  if (all.every(({ level }) => level === all[0].level)) return undefined;
  return all
    .map(({ name, level }) => `${name}: ${level ? levelName(level) : 'unknown'}`)
    .join(', ');
};

/** The account's levels with one line set, both its halves alike. */
export const withLine = (levels: NotifyLevels, line: LineKind, level: Level): NotifyLevels => {
  const next: Record<string, string> = { ...levels };
  LINES[line].forEach(({ kind }) => {
    next[kind] = line === 'dm' || line === 'room' ? REGULAR[level] : SPECIAL[level];
  });
  return next as NotifyLevels;
};

/** What a room has of its own, in a few words; nothing where it follows the account. */
export const ownWords = (own: RoomNotificationOverride): string | undefined => {
  if (own.muted) return 'Muted';
  const regular = levelOf(own.regularMessages);
  const special = levelOf(own.specialMessages);
  const words = [
    regular && levelName(regular),
    special && `Mentions: ${levelName(special)}`,
    own.suppressAtRoom && 'No @room',
  ].filter(Boolean);
  return words.length > 0 ? words.join(', ') : undefined;
};
