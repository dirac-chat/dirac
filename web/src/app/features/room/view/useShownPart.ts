import { useMemo } from 'react';
import type { Focus, TimelineParams } from '../../../../backend/protocol.gen';
import { useMadeFor } from '../../../hooks/useMadeFor';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useSteady } from '../../../hooks/useSteady';
import { carriedPositionIn } from '../../../state/updateCarry';
import type { TimelineLiveHandoff } from '../timeline/handoff';

const LIVE: Focus = { t: 'live' };

/** Where the view went from what the address names. */
type Place = {
  /** It stands around this message, which is not among the loaded ones. */
  around?: string;
  /**
   * How the newest messages took over from those, as one scrolled down to them.
   * The message in the address is left behind then, and leads nowhere.
   */
  handoff?: TimelineLiveHandoff;
};

type ShownPartOptions = {
  account: string;
  roomId: string;
  /** The message and the thread that the address names. */
  eventId: string | undefined;
  threadId: string | undefined;
  showHidden: boolean;
};

/** Which messages of a room are shown: the newest, those around one, or a thread. */
export const useShownPart = ({
  account,
  roomId,
  eventId,
  threadId,
  showHidden,
}: ShownPartOptions) => {
  const { navigateRoom } = useRoomNavigate();

  /** The address, as far as it says which messages. */
  const address = JSON.stringify([account, roomId, eventId, threadId]);
  const [place, setPlace] = useMadeFor<Place>(address, (isFirst) =>
    // As the app comes back after an update, it opens where one was reading.
    isFirst && !eventId && !threadId ? { around: carriedPositionIn(account, roomId) } : {}
  );
  const { around, handoff } = place;

  // Both keep their identity: with new ones the messages would load again.
  const focus = useMemo((): Focus => {
    if (threadId) return { t: 'thread', rootId: threadId };
    return around ? { t: 'event', eventId: around } : LIVE;
  }, [threadId, around]);
  const timeline = useMemo(
    (): TimelineParams => ({ roomId, focus, showHidden }),
    [roomId, focus, showHidden]
  );

  const jump = useSteady((to?: string, follow?: TimelineLiveHandoff) => {
    if (to && threadId) {
      // A message that the address names already gets no second place in the
      // history: Back would lead to this one again.
      navigateRoom(roomId, to, { replace: to === eventId });
    } else if (to) {
      setPlace(() => ({ around: to }));
    } else if (follow && !threadId) {
      setPlace(() => ({ handoff: follow }));
    } else if (eventId) {
      // In its place in the history. A room that is open is drawn at once, so
      // that its messages and its address change together.
      navigateRoom(roomId, undefined, { replace: true }, threadId);
    } else {
      setPlace((last) => (last.around || last.handoff ? {} : last));
    }
  });

  return {
    focus,
    timeline,
    jump,
    handoff,
    /** The message the timeline looks for. */
    soughtId: handoff ? undefined : eventId,
    /** Whether the view, or the address that still leads it, is at an older message of the room. */
    isAtOlder: !threadId && !handoff && (eventId !== undefined || around !== undefined),
  };
};
