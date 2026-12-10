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
 * another tab keeps running; the worker starts once it lets go. `call`: the
 * older build waits for a call in one of its tabs to end; otherwise it does
 * not yield until its tabs are closed or reloaded.
 */
export type WorkerControl =
  | { t: 'fatal'; error: string; assetLoadFailed?: true }
  | { t: 'updated' }
  // The account's slot was removed from the registry.
  | { t: 'retired' }
  | { t: 'blocked'; call?: boolean }
  // The account's search index was made again: a new index worker opens it.
  | { t: 'index-wanted' }
  // An index worker did not answer its account's end: the tab ends it.
  | { t: 'index-let-go' }
  // Whether a renewal of the account's session is under way, and how many
  // tabs keep the worker alive meanwhile.
  | { t: 'renewing'; on: boolean; tabs: number };

/** What an older worker tells newer ones while a call keeps it running. */
export const WAITS_FOR_CALL = 'waitsForCall';

const CONTROL = new Set([
  'fatal',
  'updated',
  'retired',
  'blocked',
  'index-wanted',
  'index-let-go',
  'renewing',
]);

export const isWorkerControl = (message: unknown): message is WorkerControl =>
  typeof message === 'object' &&
  message !== null &&
  CONTROL.has((message as { t?: unknown }).t as string);
