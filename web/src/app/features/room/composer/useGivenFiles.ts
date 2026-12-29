import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { usePushNotice } from '../../../hooks/useNotice';
import { roomIdToHandedFilesAtomFamily } from '../../../state/room/roomInputDrafts';
import { filesComeBack, takeCarriedFiles } from '../../../state/updateCarry';
import { readFilesFor, readReturningFiles, type BuildItems, type GivenFile } from './readFiles';

type GivenFilesOptions = {
  /** The place that is open. */
  draftId: string;
  /** Whether it takes files now. Until then they wait beside it. */
  isOpen: boolean;
  buildItems: BuildItems;
  /** New files are on their way to the board. */
  onGiven: () => void;
};

/**
 * Takes in the files a place is given, by whatever way: chosen, pasted,
 * dropped, shared, or carried over a reload. The result is called for the
 * first three, with the place they were meant for when that is another one.
 */
export const useGivenFiles = ({ draftId, isOpen, buildItems, onGiven }: GivenFilesOptions) => {
  const store = useStore();
  const pushNotice = usePushNotice();

  const tellOf = useCallback(
    (names: string[]) => {
      if (names.length === 0) return;
      pushNotice(
        `Couldn’t attach these items. They’re folders or Dirac couldn’t read them. ${names.join(
          ', '
        )}`,
        'error'
      );
    },
    [pushNotice]
  );
  const read = useCallback(
    async (key: string, files: GivenFile[], folders: string[] = []) => {
      const unread = await readFilesFor(store, key, files, buildItems);
      tellOf([...folders, ...unread]);
    },
    [store, tellOf, buildItems]
  );

  const open = useRef<string>(undefined);
  useEffect(() => {
    open.current = isOpen ? draftId : undefined;
    return () => {
      open.current = undefined;
    };
  }, [draftId, isOpen]);

  const give = useCallback(
    (files: File[], folders: string[] = [], key = draftId) => {
      if (files.length > 0 && !isOpen) {
        const handed = roomIdToHandedFilesAtomFamily(key);
        store.set(handed, [...store.get(handed), ...files]);
        read(key, [], folders);
        return;
      }
      if (files.length > 0 && key === draftId) onGiven();
      read(
        key,
        files.map((file) => ({ file })),
        folders
      );
    },
    [draftId, isOpen, store, read, onGiven]
  );

  const handed = useAtomValue(roomIdToHandedFilesAtomFamily(draftId));
  useEffect(() => {
    if (!isOpen || handed.length === 0) return;
    const waiting = roomIdToHandedFilesAtomFamily(draftId);
    // Each is taken in once, whatever this effect is run for.
    const files = store.get(waiting);
    if (files.length === 0) return;
    store.set(waiting, []);
    onGiven();
    read(
      draftId,
      files.map((file) => ({ file }))
    );
  }, [isOpen, handed, draftId, store, read, onGiven]);

  useEffect(() => {
    if (!isOpen) return;
    const someCome = filesComeBack(draftId);
    const returning = takeCarriedFiles(draftId, () => open.current !== draftId);
    readReturningFiles(store, draftId, returning, someCome, buildItems, onGiven).then(tellOf);
  }, [isOpen, draftId, store, buildItems, onGiven, tellOf]);

  return give;
};
