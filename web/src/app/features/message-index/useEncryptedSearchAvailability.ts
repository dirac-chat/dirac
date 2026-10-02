import { useEffect, useState } from 'react';
import { useAccount } from '../../../backend/hooks';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMessageIndexClient } from './MessageIndexClient';

export const ENCRYPTED_SEARCH_DISABLED_REASON =
  'Encrypted channel search is turned off. Enable encrypted channel indexing in Settings, then enable continuous backfetching in each room you want to search.';

export const ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON =
  'Persistent local storage is unavailable in this runtime, so encrypted search cannot work here. In a browser, close other Dirac tabs and reload. In desktop, this usually means the webview could not initialize the local search database.';

export const ENCRYPTED_SEARCH_SIGNED_OUT_REASON = 'You must be signed in to use encrypted search.';

/**
 * Whether the local index for encrypted rooms is fed. It is not yet: the
 * indexer still reads the old client's events. Until it is fed from the
 * backend, the search page says so instead of offering an empty index.
 */
export const ENCRYPTED_SEARCH_PORTED = false;

export const ENCRYPTED_SEARCH_NOT_YET_REASON =
  'Messages in encrypted rooms cannot be searched in this version yet.';

type AvailabilityState = {
  loading: boolean;
  persistentStorageAvailable: boolean | null;
  error: boolean;
};

export type EncryptedSearchAvailability = {
  loading: boolean;
  encryptedSearchEnabled: boolean;
  persistentStorageAvailable: boolean;
  canUseEncryptedSearch: boolean;
  unavailableReason?: string;
};

export function useEncryptedSearchAvailability(): EncryptedSearchAvailability {
  const userId = useAccount();
  const [encryptedSearchEnabled] = useSetting(settingsAtom, 'encryptedSearchIndex');
  const [state, setState] = useState<AvailabilityState>({
    loading: false,
    persistentStorageAvailable: null,
    error: false,
  });

  useEffect(() => {
    let cancelled = false;

    if (!ENCRYPTED_SEARCH_PORTED || !encryptedSearchEnabled) {
      setState({
        loading: false,
        persistentStorageAvailable: null,
        error: false,
      });
      return () => {
        cancelled = true;
      };
    }

    if (!userId) {
      setState({
        loading: false,
        persistentStorageAvailable: false,
        error: true,
      });
      return () => {
        cancelled = true;
      };
    }

    const client = getMessageIndexClient();
    if (client.isInitialized()) {
      setState({
        loading: false,
        persistentStorageAvailable: client.isPersistentStorageAvailable(),
        error: false,
      });
      return () => {
        cancelled = true;
      };
    }

    setState({
      loading: true,
      persistentStorageAvailable: null,
      error: false,
    });

    client
      .init(userId)
      .then(() => {
        if (cancelled) return;
        setState({
          loading: false,
          persistentStorageAvailable: client.isPersistentStorageAvailable(),
          error: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setState({
          loading: false,
          persistentStorageAvailable: false,
          error: true,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [encryptedSearchEnabled, userId]);

  let unavailableReason: string | undefined;
  if (!ENCRYPTED_SEARCH_PORTED) {
    unavailableReason = ENCRYPTED_SEARCH_NOT_YET_REASON;
  } else if (encryptedSearchEnabled && !state.loading) {
    if (!userId) {
      unavailableReason = ENCRYPTED_SEARCH_SIGNED_OUT_REASON;
    } else if (state.error || state.persistentStorageAvailable === false) {
      unavailableReason = ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON;
    }
  }

  return {
    loading: state.loading,
    encryptedSearchEnabled,
    persistentStorageAvailable: state.persistentStorageAvailable === true,
    canUseEncryptedSearch: encryptedSearchEnabled && state.persistentStorageAvailable === true,
    unavailableReason,
  };
}
