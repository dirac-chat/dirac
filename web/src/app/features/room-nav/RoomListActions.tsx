import React, { ReactNode, useState } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import { useNavigate } from 'react-router-dom';
import { JoinAddressPrompt } from '../../components/join-address-prompt';
import { NavMenuButton, NavMenuGroup, NavMenuItem } from '../../components/nav';
import {
  encodeSearchParamValueArray,
  getHomeNewChatPath,
  getHomeRoomPath,
  withSearchParam,
} from '../../pages/pathUtils';
import type { _RoomSearchParams } from '../../pages/paths';
import { useOpenCreateBox } from '../../state/createBox';
import { TouchReach } from '../../styles/TouchReach.css';

/** Asks for a room's address, and opens the room at the path `pathOf` gives it. */
export const useJoinAddressPrompt = (
  pathOf: (roomIdOrAlias: string, eventId?: string) => string
): [ask: () => void, prompt: ReactNode] => {
  const navigate = useNavigate();
  const [asked, setAsked] = useState(false);
  const prompt = asked && (
    <JoinAddressPrompt
      onCancel={() => setAsked(false)}
      onOpen={(roomIdOrAlias, via, eventId) => {
        setAsked(false);
        const path = pathOf(roomIdOrAlias, eventId);
        navigate(
          via
            ? withSearchParam<_RoomSearchParams>(path, {
                viaServers: encodeSearchParamValueArray(via),
              })
            : path
        );
      }}
    />
  );
  return [() => setAsked(true), prompt];
};

/** Starts a direct message, from the heading of People. */
export function NewChatButton() {
  const navigate = useNavigate();
  return (
    <IconButton
      type="button"
      className={TouchReach}
      size="300"
      radii="300"
      variant="Background"
      fill="None"
      aria-label="Direct Message"
      onClick={() => navigate(getHomeNewChatPath())}
    >
      <Icon src={Icons.Plus} size="100" />
    </IconButton>
  );
}

/** The ways to another room, from the heading of Rooms. */
export function AddRoomButton() {
  const create = useOpenCreateBox();
  const [join, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);

  return (
    <>
      <NavMenuButton
        label="Add a room"
        icon={Icons.Plus}
        small
        menu={(close) => (
          <NavMenuGroup>
            <NavMenuItem
              icon={Icons.Hash}
              onClick={() => {
                close();
                create({ kind: 'room' });
              }}
            >
              Create Room
            </NavMenuItem>
            <NavMenuItem
              icon={Icons.Link}
              onClick={() => {
                close();
                join();
              }}
            >
              Join with Address
            </NavMenuItem>
          </NavMenuGroup>
        )}
      />
      {joinPrompt}
    </>
  );
}
