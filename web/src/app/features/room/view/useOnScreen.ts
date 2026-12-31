import { RefObject, useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useRooms } from '../../../hooks/useRooms';
import { useSteady } from '../../../hooks/useSteady';
import { showRoom } from '../../../state/leftRoom';
import { roomIdForAlias } from '../../../state/rooms';

/**
 * Says that the room's messages are on the page, at the address they are drawn
 * for. Letters that were typed for the room before that come to `type`.
 */
export const useOnScreen = (
  account: string,
  roomId: string,
  viewRef: RefObject<HTMLElement | null>,
  type: (text: string) => boolean
): void => {
  const rooms = useRooms();
  const { key, pathname } = useLocation();
  const isNamedBy = useSteady(
    (idOrAlias: string) => idOrAlias === roomId || roomIdForAlias(rooms, idOrAlias) === roomId
  );

  // Before it is painted: the next key can come right after.
  useLayoutEffect(() => {
    const element = viewRef.current;
    if (!element) return undefined;
    return showRoom({
      account,
      roomId,
      locationKey: key,
      path: pathname,
      element,
      isNamedBy,
      type,
    });
  }, [account, roomId, key, pathname, viewRef, isNamedBy, type]);
};
