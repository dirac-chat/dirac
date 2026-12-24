import { atom } from 'jotai';

// A transient message bar shown above the message composer — the lightweight
// sibling of the download toasts. Used to give feedback for actions that
// otherwise complete (or silently fail) with no visible result, such as slash
// commands. No progress, no abort: just a message that lingers briefly and
// removes itself.

export type NoticeStatus = 'info' | 'success' | 'error';

export type Notice = {
  id: string;
  message: string;
  status: NoticeStatus;
  /**
   * The room it is about (`noticePlace`). It is shown there and in no other
   * room, and waits for the user to be there. Without one it was said where
   * no room was on screen, and no room opened later shows it.
   */
  place?: string;
  /** It waits for the user to close it: it holds something that is nowhere else. */
  stays?: boolean;
};

export const noticesAtom = atom<Notice[]>([]);

let counter = 0;
export const nextNoticeId = (): string => {
  counter += 1;
  return `nt-${Date.now()}-${counter}`;
};

/** A room as one sign-in of an account has it. */
export const noticePlace = (account: string, signIn: string | undefined, roomId: string): string =>
  JSON.stringify([account, signIn ?? null, roomId]);

const onScreen: string[] = [];
/** The room whose notices are on screen, if any. */
export const noticePlaceOnScreen = (): string | undefined => onScreen[onScreen.length - 1];
/** A room shows its notices, until the result is called. */
export const showNoticesOf = (place: string): (() => void) => {
  onScreen.push(place);
  return () => {
    onScreen.splice(onScreen.lastIndexOf(place), 1);
  };
};
