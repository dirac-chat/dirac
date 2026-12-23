import React from 'react';
import { useCallEmbed } from '../hooks/useCallEmbed';
import { CallStatus } from '../features/call-status';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { usePageCovered } from '../utils/pageCover';

export function CallStatusRenderer() {
  const callEmbed = useCallEmbed();
  const selectedRoom = useSelectedRoom();

  const screenSize = useScreenSizeContext();
  const covered = usePageCovered();

  if (!callEmbed) return null;

  if (screenSize === ScreenSize.Mobile && callEmbed.roomId === selectedRoom && !covered) {
    return null;
  }

  return <CallStatus callEmbed={callEmbed} />;
}
