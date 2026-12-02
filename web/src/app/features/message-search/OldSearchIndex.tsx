import { useEffect, useRef, useState } from 'react';
import { useBackend, useStreamItems } from '../../../backend/hooks';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { handStoredChoice } from './storedChoice';
import { keepRemoving, removeOldIndexFrom } from './oldIndex';

const REMOVED_KEY = 'dirac.oldSearchIndexRemoved';
/** How long a removal of the old index waits for an older tab to let go. */
const REMOVE_AGAIN_AFTER = 30_000;

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const write = (key: string) => {
  try {
    window.localStorage.setItem(key, '1');
  } catch {
    // Done again next time.
  }
};

/** How long an account that could not take the stored choice waits for another try. */
const RETRY_AFTER = 5000;

/**
 * Leaves the old index behind. Its content is not carried over: the
 * backend's index fills itself again, from new messages and from the history
 * of the rooms the user picks. The stored choice to index or not goes to
 * every account, which indexes nothing until it has one.
 */
export function OldSearchIndex() {
  const backend = useBackend();
  const accounts = useStreamItems('accounts', {}, undefined);
  const [indexingWanted] = useSetting(settingsAtom, 'encryptedSearchIndex');
  const handed = useRef(new Set<string>());
  const [retry, setRetry] = useState(0);
  const running = accounts
    .filter((a) => a.phase === 'ready')
    .map((a) => a.account)
    .sort()
    .join(' ');

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    handStoredChoice(
      accounts,
      handed.current,
      (account) =>
        backend.request(
          'search.setIndexing',
          { enabled: indexingWanted, onlyIfUnset: true },
          account
        ),
      () => {
        if (timer === undefined) timer = setTimeout(() => setRetry((n) => n + 1), RETRY_AFTER);
      }
    );
    return () => clearTimeout(timer);
    // The accounts that run are what counts, not each change of theirs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, running, indexingWanted, retry]);

  useEffect(() => {
    if (read(REMOVED_KEY)) return undefined;
    const storage =
      typeof navigator.storage?.getDirectory === 'function' ? navigator.storage : undefined;
    return keepRemoving(
      () => removeOldIndexFrom(storage && (() => storage.getDirectory())),
      () => write(REMOVED_KEY),
      REMOVE_AGAIN_AFTER
    );
  }, []);

  return null;
}
