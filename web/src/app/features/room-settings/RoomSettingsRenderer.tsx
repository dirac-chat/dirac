import React, { ComponentProps, useMemo } from 'react';
import { SettingsModal } from '../../components/SettingsModal';
import { lazyPart } from '../../components/lazy-part';
import { useCloseRoomSettings, useRoomSettingsState } from '../../state/hooks/roomSettings';
import { RoomSettingsState } from '../../state/roomSettings';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { SettingsRoomProvider } from '../common-settings/settingsRoom';
import type { RoomSettings as RoomSettingsComponent } from './RoomSettings';

const RoomSettings = lazyPart<ComponentProps<typeof RoomSettingsComponent>>(() =>
  import('./RoomSettings').then((module) => module.RoomSettings)
);

type RenderSettingsProps = {
  state: RoomSettingsState;
};
function RenderSettings({ state }: RenderSettingsProps) {
  const { roomId, spaceId, page } = state;
  const closeSettings = useCloseRoomSettings();
  const summary = useRoomSummary(roomId);
  const details = useRoomDetails(roomId);
  const space = useRoomSummary(spaceId ?? '');
  const openedIn =
    space?.membership === 'joined' && space.roomId !== roomId ? space.roomId : undefined;
  const room = useMemo(
    () => (summary && details ? { roomId, summary, details, spaceId: openedIn } : undefined),
    [roomId, summary, details, openedIn]
  );

  // Nothing to show until the room's details have loaded, or once the
  // account has left it.
  if (!room) return null;

  return (
    <SettingsModal requestClose={closeSettings}>
      <SettingsRoomProvider value={room}>
        <RoomSettings initialPage={page} requestClose={closeSettings} />
      </SettingsRoomProvider>
    </SettingsModal>
  );
}

/** Shows the settings of the room that was asked for, over the page. */
export function RoomSettingsRenderer() {
  const state = useRoomSettingsState();

  if (!state) return null;
  return <RenderSettings state={state} />;
}
