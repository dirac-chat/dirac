import { useCallback, useSyncExternalStore } from 'react';
import { settings, useSetting as useNamedSetting } from '../preferences';
import { SETTING_NAMES } from '../preferences/table';
import { getSettings, setSettings, type Settings, type settingsAtom } from '../settings';

// See `../settings`: the old names, until nothing uses them.

type Update<T> = T | ((value: T) => T);

const subscribe = (listener: () => void) => {
  const stops = SETTING_NAMES.map((name) => settings.subscribe(name, listener));
  return () => stops.forEach((stop) => stop());
};

export const useSetSetting = <K extends keyof Settings>(
  _: typeof settingsAtom,
  name: K
): ((update: Update<Settings[K]>) => void) =>
  useCallback(
    (update: Update<Settings[K]>) => {
      const now = getSettings();
      const value =
        typeof update === 'function'
          ? (update as (value: Settings[K]) => Settings[K])(now[name])
          : update;
      setSettings({ ...now, [name]: value });
    },
    [name]
  );

export const useSetting = <K extends keyof Settings>(
  of: typeof settingsAtom,
  name: K
): [Settings[K], (update: Update<Settings[K]>) => void] => [
  useSyncExternalStore(subscribe, () => getSettings()[name]),
  useSetSetting(of, name),
];

/** The time zone the user chose, or undefined for the system's. */
export const useTimeZone = (): string | undefined => useNamedSetting('timeZone')[0] || undefined;
