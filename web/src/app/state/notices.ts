import { atom } from 'jotai';

// A transient, self-dismissing message bar shown above the message composer —
// the lightweight sibling of the download toasts. Used to give feedback for
// actions that otherwise complete (or silently fail) with no visible result,
// such as slash commands. No progress, no abort: just a message that lingers
// briefly and removes itself.

export type NoticeStatus = 'info' | 'success' | 'error';

export type Notice = {
  id: string;
  message: string;
  status: NoticeStatus;
};

export const noticesAtom = atom<Notice[]>([]);

let counter = 0;
export const nextNoticeId = (): string => {
  counter += 1;
  return `nt-${Date.now()}-${counter}`;
};
