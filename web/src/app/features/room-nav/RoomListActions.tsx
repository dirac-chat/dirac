import React, { ReactNode, useState } from 'react';
import { Icons } from 'folds';
import { useMatch, useNavigate } from 'react-router-dom';
import { JoinAddressPrompt } from '../../components/join-address-prompt';
import { NavIconButton, NavMenuButton, NavMenuGroup, NavMenuItem } from '../../components/nav';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import {
  encodeSearchParamValueArray,
  getHomeNewChatPath,
  getHomeRoomPath,
  withSearchParam,
} from '../../pages/pathUtils';
import type { _RoomSearchParams } from '../../pages/paths';
import { useOpenCreateBox } from '../../state/createBox';

/** A room's address in the app, naming the servers that know the room where they are given. */
const pathVia = (path: string, viaServers: string[] | undefined): string => {
  if (!viaServers) return path;
  const params: _RoomSearchParams = { viaServers: encodeSearchParamValueArray(viaServers) };
  return withSearchParam(path, params);
};

/** Asks for a room's address, and opens the room at the path `pathOf` gives it. */
export const useJoinAddressPrompt = (
  pathOf: (roomIdOrAlias: string, eventId?: string) => string
): [ask: () => void, prompt: ReactNode] => {
  const navigate = useNavigate();
  const [asked, setAsked] = useState(false);
  const goTo = (room: string, viaServers?: string[], eventId?: string) => {
    setAsked(false);
    navigate(pathVia(pathOf(room, eventId), viaServers));
  };
  const ask = () => setAsked(true);
  return [ask, asked && <JoinAddressPrompt onOpen={goTo} onCancel={() => setAsked(false)} />];
};

/** Starts a direct message, from the heading of People. */
export function NewChatButton() {
  const navigate = useNavigate();
  const path = getHomeNewChatPath();
  const open = useMatch({ path, end: false }) !== null;
  return (
    <NavIconButton
      small
      label="Direct Message"
      icon={Icons.Plus}
      pressed={open}
      onClick={() => navigate(path)}
    />
  );
}

/** The ways to another room, from the heading of Rooms. */
export function AddRoomButton() {
  const create = useOpenCreateBox();
  const [join, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);
  // What opens next is not to lie on top of the menu's sheet: Back would lead to it again.
  const insteadOf = (close: () => void, open: () => void) => () =>
    navigateAfterModalHistory(() => {
      close();
      open();
    });

  return (
    <>
      <NavMenuButton
        small
        label="Add a room"
        icon={Icons.Plus}
        menu={(close) => (
          <NavMenuGroup>
            <NavMenuItem
              iconFirst
              icon={Icons.Plus}
              onClick={insteadOf(close, () => create({ kind: 'room' }))}
            >
              Create Room
            </NavMenuItem>
            <NavMenuItem iconFirst icon={Icons.Link} onClick={insteadOf(close, join)}>
              Join with an address
            </NavMenuItem>
          </NavMenuGroup>
        )}
      />
      {joinPrompt}
    </>
  );
}
