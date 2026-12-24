import { IconSrc, Icons } from 'folds';
import type {
  RegularNotificationLevel,
  RoomNotificationOverride,
  SpecialNotificationLevel,
} from '../../notifications/types';
import type { Level, LevelName, Levels } from './store';

export const LEVELS: { level: Level; name: string; icon: IconSrc }[] = [
  { level: 'sound', name: 'Sound', icon: Icons.BellRing },
  { level: 'silent', name: 'Silent', icon: Icons.Bell },
  { level: 'mark', name: 'Unread', icon: Icons.MessageUnread },
  { level: 'off', name: 'Nothing', icon: Icons.BellMute },
];
/** For what goes by the account's setting. */
export const USUAL_ICON = Icons.User;
export const MUTE_ICON = Icons.BellMute;
export const AT_ROOM_ICON = Icons.BellPing;
export const iconOf = (level: Level | undefined): IconSrc =>
  LEVELS.find((one) => one.level === level)?.icon ?? USUAL_ICON;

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

/** The level a room's own value stands for; none for a value no version knew. */
export const levelOf = (kept: string | undefined): Level | undefined =>
  LEVELS.find(({ level }) => REGULAR[level] === kept || SPECIAL[level] === kept)?.level;

export const regularOf = (level: Level): RegularNotificationLevel => REGULAR[level];
export const specialOf = (level: Level): SpecialNotificationLevel => SPECIAL[level];

export type LineKind = 'dm' | 'room' | 'mention' | 'name' | 'atRoom' | 'keyword';

/**
 * What each line of the grid stands for in the account: some for two kinds
 * that were set apart once, named here for as long as they differ.
 */
export const LINES: Record<LineKind, { of: LevelName; name: string }[]> = {
  dm: [
    { of: 'levels.dm', name: 'Not encrypted' },
    { of: 'levels.encryptedDm', name: 'encrypted' },
  ],
  room: [
    { of: 'levels.room', name: 'Not encrypted' },
    { of: 'levels.encryptedRoom', name: 'encrypted' },
  ],
  mention: [{ of: 'levels.userMention', name: 'Mention' }],
  name: [
    { of: 'levels.displayName', name: 'Display name' },
    { of: 'levels.username', name: 'username' },
  ],
  atRoom: [
    { of: 'levels.roomMention', name: 'As a mention' },
    { of: 'levels.atRoom', name: 'as text' },
  ],
  keyword: [{ of: 'levels.keyword', name: 'Keyword' }],
};

/** The levels a line has now: one, or two while its halves differ. */
export const lineLevels = (levels: Levels, line: LineKind): Level[] => {
  const all = LINES[line].map(({ of }) => levels[of]);
  return LEVELS.map(({ level }) => level).filter((level) => all.includes(level));
};

/** Which half has which level, in words; nothing while they agree. */
export const halvesOf = (levels: Levels, line: LineKind): string | undefined => {
  const all = LINES[line].map(({ of, name }) => ({ name, level: levels[of] }));
  if (all.every(({ level }) => level === all[0].level)) return undefined;
  return all.map(({ name, level }) => `${name}: ${levelName(level)}`).join(', ');
};

/** The account's levels with one line set, both its halves alike. */
export const withLine = (levels: Levels, line: LineKind, level: Level): Levels => ({
  ...levels,
  ...Object.fromEntries(LINES[line].map(({ of }) => [of, level])),
});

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

/** What a room's own choice is about. */
export type RoomKind = 'regular' | 'special';

const SPECIAL_LINES: LineKind[] = ['mention', 'name', 'atRoom', 'keyword'];

/**
 * What the account has set for a kind of message in a room like this: one
 * level, or several where what counts as a mention or keyword is set apart.
 */
export const usualLevels = (
  kind: RoomKind,
  levels: Levels,
  { isDirect, encrypted }: { isDirect: boolean; encrypted: boolean },
  atRoom: boolean
): Level[] => {
  if (kind === 'regular') {
    if (isDirect) return [levels[encrypted ? 'levels.encryptedDm' : 'levels.dm']];
    return [levels[encrypted ? 'levels.encryptedRoom' : 'levels.room']];
  }
  const all = SPECIAL_LINES.filter((line) => atRoom || line !== 'atRoom').flatMap((line) =>
    lineLevels(levels, line)
  );
  return LEVELS.map(({ level }) => level).filter((level) => all.includes(level));
};
