import { atom } from 'jotai';

// A single in-flight or recently-finished download, surfaced as a toast bar
// above the message composer. The list lives in `downloadTasksAtom`; Abort
// controllers are kept out of the atom (in a module map) so aborting a download
// doesn't churn React state.

// Desktop save behavior: 'ask' pops a native Save As dialog each time; 'default'
// saves silently to the browser/OS default download folder. Ignored on Android,
// which always uses the system (SAF) picker.
export type DownloadSaveMode = 'ask' | 'default';

export type DownloadTaskStatus = 'downloading' | 'done' | 'error' | 'cancelled';

export type DownloadTask = {
  id: string;
  filename: string;
  status: DownloadTaskStatus;
  received: number;
  // Undefined => indeterminate (server gave no Content-Length).
  total?: number;
  error?: string;
  /** Where the browser shows what could not be saved. */
  openUrl?: string;
};

export const downloadTasksAtom = atom<DownloadTask[]>([]);

let counter = 0;
export const nextDownloadId = (): string => {
  counter += 1;
  return `dl-${Date.now()}-${counter}`;
};

const controllers = new Map<string, AbortController>();

export const registerDownloadController = (id: string, controller: AbortController): void => {
  controllers.set(id, controller);
};

export const unregisterDownloadController = (id: string): void => {
  controllers.delete(id);
};

// Abort an in-flight download. Returns true if a controller was found.
export const abortDownload = (id: string): boolean => {
  const controller = controllers.get(id);
  if (!controller) return false;
  controller.abort();
  return true;
};
