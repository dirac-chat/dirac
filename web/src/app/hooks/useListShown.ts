import { createContext, useContext, useEffect } from 'react';

/**
 * Says a room list has painted a room: given by the client while an account
 * is shown. The backend keeps what competes with the first list waiting
 * (reading the stores for the unread counts, readying rooms, fetching
 * history) until it hears so.
 */
export const ListShownContext = createContext<(() => void) | undefined>(undefined);

/** Says, once mounted, that a room list shows a room. */
export const useListShown = (): void => {
  const shown = useContext(ListShownContext);
  useEffect(() => {
    shown?.();
  }, [shown]);
};
