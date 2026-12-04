import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';

export type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/**
 * What may capture on the page: a call (microphone, camera and screen) or
 * the QR scanner (the camera alone).
 */
export type CapturePurpose = 'call' | 'scan';

/**
 * The desktop and Android shells' entry for one call frame or one scanner
 * (`capture_begin`, `capture_end` in `src-tauri/src/media_permission.rs`),
 * kept for the webview and page that took it. The shell refuses capture
 * outside a live entry; an entry also ends with its page. In a browser there
 * is nothing to take.
 */
export type CaptureGrant = {
  /**
   * Resolves once the shell holds the entry (or could not take it): what
   * captures is loaded only after.
   */
  ready: Promise<void>;
  /** Gives the entry back. Once ended it stays ended. */
  end: () => void;
};

export const captureGrant = (
  purpose: CapturePurpose,
  /** The shell; `null` where there is none (a browser). */
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CaptureGrant => {
  let ended = false;
  let current: number | undefined;
  const giveBack = (grant: number) => {
    invoke?.('capture_end', { grant }).catch(() => undefined);
  };
  const ready = (async () => {
    if (!invoke) return;
    try {
      const grant = await invoke<number>('capture_begin', { purpose });
      current = grant;
      // Ended while the shell was taking it: given back as soon as it is known.
      if (ended) giveBack(grant);
    } catch {
      // Refused (calls disabled), or an older shell: nothing to give back.
    }
  })();
  return {
    ready,
    end: () => {
      if (ended) return;
      ended = true;
      if (current !== undefined) giveBack(current);
    },
  };
};

/**
 * A call frame's entry over its life: taken when the frame is made, given
 * back when the user hangs up, when Element Call shows its error page, and
 * when the frame is removed. Never taken again: a Reconnect is a new frame
 * with an entry of its own.
 */
export type CallCapture = {
  /** Resolves once the shell holds the entry: the frame loads only after. */
  ready: Promise<void>;
  /** Element Call's error page shows: the frame captures nothing more. */
  onError: () => void;
  /** The user hung up, or Element Call did: the call captures nothing more. */
  hangUp: () => void;
  /** The frame is gone. */
  dispose: () => void;
};

export const callCapture = (
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CallCapture => {
  const grant = captureGrant('call', invoke);
  return {
    ready: grant.ready,
    onError: grant.end,
    hangUp: grant.end,
    dispose: grant.end,
  };
};
