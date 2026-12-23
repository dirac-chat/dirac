import { useEffect, useSyncExternalStore } from 'react';
import { useAccount, useBackend } from '../../backend/hooks';
import type { BackendClient } from '../../backend/client';

/** How long a failed lookup is remembered before it is asked again. */
const RETRY_MS = 60_000;

/** `livekit` is undefined while the homeserver could not be asked. */
type Known = { livekit?: boolean; retryAfter?: number };

// Per account: whether the homeserver, or its `.well-known`, names a LiveKit
// transport. Asked once and shared by every caller; a failure is asked again
// after a while, if anyone still wants to know.
const known = new Map<string, Known>();
const asking = new Set<string>();
const listeners = new Set<() => void>();
// How many callers want to know, per account.
const wanted = new Map<string, number>();

const ask = (backend: BackendClient, account: string) => {
  const entry = known.get(account);
  if (asking.has(account)) return;
  if (entry && (entry.retryAfter === undefined || Date.now() < entry.retryAfter)) return;
  asking.add(account);
  backend
    .request('call.transports', {}, account)
    .then(
      (transports) => known.set(account, { livekit: transports.livekit }),
      () => {
        known.set(account, { retryAfter: Date.now() + RETRY_MS });
        setTimeout(() => {
          if (wanted.get(account)) ask(backend, account);
        }, RETRY_MS + 100);
      }
    )
    .finally(() => {
      asking.delete(account);
      listeners.forEach((listener) => listener());
    });
};

/** Asks unless the answer is known; the function returned ends the interest in it. */
export const want = (backend: BackendClient, account: string) => {
  wanted.set(account, (wanted.get(account) ?? 0) + 1);
  ask(backend, account);
  return () => {
    wanted.set(account, (wanted.get(account) ?? 1) - 1);
  };
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Whether calls can be started: the homeserver (MSC4143) or its `.well-known`
 * names a LiveKit transport. Undefined while that is not known: it was not
 * answered yet, or the homeserver could not be reached and is asked again.
 */
export const useLivekitSupport = (): boolean | undefined => {
  const backend = useBackend();
  const account = useAccount();
  const livekit = useSyncExternalStore(subscribe, () => known.get(account)?.livekit);

  useEffect(() => want(backend, account), [backend, account]);

  return livekit;
};
