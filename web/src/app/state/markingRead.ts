import { atom } from 'jotai';

/** A Mark as Read of a set of rooms that is running, or that left some unread. */
export type MarkingRead = {
  running: boolean;
  /** What to tell the user when some rooms stayed unread. */
  error?: string;
};

/**
 * The Mark as Read operations of the session, by the set of rooms they mark
 * (`roomSetKey`). They live outside the menu that started them, so that a
 * menu closed and opened again shows the one running instead of starting it
 * twice. One that marked every room is removed.
 */
export const markingReadAtom = atom<Record<string, MarkingRead>>({});
