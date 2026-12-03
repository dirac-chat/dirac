import React, { useMemo } from 'react';
import { SpaceSettings } from './SpaceSettings';
import { SettingsModal } from '../../components/SettingsModal';
import { useCloseSpaceSettings, useSpaceSettingsState } from '../../state/hooks/spaceSettings';
import { SpaceSettingsState } from '../../state/spaceSettings';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { SettingsRoomProvider } from '../common-settings/settingsRoom';

type RenderSettingsProps = {
  state: SpaceSettingsState;
};
function RenderSettings({ state }: RenderSettingsProps) {
  const { roomId, spaceId, page } = state;
  const closeSettings = useCloseSpaceSettings();
  const summary = useRoomSummary(roomId);
  const details = useRoomDetails(roomId);
  const space = useRoomSummary(spaceId ?? '');
  const openedIn =
    space?.membership === 'joined' && space.roomId !== roomId ? space.roomId : undefined;
  const room = useMemo(
    () => (summary && details ? { roomId, summary, details, spaceId: openedIn } : undefined),
    [roomId, summary, details, openedIn]
  );

  // Nothing to show until the space's details have loaded, or once the
  // account has left it.
  if (!room) return null;

  return (
    <SettingsModal requestClose={closeSettings}>
      <SettingsRoomProvider value={room}>
        <SpaceSettings initialPage={page} requestClose={closeSettings} />
      </SettingsRoomProvider>
    </SettingsModal>
  );
}

/** Shows the settings of the space that was asked for, over the page. */
export function SpaceSettingsRenderer() {
  const state = useSpaceSettingsState();

  if (!state) return null;
  return <RenderSettings state={state} />;
}
