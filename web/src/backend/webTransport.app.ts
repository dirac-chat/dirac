import type { Transport } from './client';
import type { Down, FileRef } from './protocol.gen';

/**
 * Stands in for `webTransport.ts` when the desktop and mobile apps are built
 * (`vite.config.js` swaps it in when Tauri runs the build). The apps run the
 * backend natively, so the web host's workers and its WebAssembly, some
 * 20 MB, stay out of their bundle. Nothing here is ever called in the apps.
 */

export type WebTransportOptions = {
  onFatal?: (worker: string, error: string) => void;
  onUpdated?: () => void;
  onAssetLoadFailure?: () => void;
  onBlocked?: () => void;
};

const UNAVAILABLE = 'this build of Dirac runs only in the desktop and mobile apps';

export const sharedWorkersAvailable = (): boolean => false;

export type BackendClaim = 'mine' | 'taken' | 'unsupported';

export const claimBackend = (): Promise<BackendClaim> => Promise.reject(new Error(UNAVAILABLE));

export const startHubAhead = (): void => undefined;

export class WebTransport implements Transport {
  onMessage: (down: Down) => void;

  constructor() {
    this.onMessage = () => undefined;
    throw new Error(UNAVAILABLE);
  }

  // eslint-disable-next-line class-methods-use-this
  send(): void {
    throw new Error(UNAVAILABLE);
  }

  // eslint-disable-next-line class-methods-use-this
  stage(): Promise<FileRef> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
}
