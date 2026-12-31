import React, { useCallback } from 'react';
import classNames from 'classnames';
import { useAtomValue, useSetAtom } from 'jotai';
import { useCallAttempt, useCallEmbed, useCallError } from '../hooks/useCallEmbed';
import { callChatAtom, callFootAtom } from '../state/callEmbed';
import { useMobileNavOpenValue } from '../state/mobileNav';
import { calls } from '../features/call/build/element';
import { HeldNotice } from '../features/call/HeldNotice';
import { RefusedDevicesNotice } from '../features/call/RefusedDevicesNotice';
import { CallStatus } from '../features/call-status';
import { CallFoot, OverList } from '../features/call-status/styles.css';
import { ReplacedWhileCalling } from '../features/replaced-identity';
import { goesOn } from '../plugins/call/ongoingCall';
import { useCallAboveChat } from '../hooks/useCallAboveChat';
import { useCallRowInSight } from '../hooks/useCallRowInSight';
import { useRoomCovered } from '../features/room/side-search/sideSearch';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { usePageCovered } from '../utils/pageCover';

/**
 * Tells how high the bar is: `over` the list of rooms, which ends above it (`MobileLayout.css.ts`),
 * or in place of a row that is `hidden` in its room (`Room.tsx`).
 */
const useFootHeight = (over: boolean, hidden: boolean) => {
  const setFoot = useSetAtom(callFootAtom);
  return useCallback(
    (foot: HTMLElement | null) => {
      const layout = foot?.parentElement;
      if ((!over && !hidden) || !foot || !layout) return undefined;
      const measure = () => {
        const { height } = foot.getBoundingClientRect();
        if (over) layout.style.setProperty('--call-foot', `${height}px`);
        else setFoot(height);
      };
      measure();
      const observer = new ResizeObserver(measure);
      // With what keeps it clear of the system's own bar.
      observer.observe(foot, { box: 'border-box' });
      return () => {
        observer.disconnect();
        layout.style.removeProperty('--call-foot');
        setFoot(0);
      };
    },
    [over, hidden, setFoot]
  );
};

export function CallStatusRenderer() {
  const callEmbed = useCallEmbed();
  const error = useCallError(callEmbed);
  const phase = useCallAttempt(callEmbed?.roomId)?.phase;
  const selectedRoom = useSelectedRoom();
  const chat = useAtomValue(callChatAtom);

  const screenSize = useScreenSizeContext();
  const covered = usePageCovered();
  const above = useCallAboveChat();
  const roomCovered = useRoomCovered();
  const listOpen = useMobileNavOpenValue() && screenSize === ScreenSize.Mobile;

  // The bar is there while the call's own row of buttons is not in sight, whatever pushes it out: it
  // alone tells then that the call goes on, and ends it. That is measured in the call's room; what
  // takes the row's place as a page (the settings, the pins or mentions, a small window's chat, the
  // list of rooms) counts at once.
  // On a wider window today's calls have it beside their row, too.
  const oneOfThem = screenSize === ScreenSize.Mobile || !calls.barBesideCall;
  const besideChat = screenSize === ScreenSize.Desktop || above;
  const inRoom =
    !!callEmbed &&
    callEmbed.roomId === selectedRoom &&
    !covered &&
    !roomCovered &&
    (!chat || besideChat);
  const watched = inRoom && !listOpen;
  const rowSeen = useCallRowInSight(watched);
  const inSight = watched && rowSeen;
  // The list slides over a small window's room, which stays as it is under it: the bar lies over
  // the list then.
  const overList = inRoom && listOpen;
  const footRef = useFootHeight(overList, oneOfThem && watched && !rowSeen);

  if (!callEmbed || (oneOfThem && inSight)) return null;

  return (
    <div ref={footRef} className={classNames(CallFoot, overList && OverList)}>
      {/* The call's own screen says these above its buttons. */}
      {!inSight && <ReplacedWhileCalling roomId={callEmbed.roomId} />}
      {!inSight && <RefusedDevicesNotice control={callEmbed.control} />}
      {/* Also between two attempts. Of one that failed for good nobody knows when the hold ends. */}
      {!inSight && goesOn(error, phase) && <HeldNotice control={callEmbed.control} short />}
      <CallStatus callEmbed={callEmbed} />
    </div>
  );
}
