import { useNavigate } from 'react-router-dom';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useOpenSpaceSettings } from '../../state/hooks/spaceSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { SpaceSettingsPage } from '../../state/spaceSettings';

/** Where the card of a person leads. */
export type WayOut =
  | { to: 'room'; roomId: string }
  | { to: 'space'; roomId: string }
  /** A place of the client by its path, such as a new chat. */
  | { to: 'path'; path: string }
  /** The permissions in the settings of a room or a space. */
  | { to: 'permissions'; roomId: string; isSpace: boolean }
  /** The page of the settings with the account's own profile. */
  | { to: 'ownProfile' };

/** The one place through which the card is left for anywhere else, once it is closed. */
export const useWaysOut = (
  /** The space the card's room was opened in. */
  spaceId: string | undefined,
  openOwnProfile: () => void
): ((way: WayOut) => void) => {
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  return (way) => {
    if (way.to === 'room') navigateRoom(way.roomId);
    else if (way.to === 'space') navigateSpace(way.roomId);
    else if (way.to === 'path') navigate(way.path);
    else if (way.to === 'ownProfile') openOwnProfile();
    else if (way.isSpace) {
      openSpaceSettings(way.roomId, spaceId, SpaceSettingsPage.PermissionsPage);
    } else openRoomSettings(way.roomId, spaceId, RoomSettingsPage.PermissionsPage);
  };
};
