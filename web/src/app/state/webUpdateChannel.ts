import { BUILD } from '../../backend/workerControl';

export const WEB_UPDATE_CHANNEL = 'dirac-web-update';

export type WebUpdateMessage =
  | { type: 'deployed' | 'reload'; build: number }
  /** The user asked for the update in one tab: every tab not on `build` reloads. */
  | { type: 'update-now'; build: number };

/** A worker with no transport to the web app can still tell every tab. */
export function reportWorkerAssetLoadFailure() {
  if (!import.meta.env?.PROD || !BUILD || typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(WEB_UPDATE_CHANNEL);
  const message: WebUpdateMessage = { type: 'reload', build: BUILD };
  channel.postMessage(message);
  channel.close();
}
