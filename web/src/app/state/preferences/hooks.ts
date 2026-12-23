import { atom, type Atom } from 'jotai';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useShownAccount } from '../../../backend/hooks';
import type { SetInfo, SettingInfo } from './shown';
import { settings, type SetActs, type Update } from './store';
import { isAccountSetting, isDeviceSetting, partOf } from './table';
import type { SettingName, SettingValue } from './values';

/** A set of settings, with what the user can do about it. */
export type SettingsSet = SetInfo & SetActs;

/** The account whose value a setting has: the one named, or the one shown. */
const useAccountOf = (name: SettingName, account: string | undefined): string | undefined => {
  const shown = useShownAccount();
  return isAccountSetting(name) ? account ?? shown : undefined;
};

/**
 * A setting and how to change it, wherever it is kept. An account's own is
 * that of the account shown, unless another is named. The value is there on
 * the first render and never becomes unknown again.
 */
export const useSetting = <K extends SettingName>(
  name: K,
  account?: string
): [SettingValue<K>, (update: Update<SettingValue<K>>) => void] => {
  const of = useAccountOf(name, account);
  const subscribe = useCallback(
    (listener: () => void) => settings.subscribe(name, listener),
    [name]
  );
  const value = useSyncExternalStore(subscribe, () => settings.get(name, of));
  const set = useCallback(
    (update: Update<SettingValue<K>>) => settings.set(name, update, of),
    [name, of]
  );
  return [value, set];
};

/** The time zone the user chose, or undefined for the system's. */
export const useTimeZone = (): string | undefined => useSetting('timeZone')[0] || undefined;

export const useSettingInfo = (name: SettingName, account?: string): SettingInfo => {
  const of = useAccountOf(name, account);
  const subscribe = useCallback(
    (listener: () => void) => settings.subscribe(name, listener),
    [name]
  );
  return useSyncExternalStore(subscribe, () => settings.info(name, of));
};

const subscribeToKeeping = (listener: () => void) => settings.device.subscribeKeeping(listener);

/** Whether the device has kept every setting changed here; else they go with the page. */
export const useDeviceKeepsAll = (): boolean =>
  useSyncExternalStore(subscribeToKeeping, () => settings.device.keepsAll);

const subscribeToSets = (listener: () => void) =>
  settings.layer?.subscribe(listener) ?? (() => undefined);

/** The user's settings as a whole (`you`), or those of one account, by its ID. */
export const useSettingsSet = (of: 'you' | (string & {})): SettingsSet => {
  const info = useSyncExternalStore(subscribeToSets, () => settings.setInfo(of));
  return useMemo(() => ({ ...info, ...settings.actsOf(of) }), [info, of]);
};

/** How much longer a first view waits for the settings of the account at most. */
const FIRST_VIEW_WAITS = 2_000;

/**
 * Whether the first view of an account that just signed in is to wait, so
 * that it shows with the user's settings and does not change its look right
 * after. `ready` once everything else is there: from then on it is brief.
 */
export const useFirstViewWaits = (account: string, ready: boolean): boolean => {
  const awaited = useSyncExternalStore(subscribeToSets, () => settings.awaits(account));
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!ready || !awaited || waited) return undefined;
    const timer = setTimeout(() => setWaited(true), FIRST_VIEW_WAITS);
    return () => clearTimeout(timer);
  }, [ready, awaited, waited]);
  return awaited && !waited;
};

/**
 * A setting for an atom made from others, as long as something on the page
 * uses that. Components use `useSetting`, and code outside of them
 * `settings.get`: an atom nothing uses hears of no change.
 */
export const settingAtom = <K extends SettingName>(name: K): Atom<SettingValue<K>> => {
  const heard = atom(0);
  heard.onMount = (set) => {
    const hear = () => set((count) => count + 1);
    // It may have changed before anything used the atom.
    hear();
    return settings.subscribe(name, hear);
  };
  return atom((get) => {
    get(heard);
    return settings.get(name);
  });
};

export { isAccountSetting, isDeviceSetting, partOf };
