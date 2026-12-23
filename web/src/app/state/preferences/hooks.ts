import { atom, type Atom } from 'jotai';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { SettingsLock, SettingsNote, SettingsProblem } from '../../../backend/protocol.gen';
import { useShownAccount } from '../../../backend/hooks';
import {
  encUrlPreviewSnapshot,
  chooseEncUrlPreview,
  parseEncUrlPreview,
  subscribeEncUrlPreview,
} from '../encUrlPreview';
import { settings, type Update } from './store';
import { isAccountSetting, isDeviceSetting, partOf } from './table';
import type { SettingName, SettingValue } from './values';

/** What a page may want to say beside a setting. */
export type SettingInfo = {
  /** Where the value is kept: only here, in an account, or encrypted there. */
  kept: 'device' | 'account' | 'encrypted';
  /** The account it is kept in. */
  keptIn?: string;
  /** Someone chose it, on this device or another; otherwise it is the default. */
  chosen: boolean;
  /** Changed here, and the homeserver does not have it yet. */
  waiting: boolean;
  /** Why the homeserver does not take it. */
  problem?: SettingsProblem;
  /** Why this device cannot read or write what the account has. */
  locked?: SettingsLock;
  /**
   * It is on its careful side because this device does not know what the
   * user chose, not because anyone chose it.
   */
  careful: boolean;
};

/**
 * What a set of settings goes by on this device.
 * - `off`: this build keeps every setting on the device.
 * - `alone`: no account is signed in.
 * - `starting`: what the account has is not known yet; the device's own show.
 * - `together`: the same as on the user's other devices.
 * - `undecided`: set up differently from the account; the device's own show
 *   until the user chooses (`join` or `keepApart`).
 * - `apart`: the device keeps its own, as the user chose.
 */
export type SetState = 'off' | 'alone' | 'starting' | 'together' | 'undecided' | 'apart';

/** The user's settings as a whole, or those of one account. */
export type SettingsSet = {
  state: SetState;
  /** The account they are kept in. */
  keptIn?: string;
  /** The settings in which this device differs, while it does. */
  differs: SettingName[];
  /** Those of them that are private and become less careful with `join`: named before it is pressed. */
  lessCareful: SettingName[];
  /** For the user's settings: other accounts here that have a set that differs. */
  others: { account: string; seen: boolean }[];
  /** Something to say once; `noted` ends it. */
  note?: SettingsNote;
  /** Why the set cannot be read or written now. */
  locked?: SettingsLock;
  /** Goes by the account's from now on; gives it this device's where it has none. */
  join: () => void;
  /** Keeps this device's own from now on. */
  keepApart: () => void;
  /** For the user's settings: keeps them in another account from now on. */
  follow: (account: string) => void;
  /** The notice about another account's set was seen. */
  sawOther: (account: string) => void;
  /** Writes this device's over a set that cannot be read here (`locked`). */
  overwrite: () => void;
  noted: () => void;
};

/** The account whose value a setting has: the one named, or the one shown. */
const useAccountOf = (name: SettingName, account: string | undefined): string | undefined => {
  const shown = useShownAccount();
  return isAccountSetting(name) ? account ?? shown : undefined;
};

const subscribeTo = (name: SettingName, listener: () => void): (() => void) =>
  name === 'encryptedPreviews'
    ? subscribeEncUrlPreview(listener)
    : settings.subscribe(name, listener);

const previewsOf = (account: string | undefined) =>
  parseEncUrlPreview(account === undefined ? null : encUrlPreviewSnapshot(account));

const valueOf = <K extends SettingName>(name: K, account: string | undefined): SettingValue<K> =>
  name === 'encryptedPreviews' ? (previewsOf(account).show as SettingValue<K>) : settings.get(name);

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
  const subscribe = useCallback((listener: () => void) => subscribeTo(name, listener), [name]);
  const value = useSyncExternalStore(subscribe, () => valueOf(name, of));
  const set = useCallback(
    (update: Update<SettingValue<K>>) => {
      if (name !== 'encryptedPreviews') settings.set(name, update);
      else if (of !== undefined) {
        const next = typeof update === 'function' ? update(valueOf(name, of)) : update;
        chooseEncUrlPreview(of, next as boolean);
      }
    },
    [name, of]
  );
  return [value, set];
};

/** The time zone the user chose, or undefined for the system's. */
export const useTimeZone = (): string | undefined => useSetting('timeZone')[0] || undefined;

export const useSettingInfo = (name: SettingName, account?: string): SettingInfo => {
  const of = useAccountOf(name, account);
  const subscribe = useCallback((listener: () => void) => subscribeTo(name, listener), [name]);
  const chosen = useSyncExternalStore(subscribe, () =>
    name === 'encryptedPreviews' ? previewsOf(of).decided : settings.says(name)
  );
  return useMemo(() => ({ kept: 'device', chosen, waiting: false, careful: false }), [chosen]);
};

const nothing = () => undefined;

/** The user's settings as a whole (`you`), or those of one account, by its ID. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars, no-unused-vars
export const useSettingsSet = (of: 'you' | (string & {})): SettingsSet =>
  useMemo(
    () => ({
      state: 'off',
      differs: [],
      lessCareful: [],
      others: [],
      join: nothing,
      keepApart: nothing,
      follow: nothing,
      sawOther: nothing,
      overwrite: nothing,
      noted: nothing,
    }),
    []
  );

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
    return subscribeTo(name, hear);
  };
  return atom((get) => {
    get(heard);
    return valueOf(name, undefined);
  });
};

export { isAccountSetting, isDeviceSetting, partOf };
