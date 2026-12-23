import { useEffect } from 'react';
import { useMatches } from 'react-router-dom';
import { nativeAway } from '../../../backend/bridgeHealth';
import { useCommand } from '../../../backend/hooks';
import { isRoomAlias } from '../../utils/matrix';
import { onUserReturn, windowInFront } from '../../utils/userAtWindow';
import { useRoomIdForAlias } from '../../hooks/useRooms';
import { usePageCovered } from '../../utils/pageCover';

/** How often the window says it again: the backend counts it for 75 s. */
const AGAIN_MS = 30_000;

/** How often it looks whether the user is still there. */
const LOOK_MS = 15_000;

/** This window, among the backend's others. */
const WINDOW = crypto.getRandomValues(new Uint32Array(2)).join('-');

/**
 * Tells the backend which room the user has in front of them in this window,
 * so that the account's other devices stay silent for what comes there, as
 * this window does. That is more than what gets read: a reply in a thread,
 * or below a view scrolled up, is in front of the user too.
 */
export function RoomInFront() {
  const command = useCommand();
  const matches = useMatches();
  const roomIdOrAlias = matches[matches.length - 1]?.params.roomIdOrAlias;
  const alias = roomIdOrAlias && isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const aliasRoomId = useRoomIdForAlias(alias);
  // Under the settings the room is not in front of the user.
  const covered = usePageCovered();
  const shownRoom = alias ? aliasRoomId : roomIdOrAlias;
  const roomId = covered ? undefined : shownRoom;

  useEffect(() => {
    if (!roomId) return undefined;
    let said = false;
    let saidAt = -Infinity;
    const say = (inFront: boolean) => {
      said = inFront;
      saidAt = performance.now();
      command('notifications.inFront', {
        window: WINDOW,
        roomId: inFront ? roomId : undefined,
      }).catch(() => {
        // Not said after all: the next look says it.
        saidAt = -Infinity;
      });
    };
    const look = () => {
      const inFront = !nativeAway() && windowInFront();
      if (inFront !== said || (inFront && performance.now() - saidAt >= AGAIN_MS)) say(inFront);
    };
    // After the event itself: focus counts as input once it is handled.
    const soon = () => window.setTimeout(look);
    look();
    const looking = window.setInterval(look, LOOK_MS);
    window.addEventListener('focus', soon);
    window.addEventListener('blur', soon);
    document.addEventListener('visibilitychange', soon);
    const stopReturn = onUserReturn(soon);
    return () => {
      window.clearInterval(looking);
      window.removeEventListener('focus', soon);
      window.removeEventListener('blur', soon);
      document.removeEventListener('visibilitychange', soon);
      stopReturn();
      if (said) say(false);
    };
  }, [command, roomId]);
  return null;
}
