// What backend workers tell their tabs outside the protocol, and how
// builds of the app compare. Shared by `worker.ts` and `webTransport.ts`.

/**
 * When this build of the app was made, in milliseconds since the epoch
 * (`vite.config.js`); 0 where no build stamped it (unit tests).
 */
export const BUILD: number = Number(import.meta.env?.VITE_BUILD_TIME ?? 0) || 0;

/** Whether a build is newer than this one. */
export const isNewer = (build: number): boolean => build > BUILD;

export const versionMessage = () => ({ build: BUILD });

/**
 * `fatal`: the backend could not start, or broke. `updated`: a newer build
 * of the app took over; the tab should reload. `blocked`: an older build in
 * another tab keeps running and does not yield; the user closes or reloads
 * that tab.
 */
export type WorkerControl =
  | { t: 'fatal'; error: string }
  | { t: 'updated' }
  | { t: 'blocked' }
  // The account's search index was made again: a new index worker opens it.
  | { t: 'index-wanted' };

const CONTROL = new Set(['fatal', 'updated', 'blocked', 'index-wanted']);

export const isWorkerControl = (message: unknown): message is WorkerControl =>
  typeof message === 'object' &&
  message !== null &&
  CONTROL.has((message as { t?: unknown }).t as string);
