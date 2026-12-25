import { atom } from 'jotai';

/**
 * Whether the Android app kept the device's notification switches for its
 * next start. When it could not (its storage refused them), they apply only
 * until the app stops, and Settings says so beside Show Message Content.
 */
export const notifierSettingsKeptAtom = atom<boolean>(true);

/** What the app answers when it could not keep the switches. */
const NOT_KEPT = 'could not be kept for the next start';

/** Whether an answer of the app's settings call says the switches were not kept. */
export const switchesNotKept = (error: unknown): boolean => String(error).includes(NOT_KEPT);

/** What Settings says beside Show Message Content while the switches were not kept. */
export const NOT_KEPT_WORDS =
  'Dirac couldn’t save this change. It will keep trying. If you close Dirac before it succeeds, the change will be lost.';
