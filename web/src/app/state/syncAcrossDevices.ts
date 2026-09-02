import { atom } from 'jotai';
import { MirrorCounts, SyncController } from './accountDataMirror';
import { mediaAutoLoadPromptOpenAtom } from './firstRunPrompts';

/**
 * Everything the shared "Sync Across Devices" tile and the startup join prompt
 * say, per feature. Held here rather than in the components so a feature's
 * sync module owns its own wording in one place.
 */
export type SyncPromptCopy = {
  /** Title of the join ("turning sync on") prompt. */
  joinTitle: string;
  /**
   * Sentence placed ahead of the body when the prompt has to explain why it is
   * asking at all — the startup prompt, and the settings tile while the device
   * sits in `pending-join`.
   */
  joinLead: string;
  /** Body of the join prompt. Counts are read live from the controller. */
  joinBody: (counts: MirrorCounts) => string;
  /** Label of the join prompt's secondary button. */
  keepLocalLabel: string;
  /** What that button will do, spelled out under the body. */
  keepLocalNote: string;
  /** Label of the join prompt's primary (default) button. */
  useRemoteLabel: string;
  /** Title of the leave ("turning sync off") prompt. */
  leaveTitle: string;
  leaveBody: string;
  /** Label of the leave prompt's secondary button. */
  startFreshLabel: string;
  /** What that button will do, spelled out under the body. */
  startFreshNote: string;
  /** Label of the leave prompt's primary (default) button. */
  keepCurrentLabel: string;
};

export type SyncJoinPromptEntry = {
  /** Feature key. Doubles as the dismissal key and the drawer's scope. */
  feature: string;
  /**
   * Lower shows first when more than one feature lands in `pending-join` on
   * the same launch. They are shown one after the other, never stacked.
   */
  priority: number;
  copy: SyncPromptCopy;
  controller: SyncController;
};

export const SYNC_JOIN_PROMPT_PRIORITY = {
  // Room notifications first: a wrong mute is louder than a wrong blur.
  roomNotifications: 0,
  hiddenMedia: 10,
};

/** Features currently in `pending-join`, registered by their sync module. */
export const syncJoinPromptEntriesAtom = atom<SyncJoinPromptEntry[]>([]);

/**
 * Feature keys dismissed in this session. Dismissing the prompt defers the
 * question to the next launch — the device stays `pending-join`, i.e.
 * effectively unsynced — without it popping straight back up.
 */
export const syncJoinPromptDismissedAtom = atom<string[]>([]);

/**
 * The one join prompt to show right now, or `undefined`.
 *
 * Derived rather than published from the prompt's own render for the reason
 * documented on `mediaAutoLoadPromptOpenAtom`: the encrypted link-preview
 * prompt has to see the right answer in the *same* commit, or two sheets mount
 * together and push their `useModalHistoryClose` tokens in the wrong order.
 * This one sits between them in the chain — it yields to the media auto-load
 * question and the link-preview question yields to it.
 */
export const syncJoinPromptEntryAtom = atom<SyncJoinPromptEntry | undefined>((get) => {
  if (get(mediaAutoLoadPromptOpenAtom)) return undefined;
  const dismissed = get(syncJoinPromptDismissedAtom);
  return get(syncJoinPromptEntriesAtom)
    .filter((entry) => !dismissed.includes(entry.feature))
    .sort((a, b) => a.priority - b.priority)[0];
});

export const syncJoinPromptOpenAtom = atom((get) => get(syncJoinPromptEntryAtom) !== undefined);
