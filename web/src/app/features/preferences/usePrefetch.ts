import { useCallback, useEffect, useRef, useState } from 'react';
import type { PrefetchSettings, PrefetchState } from '../../../backend/protocol.gen';
import { useBackend } from '../../../backend/hooks';
import { useHostCapability } from '../../components/BackendLoader';
import { useKeptRead } from '../../hooks/useKeptRead';
import { usePageVisible } from '../../hooks/usePageVisible';

export type Prefetch = {
  /** Whether this kind of app fetches pictures ahead at all. */
  offered: boolean;
  /** What is chosen and kept now; none until the first answer. */
  state?: PrefetchState;
  /** Why the last read or change failed. */
  problem?: string;
  change: (patch: Partial<PrefetchSettings>) => void;
  /** Deletes what was fetched ahead; settles once that is done. */
  clear: () => Promise<void>;
};

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** How often the app is asked again while what it keeps is watched. */
const WATCH_MS = 10_000;

/**
 * Fetching pictures ahead, as the app on this device does it for all accounts.
 * `watch` follows what arrives and what another window changes.
 */
export const usePrefetch = ({ watch = false } = {}): Prefetch => {
  const offered = useHostCapability('mediaPrefetch');
  const backend = useBackend();
  // The view the pictures read too (`usePrefetchMakesThumbnails`).
  const { data, error, refetch } = useKeptRead<PrefetchState>({
    view: ['prefetch-state'],
    revision: 'settings',
    read: useCallback(() => backend.request('prefetch.state', {}), [backend]),
    enabled: offered,
  });
  const visible = usePageVisible();
  const look = useRef(refetch);
  look.current = refetch;
  const watching = watch && offered && visible;
  useEffect(() => {
    if (!watching) return undefined;
    const again = window.setInterval(() => look.current().catch(() => undefined), WATCH_MS);
    return () => window.clearInterval(again);
  }, [watching]);
  // A choice shows at once, and until the app answers with it.
  const [chosen, setChosen] = useState<PrefetchSettings>();
  const [failed, setFailed] = useState<string>();
  const now = data && chosen ? { ...data, settings: chosen } : data;
  /** The change being kept; the next one waits for it. */
  const last = useRef<Promise<unknown>>(Promise.resolve());

  const change = (patch: Partial<PrefetchSettings>) => {
    if (!now) return;
    const next = { ...now.settings, ...patch };
    setChosen(next);
    setFailed(undefined);
    // The app takes all of them at once: this goes onto what it has then, which
    // another window may have changed since the last look.
    const keep = async () => {
      const { settings } = await backend.request('prefetch.state', {});
      await backend.request('prefetch.setSettings', { ...settings, ...patch });
      await refetch();
    };
    last.current = last.current
      .then(keep)
      .catch((err: unknown) => setFailed(reason(err)))
      // A later choice is on its way and shows until its own answer.
      .finally(() => setChosen((latest) => (latest === next ? undefined : latest)));
  };
  const clear = async () => {
    await backend.request('prefetch.clear', {});
    await refetch();
  };
  const problem = failed ?? (error ? reason(error) : undefined);
  return { offered, state: now, problem, change, clear };
};
