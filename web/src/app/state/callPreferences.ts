import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

/** How a call begins: what is on, and whether the others are heard. */
export type CallPreferences = {
  microphone: boolean;
  video: boolean;
  sound: boolean;
};

const DEFAULTS: CallPreferences = { microphone: true, video: false, sound: true };

/** What was stored may be of any shape: each part of it counts only if it is a choice. */
const readPreferences = (key: string): CallPreferences => {
  const stored = getLocalStorageItem<Partial<CallPreferences> | null>(key, null);
  const choice = (name: keyof CallPreferences) =>
    typeof stored?.[name] === 'boolean' ? stored[name] : DEFAULTS[name];
  return { microphone: choice('microphone'), video: choice('video'), sound: choice('sound') };
};

/** The choices of one account, kept in this browser. */
export const makeCallPreferencesAtom = (userId: string) =>
  atomWithLocalStorage<CallPreferences>(
    `callPreferences${userId}`,
    readPreferences,
    setLocalStorageItem
  );

export type CallPreferencesAtom = ReturnType<typeof makeCallPreferencesAtom>;
