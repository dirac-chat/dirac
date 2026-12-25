// What backend workers tell their tabs outside the protocol, and how
// builds of the app compare. Shared by `worker.ts` and `webTransport.ts`.

import { PROTOCOL_VERSION } from './protocol.gen';

/**
 * When this build of the app was made, in milliseconds since the epoch
 * (`vite.config.js`); 0 where no build stamped it (unit tests).
 */
export const BUILD: number = Number(import.meta.env?.VITE_BUILD_TIME ?? 0) || 0;

/** Whether a build is newer than this one. */
export const isNewer = (build: number): boolean => build > BUILD;

/**
 * The protocol between a tab and the backend workers. Two builds that speak
 * the same one can share workers: a tab of the older build moves to the
 * newer build's workers instead of reloading. The browser suites stand a
 * build of another protocol up by setting `VITE_WORKER_PROTOCOL`.
 */
export const WORKER_PROTOCOL: number =
  Number(import.meta.env?.VITE_WORKER_PROTOCOL ?? 0) || PROTOCOL_VERSION;

/**
 * What a worker announces of itself to the workers of other builds that run
 * the same name: its build, the protocol it speaks to tabs, and its script,
 * which a tab of an older build that speaks the same protocol moves to.
 */
export type VersionMessage = { build: number; protocol: number; script?: string };

export const versionMessage = (script?: string): VersionMessage => ({
  build: BUILD,
  protocol: WORKER_PROTOCOL,
  script,
});

/**
 * `fatal`: the backend could not start, or broke. `updated`: a newer build
 * of the app took over; with `script`, the newer build's worker script,
 * which speaks this build's protocol, and the tab moves to it; without, the
 * tab cannot go on with this backend. `blocked`: an older build in another
 * tab keeps running; the worker starts once it lets go. `call`: the older
 * build waits for a call in one of its tabs to end; otherwise it does not
 * yield until its tabs are closed or reloaded (it speaks another protocol).
 */
export type WorkerControl =
  | { t: 'fatal'; error: string; assetLoadFailed?: true }
  | { t: 'updated'; script?: string }
  // The account's slot was removed from the registry.
  | { t: 'retired' }
  | { t: 'blocked'; call?: boolean; sends?: boolean }
  // The account's search index was made again: a new index worker opens it.
  | { t: 'index-wanted' }
  // An index worker did not answer its account's end: the tab ends it.
  | { t: 'index-let-go' }
  // Whether a renewal of the account's session is under way, and how many
  // tabs keep the worker alive meanwhile.
  | { t: 'renewing'; on: boolean; tabs: number }
  // To a tab of another build: the script of this build's index worker,
  // which that tab runs for this worker if it is the one to hold the index.
  | { t: 'index-script'; script: string }
  // The Web Lock the worker holds for as long as it lives: a tab that gets
  // it knows that the worker is gone, which nothing else says.
  | { t: 'alive'; lock: string }
  // The answer to a tab's `ping`.
  | { t: 'pong' };

/**
 * The messages between a tab and its index worker (`indexWorker.ts`), and
 * the index worker's own, between it and the account worker. A tab that
 * moved to a newer build's workers runs that build's index worker only
 * when this is the same in both builds: change it with either.
 */
export const INDEX_PORT_PROTOCOL = 1;

/**
 * Held, shared, by every tab with a message in hand (`updateHold.ts`). An
 * older worker takes it alone before it stops for a newer build, so that a
 * message or upload under way in one of its tabs is not cut off; the newer
 * build waits for it meanwhile.
 */
export const SENDING_LOCK = 'dirac-sends-in-hand';

/** What an older worker tells newer ones while a call keeps it running. */
export const WAITS_FOR_CALL = 'waitsForCall';

/**
 * What an older worker tells newer ones while it waits for a message or an
 * upload in hand in one of its tabs (`SENDING_LOCK`).
 */
export const WAITS_FOR_SENDS = 'waitsForSends';

/**
 * What an older worker tells a newer one that speaks another protocol: it
 * keeps running for its tabs, which cannot move, until they reload.
 */
export const KEEPS_RUNNING = 'keepsRunning';

const CONTROL = new Set([
  'fatal',
  'updated',
  'retired',
  'blocked',
  'index-wanted',
  'index-let-go',
  'renewing',
  'index-script',
  'alive',
  'pong',
]);

export const isWorkerControl = (message: unknown): message is WorkerControl =>
  typeof message === 'object' &&
  message !== null &&
  CONTROL.has((message as { t?: unknown }).t as string);
