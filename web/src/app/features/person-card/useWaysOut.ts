import { useNavigate } from 'react-router-dom';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { AccountDestination, useSwitchAccount } from '../../hooks/useSwitchAccount';
import { useOpenSettings } from '../preferences/useSettingsPlace';

/** Where the card of a person leads. */
export type WayOut =
  | { to: 'room'; roomId: string }
  | { to: 'space'; roomId: string }
  /** A place of the client by its path, such as a new chat. */
  | { to: 'path'; path: string }
  /** The permissions in the settings of a room or a space. */
  | { to: 'permissions'; roomId: string }
  /** The page of the settings with the account's own profile. */
  | { to: 'ownProfile' };

/**
 * The one place through which the card is left for anywhere else, once it is
 * closed. `who` is the account that looks, where it is not the one open in
 * the app: a room or a space opens in it, which opens it first; the settings
 * show those of any account.
 */
export const useWaysOut = (who: AccountSummary | undefined): ((way: WayOut) => void) => {
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const switchTo = useSwitchAccount();
  const openSettings = useOpenSettings();
  const account = who?.account;
  return (way) => {
    if (way.to === 'permissions') {
      openSettings({ room: way.roomId, page: 'permissions', account });
      return;
    }
    if (way.to === 'ownProfile') {
      openSettings({ page: 'account', account });
      return;
    }
    if (account) {
      let destination: AccountDestination;
      if (way.to === 'room') destination = { kind: 'room', roomId: way.roomId };
      else if (way.to === 'space') destination = { kind: 'space', spaceId: way.roomId };
      else destination = { kind: 'path', path: way.path };
      // The rail says why, if the account cannot be opened.
      switchTo(account, destination).catch(() => undefined);
      return;
    }
    if (way.to === 'room') navigateRoom(way.roomId);
    else if (way.to === 'space') navigateSpace(way.roomId);
    else navigate(way.path);
  };
};
