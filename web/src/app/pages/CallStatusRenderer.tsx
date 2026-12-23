import React from 'react';
import { useAtomValue } from 'jotai';
import { useCallEmbed } from '../hooks/useCallEmbed';
import { callChatAtom } from '../state/callEmbed';
import { CallStatus } from '../features/call-status';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';

export function CallStatusRenderer() {
  const callEmbed = useCallEmbed();
  const selectedRoom = useSelectedRoom();
  const chat = useAtomValue(callChatAtom);

  const screenSize = useScreenSizeContext();

  if (!callEmbed) return null;

  // On a phone the call's own room has all of this on the call itself, but not while its chat
  // takes the call's place: then the bar alone tells that the call goes on, and ends it.
  if (screenSize === ScreenSize.Mobile && callEmbed.roomId === selectedRoom && !chat) return null;

  return <CallStatus callEmbed={callEmbed} />;
}
