import { useEffect, useSyncExternalStore } from 'react';
import { useAccount, useBackend } from '../../backend/hooks';
import type { BackendClient } from '../../backend/client';

/** How long a failed lookup is remembered before it is asked again. */
const RETRY_MS = 60_000;

type Known = { livekit: boolean; retryAfter?: number };

// Per account: whether the homeserver, or its `.well-known`, names a LiveKit
// transport. Asked once and shared by every caller; a failure is asked again
// after a while.
const known = new Map<string, Known>();
const asking = new Set<string>();
const listeners = new Set<() => void>();

const ask = (backend: BackendClient, account: string) => {
  const entry = known.get(account);
  if (asking.has(account)) return;
  if (entry && (entry.retryAfter === undefined || Date.now() < entry.retryAfter)) return;
  asking.add(account);
  backend
    .request('call.transports', {}, account)
    .then(
      (transports) => known.set(account, { livekit: transports.livekit }),
      () => known.set(account, { livekit: false, retryAfter: Date.now() + RETRY_MS })
    )
    .finally(() => {
      asking.delete(account);
      listeners.forEach((listener) => listener());
    });
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Whether calls can be started: the homeserver (MSC4143) or its `.well-known`
 * names a LiveKit transport.
 */
export const useLivekitSupport = (): boolean => {
  const backend = useBackend();
  const account = useAccount();
  const livekit = useSyncExternalStore(subscribe, () => known.get(account)?.livekit);

  useEffect(() => {
    ask(backend, account);
    const timer = setInterval(() => ask(backend, account), RETRY_MS);
    return () => clearInterval(timer);
  }, [backend, account]);

  return livekit === true;
};
