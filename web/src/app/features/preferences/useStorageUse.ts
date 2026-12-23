import { useCallback } from 'react';
import { useKeptRead } from '../../hooks/useKeptRead';
import type { Prefetch } from './usePrefetch';

export type UsedPart = { name: string; bytes: number; tint: string };

/** What the browser says this site takes, where it says so. */
const siteUse = async (): Promise<number | null> =>
  (await navigator.storage?.estimate?.())?.usage ?? null;

/**
 * What Dirac keeps on this device, by what it is. A browser tells only the
 * whole; the pictures and videos kept are known where Dirac keeps them itself.
 */
export const useStorageUse = (
  prefetch: Prefetch,
  inBrowser: boolean
): { total?: number; parts: UsedPart[] } => {
  const whole = useKeptRead({
    view: ['storage-use'],
    read: useCallback(siteUse, []),
    enabled: inBrowser,
  }).data;
  const { state } = prefetch;
  const known: UsedPart[] = state
    ? [
        {
          name: 'Pictures and stickers',
          bytes: state.pictures.bytes,
          tint: 'var(--dirac-accent)',
        },
        {
          name: 'Thumbnails',
          bytes: state.thumbnails.bytes + state.generated.bytes,
          tint: 'color-mix(in srgb, var(--dirac-accent) 55%, transparent)',
        },
        {
          name: 'Videos',
          bytes: state.videos.bytes,
          tint: 'color-mix(in srgb, var(--dirac-accent) 28%, transparent)',
        },
      ]
    : [];
  const parts = known.filter((part) => part.bytes > 0);
  const sum = parts.reduce((all, part) => all + part.bytes, 0);
  if (inBrowser) return { total: whole ?? undefined, parts: [] };
  return { total: state ? sum : undefined, parts };
};
