import React from 'react';
import { useAtomValue } from 'jotai';
import { useCallAttempt, useCallEmbed, useCallError } from '../hooks/useCallEmbed';
import { callChatAtom } from '../state/callEmbed';
import { HeldNotice } from '../features/call/HeldNotice';
import { RefusedDevicesNotice } from '../features/call/RefusedDevicesNotice';
import { CallStatus } from '../features/call-status';
import { CallFoot } from '../features/call-status/styles.css';
import { ReplacedWhileCalling } from '../features/replaced-identity';
import { goesOn } from '../plugins/call/ongoingCall';
import { useCallAboveChat } from '../hooks/useCallAboveChat';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { usePageCovered } from '../utils/pageCover';

export function CallStatusRenderer() {
  const callEmbed = useCallEmbed();
  const error = useCallError(callEmbed);
  const phase = useCallAttempt(callEmbed?.roomId)?.phase;
  const selectedRoom = useSelectedRoom();
  const chat = useAtomValue(callChatAtom);

  const screenSize = useScreenSizeContext();
  const covered = usePageCovered();
  const above = useCallAboveChat();

  if (!callEmbed) return null;

  // On a phone the call's own room has all of this on the call itself, but not while a page or its
  // chat takes the call's place: then the bar alone tells that the call goes on, and ends it.
  // Beside or above its chat it still has it.
  const besideChat = screenSize === ScreenSize.Desktop || above;
  const callShows = callEmbed.roomId === selectedRoom && !covered && (!chat || besideChat);
  if (screenSize === ScreenSize.Mobile && callShows) return null;

  // The call's own screen says it above its buttons, also beside its chat.
  const own = callEmbed.roomId === selectedRoom && !covered && screenSize !== ScreenSize.Mobile;
  return (
    <div className={CallFoot}>
      {!own && <ReplacedWhileCalling roomId={callEmbed.roomId} />}
      {!own && <RefusedDevicesNotice control={callEmbed.control} />}
      {/* Also between two attempts. Of one that failed for good nobody knows when the hold ends. */}
      {!own && goesOn(error, phase) && <HeldNotice control={callEmbed.control} short />}
      <CallStatus callEmbed={callEmbed} />
    </div>
  );
}
