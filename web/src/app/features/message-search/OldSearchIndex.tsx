import { useEffect } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';

/**
 * The directory of the index the web client kept itself, in the origin's
 * private file system, before the backend kept one.
 */
const OLD_INDEX_DIRECTORY = '.dirac-msg-index';
const REMOVED_KEY = 'dirac.oldSearchIndexRemoved';
const CARRIED_KEY = 'dirac.searchIndexChoiceCarried';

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

/** Deletes the old index's files; false while a tab of an older version still has them open. */
const removeOldIndex = async (): Promise<boolean> => {
  if (!navigator.storage?.getDirectory) return true;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OLD_INDEX_DIRECTORY, { recursive: true });
    return true;
  } catch (error) {
    return error instanceof DOMException && error.name === 'NotFoundError';
  }
};

/**
 * Leaves the old index behind. Its content is not carried over: the
 * backend's index fills itself again, from new messages and from the history
 * of the rooms the user picks. A choice not to index is carried over, once
 * for each account.
 */
export function OldSearchIndex() {
  const account = useAccount();
  const command = useCommand();
  const [indexingWanted] = useSetting(settingsAtom, 'encryptedSearchIndex');

  useEffect(() => {
    const carried = `${CARRIED_KEY}:${account}`;
    if (!read(carried)) {
      (indexingWanted
        ? Promise.resolve(null)
        : command('search.setIndexing', { enabled: false })
      ).then(
        () => write(carried),
        () => undefined
      );
    }
    if (!read(REMOVED_KEY)) {
      removeOldIndex().then((removed) => {
        if (removed) write(REMOVED_KEY);
      });
    }
    // Once for each account; the setting is only read here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, command]);

  return null;
}
