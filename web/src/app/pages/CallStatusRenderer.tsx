import React, { useCallback } from 'react';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { useCallAttempt, useCallEmbed, useCallError } from '../hooks/useCallEmbed';
import { callChatAtom } from '../state/callEmbed';
import { useMobileNavOpenValue } from '../state/mobileNav';
import { HeldNotice } from '../features/call/HeldNotice';
import { RefusedDevicesNotice } from '../features/call/RefusedDevicesNotice';
import { CallStatus } from '../features/call-status';
import { CallFoot, OverList } from '../features/call-status/styles.css';
import { ReplacedWhileCalling } from '../features/replaced-identity';
import { goesOn } from '../plugins/call/ongoingCall';
import { useCallAboveChat } from '../hooks/useCallAboveChat';
import { useRoomCovered } from '../features/room/side-search/sideSearch';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { usePageCovered } from '../utils/pageCover';

/** Tells the list of rooms how much of it the bar covers (`MobileLayout.css.ts`). */
const useFootOverList = (over: boolean) =>
  useCallback(
    (foot: HTMLElement | null) => {
      const layout = foot?.parentElement;
      if (!over || !foot || !layout) return undefined;
      const measure = () =>
        layout.style.setProperty('--call-foot', `${foot.getBoundingClientRect().height}px`);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(foot);
      return () => {
        observer.disconnect();
        layout.style.removeProperty('--call-foot');
      };
    },
    [over]
  );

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

  // The call's own row of buttons is seen in its room, beside or above its chat, but not while the
  // settings, the room's pins or mentions, or a small window's chat take its place: then the bar
  // alone tells that the call goes on, and ends it.
  const besideChat = screenSize === ScreenSize.Desktop || above;
  const inRoom =
    !!callEmbed &&
    callEmbed.roomId === selectedRoom &&
    !covered &&
    !roomCovered &&
    (!chat || besideChat);
  // The list of rooms slides over a small window's room, which stays as it is under it: the bar
  // lies over the list then.
  const overList = inRoom && listOpen;
  const inSight = inRoom && !listOpen;
  const footRef = useFootOverList(overList);

  if (!callEmbed || (screenSize === ScreenSize.Mobile && inSight)) return null;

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
