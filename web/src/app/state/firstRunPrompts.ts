import { atom } from 'jotai';
import { settingsAtom } from './settings';
import { isMeteredSignalAvailable } from '../utils/connectivity';

/**
 * Session-only "asked already" guard for the media auto-load prompt.
 * Dismissing it (back / overlay tap) without choosing leaves the setting
 * undecided so the question comes back on the next launch, but it must not pop
 * straight back up during this one.
 */
export const mediaAutoLoadPromptDismissedAtom = atom(false);

/**
 * Whether the one-time media auto-load prompt is showing.
 *
 * Derived rather than published from the prompt's own render, because the
 * encrypted link-preview prompt has to see the right answer in the *same*
 * commit. Both are first-run questions, and the room subtree renders before
 * this prompt does: on a relaunch straight into an encrypted room, a value that
 * only became true in an effect would let both drawers mount for a frame — two
 * sheets on screen, and two `useModalHistoryClose` tokens pushed in the wrong
 * order, stranding the inner one as a dead back press.
 *
 * So the enc prompt yields on first render and raises itself the moment this
 * goes false.
 */
export const mediaAutoLoadPromptOpenAtom = atom(
  (get) =>
    isMeteredSignalAvailable() &&
    !get(settingsAtom).mediaAutoLoadDecided &&
    !get(mediaAutoLoadPromptDismissedAtom)
);
