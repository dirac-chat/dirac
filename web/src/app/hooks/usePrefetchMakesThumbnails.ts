import { useCallback, useState } from 'react';
import type { PrefetchState } from '../../backend/protocol.gen';
import { useHostCapability, useOptionalAppBackend } from '../components/BackendLoader';
import { useKeptRead } from './useKeptRead';

/**
 * Whether thumbnails of encrypted pictures sent without one are made here:
 * where the host has the media pre-fetch, can make them and has it switched
 * on. Undefined
 * until that is known. Read once for all the pictures shown (the settings
 * page reads the same view, so a change there is seen by pictures shown
 * after it).
 */
export const usePrefetchMakesThumbnails = (): boolean | undefined => {
  const capable = useHostCapability('mediaPrefetch');
  const backend = useOptionalAppBackend();
  const read = useKeptRead<PrefetchState>({
    view: ['prefetch-state'],
    revision: 'pictures',
    read: useCallback(async () => {
      if (!backend) throw new Error('no backend');
      return backend.client.request('prefetch.state', {});
    }, [backend]),
    enabled: capable && backend !== null,
    fresh: Infinity,
  });
  if (!capable || !backend) return false;
  if (read.data) return read.data.settings.enabled && read.data.makesThumbnails;
  return read.error ? false : undefined;
};

/**
 * The first value `value` takes other than undefined, kept for the life of
 * the component: a picture keeps the form it was first asked in, so a
 * setting changed while it is shown never makes it load again.
 */
export const useSettled = <T>(value: T | undefined): T | undefined => {
  const [settled, setSettled] = useState<T | undefined>(value);
  if (settled === undefined && value !== undefined) {
    setSettled(value);
    return value;
  }
  return settled;
};
