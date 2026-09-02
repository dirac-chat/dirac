import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { SyncJoinPromptEntry, syncJoinPromptEntriesAtom } from '../syncAcrossDevices';

/**
 * Publish (or withdraw) a feature's startup join prompt. Pass the entry while
 * the feature's mirror is `pending-join` and `undefined` otherwise; the prompt
 * itself picks the highest-priority entry and shows one at a time.
 *
 * `entry` must be referentially stable while its contents are (build it with
 * `useMemo`) — it is re-registered on every identity change.
 */
export const useRegisterSyncJoinPrompt = (entry: SyncJoinPromptEntry | undefined): void => {
  const setEntries = useSetAtom(syncJoinPromptEntriesAtom);

  useEffect(() => {
    if (!entry) return undefined;

    setEntries((entries) => [...entries.filter((e) => e.feature !== entry.feature), entry]);
    return () => {
      setEntries((entries) => entries.filter((e) => e.feature !== entry.feature));
    };
  }, [entry, setEntries]);
};
