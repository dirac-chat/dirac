import { useCallback } from 'react';
import type { EventItem } from '../../../../backend/protocol.gen';
import { useMadeFor } from '../../../hooks/useMadeFor';
import { mobileOrTablet } from '../../../utils/user-agent';

type Edit = {
  item: EventItem;
  /** Whether hidden events were shown as it was picked. */
  showHidden: boolean;
  /** It was left open before, and opened again without being asked for. */
  byItself: boolean;
};

/**
 * The message that is being edited: in its row, or on a phone or tablet in the
 * message box. It belongs to `scope`, the messages it was picked among, and is
 * over with them.
 */
export const useRoomEdit = (scope: string, showHidden: boolean) => {
  const [edit, setEdit] = useMadeFor<Edit | undefined>(scope, () => undefined);

  const pick = useCallback(
    (item?: EventItem, byItself = false) => setEdit(() => item && { item, showHidden, byItself }),
    [setEdit, showHidden]
  );

  /**
   * The message as it is now. In its row the row itself sees to that, but for
   * the name it has in the timeline: a backend that started anew gives it
   * another, by which its row is found.
   */
  const renew = useCallback(
    (item: EventItem) =>
      setEdit((last) => {
        if (!last || last.item === item) return last;
        return mobileOrTablet() || last.item.id !== item.id ? { ...last, item } : last;
      }),
    [setEdit]
  );

  /**
   * Has an edit nobody asked for wait again, where it is in the message box:
   * that is needed for something new.
   */
  const putOff = useCallback(() => {
    if (mobileOrTablet()) setEdit((last) => (last?.byItself ? undefined : last));
  }, [setEdit]);

  return {
    edit,
    /** Named in the timeline only as long as that shows what it did as it was picked. */
    editId: edit && edit.showHidden === showHidden ? edit.item.id : undefined,
    /** An edit in the message box that nobody asked for. */
    isUnasked: !!edit?.byItself && mobileOrTablet(),
    pick,
    renew,
    putOff,
  };
};
