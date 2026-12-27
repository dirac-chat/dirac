import { signInEndedOnDevice } from '../signIns';
import { signInOfDraft } from './draftKey';

/** The kinds of drafts that are written down on the device, by what their entries begin with. */
export const DRAFT_KINDS = {
  text: 'dirac.draft.text:',
  reply: 'dirac.draft.reply:',
  edit: 'dirac.draft.edit:',
} as const;
export type DraftKind = keyof typeof DRAFT_KINDS;

/**
 * What this page last read or wrote of each entry. Other tabs and windows write
 * there too: what the device has besides is theirs.
 */
const known = new Map<string, string | null>();
/** The entries whose last change the device did not take: only the page has it. */
const unwritten = new Set<string>();

const parsed = (written: string | null): unknown => {
  try {
    return written === null ? undefined : JSON.parse(written);
  } catch {
    return undefined;
  }
};

/** What the device has of a draft, whatever it is: an earlier version may have written it. */
export const readStoredDraft = (kind: DraftKind, key: string): unknown => {
  const name = DRAFT_KINDS[kind] + key;
  try {
    const written = localStorage.getItem(name);
    known.set(name, written);
    return parsed(written);
  } catch {
    return undefined;
  }
};

/** Whether another page changed a draft since this one last read or wrote it. */
export const isStoredElsewhere = (kind: DraftKind, key: string): boolean => {
  const name = DRAFT_KINDS[kind] + key;
  try {
    return localStorage.getItem(name) !== (known.get(name) ?? null);
  } catch {
    return false;
  }
};

/** What another page left of a draft; undefined where none changed it, or dropped it. */
export const storedElsewhere = (kind: DraftKind, key: string): unknown => {
  if (!isStoredElsewhere(kind, key)) return undefined;
  try {
    return parsed(localStorage.getItem(DRAFT_KINDS[kind] + key));
  } catch {
    return undefined;
  }
};

/** Whether only this page has the last of a draft. */
export const isUnwritten = (kind: DraftKind, key: string): boolean =>
  unwritten.has(DRAFT_KINDS[kind] + key);

export const removeStoredDraft = (kind: DraftKind, key: string): void => {
  const name = DRAFT_KINDS[kind] + key;
  try {
    localStorage.removeItem(name);
    known.set(name, null);
    unwritten.delete(name);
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
  const name = DRAFT_KINDS[kind] + key;
  const text = JSON.stringify(value);
  try {
    localStorage.setItem(name, text);
    known.set(name, text);
    unwritten.delete(name);
  } catch {
    // A storage that is full or missing: the draft lasts as long as the page.
    unwritten.add(name);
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
