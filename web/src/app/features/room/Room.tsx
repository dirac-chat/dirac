import React, { useCallback } from 'react';
import { Box, Line } from 'folds';
import { useAtomValue } from 'jotai';
import { useParams } from 'react-router-dom';
import { isKeyHotkey } from 'is-hotkey';
import { RoomView } from './RoomView';
import { MembersDrawer } from './MembersDrawer';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { PowerLevelsContextProvider, usePowerLevels } from '../../hooks/usePowerLevels';
import { useRoom } from '../../hooks/useRoom';
import { useKeyDown } from '../../hooks/useKeyDown';
import { markAsRead } from '../../utils/notifications';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useLoadRoomMembers } from '../../hooks/useRoomMembers';
import { CallView } from '../call/CallView';
import { callChatAtom } from '../../state/callEmbed';
import { CallChatView } from './CallChatView';
import { RoomViewHeader } from './RoomViewHeader';
import { PanelErrorBoundary } from '../../components/error-boundary';

export function Room() {
  const { eventId } = useParams();
  const room = useRoom();
  const mx = useMatrixClient();

  const [isDrawer] = useSetting(settingsAtom, 'isPeopleDrawer');
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const screenSize = useScreenSizeContext();
  const powerLevels = usePowerLevels(room);
  const chat = useAtomValue(callChatAtom);
  // Lazy-loaded members must be fetched for the open room regardless of whether
  // the members drawer is mounted (desktop only) so senders outside the loaded
  // timeline window render with names and avatars.
  useLoadRoomMembers(room);

  useKeyDown(
    window,
    useCallback(
      (evt) => {
        if (isKeyHotkey('escape', evt)) {
          markAsRead(mx, room.roomId, hideActivity, { clearThreads: true });
        }
      },
      [mx, room.roomId, hideActivity]
    )
  );

  const isCallRoom = room.isCallRoom();

  return (
    <PowerLevelsContextProvider value={powerLevels}>
      <Box grow="Yes">
        {isCallRoom && (screenSize === ScreenSize.Desktop || !chat) && (
          <Box grow="Yes" direction="Column">
            <PanelErrorBoundary label="Room header" variant="inline">
              <RoomViewHeader callView showCallChatToggle />
            </PanelErrorBoundary>
            <Box grow="Yes">
              <PanelErrorBoundary label="Call">
                <CallView />
              </PanelErrorBoundary>
            </Box>
          </Box>
        )}
        {!isCallRoom && <RoomView room={room} eventId={eventId} />}
        {isCallRoom && chat && (
          <>
            {screenSize === ScreenSize.Desktop && (
              <Line variant="Background" direction="Vertical" size="300" />
            )}
            <PanelErrorBoundary label="Call chat">
              <CallChatView />
            </PanelErrorBoundary>
          </>
        )}
        {!isCallRoom && screenSize === ScreenSize.Desktop && isDrawer && (
          <>
            <Line variant="Background" direction="Vertical" size="300" />
            <PanelErrorBoundary label="Member list" resetKeys={[room.roomId]}>
              <MembersDrawer key={room.roomId} room={room} />
            </PanelErrorBoundary>
          </>
        )}
      </Box>
    </PowerLevelsContextProvider>
  );
}
