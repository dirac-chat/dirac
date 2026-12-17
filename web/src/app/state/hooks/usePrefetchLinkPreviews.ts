import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { PrefetchLinkPreviews } from '../../../backend/protocol.gen';
import { useAccount, useBackend, useCommand, useStreamItems } from '../../../backend/hooks';
import { useHostCapability } from '../../components/BackendLoader';
import { readEncUrlPreview, subscribeEncUrlPreview } from '../encUrlPreview';
import { storedHiddenMedia } from '../hiddenMedia';
import { prefetchLinkPreviewsOf } from '../prefetchLinkPreviews';
import { settingsAtom } from '../settings';
import { useEncUrlPreview } from './encUrlPreview';
import { useHiddenMediaAtom } from './hiddenMedia';
import { useMeteredConnection } from './meteredConnection';
import { useSetting } from './settings';

const warn = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('could not hand the link-preview pre-fetch settings to the backend', error);
};

/**
 * Hands the backend this device's link-preview pre-fetch policy whenever the
 * relevant settings change, and once when the account comes up. The backend
 * keeps the last policy per account across restarts and defaults to off until
 * told otherwise.
 */
export const usePrefetchLinkPreviews = () => {
  const capable = useHostCapability('mediaPrefetch');
  const command = useCommand();
  const backend = useBackend();
  const account = useAccount();
  const [urlPreview] = useSetting(settingsAtom, 'urlPreview');
  const [mediaAutoLoad] = useSetting(settingsAtom, 'mediaAutoLoad');
  const metered = useMeteredConnection();
  const [encUrlPreview] = useEncUrlPreview();
  const hiddenMedia = useAtomValue(useHiddenMediaAtom());

  const policy = useMemo(
    () =>
      JSON.stringify(
        prefetchLinkPreviewsOf({
          urlPreview,
          mediaAutoLoad,
          metered,
          encUrlPreview,
          hiddenMedia,
        })
      ),
    [urlPreview, mediaAutoLoad, metered, encUrlPreview, hiddenMedia]
  );

  useEffect(() => {
    if (!capable) return;
    command('prefetch.setLinkPreviews', JSON.parse(policy) as PrefetchLinkPreviews).catch(warn);
  }, [capable, command, policy]);

  const accounts = useStreamItems('accounts', {}, undefined);
  const others = useMemo(
    () =>
      accounts
        .filter((other) => other.account !== account && other.phase === 'ready' && other.userId)
        .map((other) => other.account)
        .sort()
        .join('\n'),
    [accounts, account]
  );

  const [storageTick, setStorageTick] = useState(0);
  useEffect(() => {
    if (!capable || !others) return undefined;
    const bump = () => setStorageTick((n) => n + 1);
    const unsubscribe = subscribeEncUrlPreview(bump);
    window.addEventListener('storage', bump);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', bump);
    };
  }, [capable, others]);

  useEffect(() => {
    if (!capable || !others) return;
    others
      .split('\n')
      .filter(Boolean)
      .forEach((other) => {
        const theirs = prefetchLinkPreviewsOf({
          urlPreview,
          mediaAutoLoad,
          metered,
          encUrlPreview: readEncUrlPreview(other),
          hiddenMedia: storedHiddenMedia(other),
        });
        backend.request('prefetch.setLinkPreviews', theirs, other).catch(warn);
      });
  }, [capable, backend, others, urlPreview, mediaAutoLoad, metered, storageTick]);
};
