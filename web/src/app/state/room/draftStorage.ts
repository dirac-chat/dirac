import { signInEndedOnDevice } from '../signIns';
import { signInOfDraft } from './draftKey';

/** The kinds of drafts that are written down on the device, by what their entries begin with. */
export const DRAFT_KINDS = {
  text: 'dirac.draft.text:',
  reply: 'dirac.draft.reply:',
  edit: 'dirac.draft.edit:',
} as const;
export type DraftKind = keyof typeof DRAFT_KINDS;

/** What the device has of a draft, whatever it is: an earlier version may have written it. */
export const readStoredDraft = (kind: DraftKind, key: string): unknown => {
  try {
    const written = localStorage.getItem(DRAFT_KINDS[kind] + key);
    return written === null ? undefined : JSON.parse(written);
  } catch {
    return undefined;
  }
};

export const removeStoredDraft = (kind: DraftKind, key: string): void => {
  try {
    localStorage.removeItem(DRAFT_KINDS[kind] + key);
  } catch {
    // Without a storage there is nothing to remove.
  }
};

/**
 * Writes a draft down. An empty one leaves nothing behind, and one of a
 * sign-in that ended is not written, whichever tab has seen it end.
 */
export const writeStoredDraft = (kind: DraftKind, key: string, value: unknown): void => {
  const isEmpty = value === undefined || (Array.isArray(value) && value.length === 0);
  if (isEmpty || signInEndedOnDevice(signInOfDraft(key))) {
    removeStoredDraft(kind, key);
    return;
  }
  try {
    localStorage.setItem(DRAFT_KINDS[kind] + key, JSON.stringify(value));
  } catch {
    // A storage that is full or missing: the draft lasts as long as the page.
  }
};

/** The places the device has a draft of this kind for. */
export const storedDraftKeys = (kind: DraftKind): string[] => {
  try {
    const start = DRAFT_KINDS[kind];
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((name): name is string => !!name?.startsWith(start))
      .map((name) => name.slice(start.length));
  } catch {
    return [];
  }
};
