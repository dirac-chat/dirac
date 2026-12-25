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

/**
 * The choices after a press on one of them. Who hears nobody is not heard
 * either, as in a call: the microphone goes off with the sound, and the sound
 * comes on with the microphone.
 */
export const turned = (before: CallPreferences, what: keyof CallPreferences): CallPreferences => {
  const after = { ...before, [what]: !before[what] };
  if (what === 'microphone' && after.microphone) after.sound = true;
  if (what === 'sound' && !after.sound) after.microphone = false;
  return after;
};

/** The choices of one account, kept in this browser. */
export const makeCallPreferencesAtom = (userId: string) =>
  atomWithLocalStorage<CallPreferences>(
    `callPreferences${userId}`,
    readPreferences,
    setLocalStorageItem
  );

export type CallPreferencesAtom = ReturnType<typeof makeCallPreferencesAtom>;
