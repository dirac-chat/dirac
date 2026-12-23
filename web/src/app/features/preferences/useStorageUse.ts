import { useCallback } from 'react';
import type { AccountUse, StorageUse } from '../../../backend/protocol.gen';
import { useBackend } from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';
import type { Prefetch } from './usePrefetch';

export type UsedPart = { name: string; bytes: number; tint: string };

export type Used = {
  /** None until it is known, and where nothing tells it. */
  total?: number;
  /** What the total is made of, where that is known. */
  parts: UsedPart[];
  /** What one account's stores take, where that is known. */
  of: (account: string) => AccountUse | undefined;
  /** Looks again, after something was deleted. */
  refresh: () => Promise<unknown>;
};

const ACCENT = 'var(--dirac-accent)';
const accent = (percent: number) => `color-mix(in srgb, ${ACCENT} ${percent}%, transparent)`;

/** What the browser says this site takes, where it says so. */
const siteUse = async (): Promise<number | null> =>
  (await navigator.storage?.estimate?.())?.usage ?? null;

const sumOf = (accounts: AccountUse[], what: 'rooms' | 'media' | 'index'): number =>
  accounts.reduce((all, one) => all + one[what], 0);

/**
 * What Dirac keeps on this device, by what it is. A browser tells only the
 * whole; an app and a Dirac server know the sizes of what they keep.
 */
export const useStorageUse = (prefetch: Prefetch, inBrowser: boolean): Used => {
  const backend = useBackend();
  const whole = useKeptRead({
    view: ['storage-use'],
    read: useCallback(siteUse, []),
    enabled: inBrowser,
  });
  const stores = useKeptRead<StorageUse>({
    view: ['storage-use', 'accounts'],
    read: useCallback(() => backend.request('storage.use', {}), [backend]),
    enabled: !inBrowser,
  });
  const accounts = stores.data?.accounts ?? [];
  const of = (account: string) => accounts.find((one) => one.account === account);
  if (inBrowser) {
    return { total: whole.data ?? undefined, parts: [], of, refresh: whole.refetch };
  }

  const { offered, state, problem } = prefetch;
  const ahead: UsedPart[] = state
    ? [
        { name: 'Pictures and stickers', bytes: state.pictures.bytes, tint: ACCENT },
        {
          name: 'Thumbnails',
          bytes: state.thumbnails.bytes + state.generated.bytes,
          tint: accent(55),
        },
        { name: 'Videos', bytes: state.videos.bytes, tint: accent(28) },
      ]
    : [];
  const parts = [
    ...ahead,
    {
      name: offered ? 'Other pictures and files' : 'Pictures and files',
      bytes: sumOf(accounts, 'media'),
      tint: offered ? '#5b6068' : ACCENT,
    },
    { name: 'Messages and rooms', bytes: sumOf(accounts, 'rooms'), tint: '#8a8f98' },
    { name: 'Search index', bytes: sumOf(accounts, 'index'), tint: '#c2912f' },
  ].filter((part) => part.bytes > 0);
  // The sum waits for both answers, so that it does not grow while one looks.
  const answered =
    (stores.data !== undefined || !!stores.error) && (!offered || !!state || !!problem);
  return {
    total:
      answered && parts.length > 0 ? parts.reduce((all, { bytes }) => all + bytes, 0) : undefined,
    parts,
    of,
    refresh: stores.refetch,
  };
};
