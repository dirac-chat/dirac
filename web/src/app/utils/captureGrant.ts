import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';

export type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/** What may capture on the page: a call, with or without the camera, or the QR scanner. */
export type CapturePurpose = 'call' | 'scan';

/**
 * The desktop and Android shells' grant of the microphone, the camera and the
 * screen to what runs on the page (`capture_begin`, `capture_end` in
 * `src-tauri/src/media_permission.rs`). The shell refuses capture outside a
 * grant; a grant also ends with the page. In a browser there is nothing to
 * take.
 */
export type CaptureGrant = {
  /** Resolves once the shell holds the grant (or could not take it). */
  ready: Promise<void>;
  /** Gives the call the camera, or takes it away. Resolves once the shell says so. */
  setVideo: (video: boolean) => Promise<void>;
  /** Gives the grant back. Once ended it stays ended. */
  end: () => void;
};

export const captureGrant = (
  purpose: CapturePurpose,
  video: boolean,
  /** The shell; `null` where there is none (a browser). */
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CaptureGrant => {
  let ended = false;
  let current: number | undefined;
  let wantsVideo = video;
  // One change at a time, in order: a grant taken after the end is given back.
  let turn: Promise<void> = Promise.resolve();
  const giveBack = (grant: number) => {
    invoke?.('capture_end', { grant }).catch(() => undefined);
  };
  const take = (withVideo: boolean): Promise<void> => {
    turn = turn.then(async () => {
      if (!invoke || ended) return;
      try {
        const grant = await invoke<number>('capture_begin', { purpose, video: withVideo });
        // A new call grant replaces the one before in the shell.
        current = grant;
        if (ended) giveBack(grant);
      } catch {
        // An older shell: nothing to give back.
      }
    });
    return turn;
  };
  const ready = take(video);
  return {
    ready,
    setVideo: (next) => {
      if (purpose !== 'call' || next === wantsVideo || ended) return turn;
      wantsVideo = next;
      return take(next);
    },
    end: () => {
      if (ended) return;
      ended = true;
      if (current !== undefined) giveBack(current);
    },
  };
};

/**
 * A call's hold on capture over its life: taken when it starts, given back
 * while Element Call shows its error page and taken again on a Reconnect,
 * given back at once when the user hangs up (not once the call is torn
 * down) and never taken again after that or after the call is gone.
 */
export type CallCapture = {
  /** Gives the call the camera, or takes it away. */
  setVideo: (video: boolean) => Promise<void>;
  /** Element Call's error page shows, or went away (a Reconnect). */
  onError: (failed: boolean) => void;
  /** The user hung up, or Element Call did: the call captures nothing more. */
  hangUp: () => void;
  /** The call is gone. */
  dispose: () => void;
};

export const callCapture = (
  video: boolean,
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CallCapture => {
  let wantsVideo = video;
  let over = false;
  let grant: CaptureGrant | undefined = captureGrant('call', video, invoke);
  const giveBack = () => {
    grant?.end();
    grant = undefined;
  };
  return {
    setVideo: (next) => {
      wantsVideo = next;
      return grant ? grant.setVideo(next) : Promise.resolve();
    },
    onError: (failed) => {
      if (failed) giveBack();
      else if (!grant && !over) grant = captureGrant('call', wantsVideo, invoke);
    },
    hangUp: () => {
      over = true;
      giveBack();
    },
    dispose: () => {
      over = true;
      giveBack();
    },
  };
};
