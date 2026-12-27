import { useCallback, useMemo } from 'react';
import { useStore } from 'jotai';
import {
  roomIdToUploadItemsAtomFamily,
  type TUploadItem,
} from '../../../state/room/roomInputDrafts';
import { dropBeingReadAtom } from './readFiles';

type Change = (item: TUploadItem) => TUploadItem;

/** What is done to the files on a place's board, each found by its ID, on screen or not. */
export const useBoardItems = (draftId: string) => {
  const store = useStore();
  const itemsAtom = useMemo(() => roomIdToUploadItemsAtomFamily(draftId), [draftId]);

  const find = useCallback(
    (id: string) => store.get(itemsAtom).find((item) => item.id === id),
    [store, itemsAtom]
  );
  const change = useCallback(
    (id: string, to: Change) => {
      const item = find(id);
      if (item) store.set(itemsAtom, { type: 'REPLACE', item, replacement: to(item) });
    },
    [store, itemsAtom, find]
  );
  const remove = useCallback(
    (ids: string[]) => {
      store.set(dropBeingReadAtom, draftId, ids);
      const items = store.get(itemsAtom).filter(({ id }) => ids.includes(id));
      if (items.length > 0) store.set(itemsAtom, { type: 'DELETE', item: items });
    },
    [store, itemsAtom, draftId]
  );
  const move = useCallback(
    (id: string, index: number) =>
      store.set(itemsAtom, { type: 'MOVE', match: (item) => item.id === id, index }),
    [store, itemsAtom]
  );
  const cover = useCallback(
    (id: string) =>
      change(id, (item) => ({
        ...item,
        metadata: { ...item.metadata, markedAsSpoiler: !item.metadata.markedAsSpoiler },
      })),
    [change]
  );

  return { itemsAtom, find, change, remove, move, cover };
};

export type BoardItems = ReturnType<typeof useBoardItems>;
