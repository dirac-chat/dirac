import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { MessageLevel, SpecialLevel } from '../../../backend/protocol.gen';
import { settings, type SettingName, type SettingValues } from '../../state/preferences';

/** What a message does, from the loudest to nothing. */
export type Level = 'sound' | 'silent' | 'mark' | 'off';

/** The kinds of messages that have a level each, by the names of their settings. */
export const LEVEL_NAMES = [
  'levels.dm',
  'levels.encryptedDm',
  'levels.room',
  'levels.encryptedRoom',
  'levels.userMention',
  'levels.displayName',
  'levels.username',
  'levels.roomMention',
  'levels.atRoom',
  'levels.keyword',
] as const satisfies readonly SettingName[];
export type LevelName = (typeof LEVEL_NAMES)[number];

/** What each kind of message does in one account. */
export type Levels = Record<LevelName, Level>;

const REGULAR: Record<Level, MessageLevel> = {
  sound: 'notifyLoud',
  silent: 'notifySilent',
  mark: 'showUnread',
  off: 'ignore',
};
const SPECIAL: Record<Level, SpecialLevel> = {
  sound: 'notifyLoud',
  silent: 'notifySilent',
  mark: 'showPing',
  off: 'disable',
};
const REGULAR_NAMES: readonly LevelName[] = LEVEL_NAMES.slice(0, 4);
const wordsFor = (name: LevelName): Record<Level, MessageLevel | SpecialLevel> =>
  REGULAR_NAMES.includes(name) ? REGULAR : SPECIAL;

const levelsOf = (account: string): Levels =>
  Object.fromEntries(
    LEVEL_NAMES.map((name) => {
      const kept = settings.get(name, account);
      const words = wordsFor(name);
      return [name, (Object.keys(words) as Level[]).find((level) => words[level] === kept)];
    })
  ) as Levels;

const subscribeToLevels = (listener: () => void) => {
  const stops = LEVEL_NAMES.map((name) => settings.subscribe(name, listener));
  return () => stops.forEach((stop) => stop());
};

/** Writes only what is another level than before: each is kept with its own time. */
export const setLevels = (account: string, next: Levels): void => {
  const now = levelsOf(account);
  LEVEL_NAMES.filter((name) => next[name] !== now[name]).forEach((name) =>
    settings.set(name, wordsFor(name)[next[name]] as SettingValues[typeof name], account)
  );
};

/** What notifies each of several accounts. */
export const useLevelsOf = (accounts: readonly string[]): Map<string, Levels> => {
  // As text: the same levels are the same to React.
  const said = useSyncExternalStore(subscribeToLevels, () =>
    JSON.stringify(accounts.map((account) => [account, levelsOf(account)]))
  );
  return useMemo(() => new Map(JSON.parse(said) as [string, Levels][]), [said]);
};

/** What notifies one account, and what changes it. */
export const useLevels = (account: string): [Levels, (next: Levels) => void] => {
  const accounts = useMemo(() => [account], [account]);
  const levels = useLevelsOf(accounts).get(account) as Levels;
  return [levels, useCallback((next) => setLevels(account, next), [account])];
};
