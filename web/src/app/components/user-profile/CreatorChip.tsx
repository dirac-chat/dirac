import { Chip, config, Icon, Icons, Menu, MenuItem, RectCords, Text } from 'folds';
import React, { MouseEventHandler, useState } from 'react';
import { useAtomValue } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { useRoomCreatorsTag } from '../../hooks/useRoomCreatorsTag';
import { PowerColorBadge, PowerIcon } from '../power';
import { powerTagIconSrc } from '../../hooks/usePowerTags';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { stopPropagation } from '../../utils/keyboard';
import { useProfileRoom } from './context';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useOpenSpaceSettings } from '../../state/hooks/spaceSettings';
import { SpaceSettingsPage } from '../../state/spaceSettings';
import { useCloseUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { userRoomProfileAtom } from '../../state/userRoomProfile';
import { PopOut } from '../popout';

/** The tag of a room's creators, with a way to the room's permissions. */
export function CreatorChip() {
  const mediaUrl = useMediaUrl();
  const { roomId, details } = useProfileRoom();
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  const closeProfile = useCloseUserRoomProfile();
  // The space the profile was opened in, which settings keep for the room's
  // access options, as before.
  const spaceId = useAtomValue(userRoomProfileAtom)?.spaceId;
  const tag = useRoomCreatorsTag();
  const tagIconSrc = tag.icon && powerTagIconSrc(mediaUrl, tag.icon);

  const [cords, setCords] = useState<RectCords>();

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => setCords(undefined);

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
            isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
            isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
          }}
        >
          <Menu>
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                variant="Surface"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  if (details?.summary.isSpace) {
                    openSpaceSettings(roomId, spaceId, SpaceSettingsPage.PermissionsPage);
                  } else {
                    openRoomSettings(roomId, spaceId, RoomSettingsPage.PermissionsPage);
                  }
                  close();
                  closeProfile();
                }}
              >
                <Text size="B300">Manage Powers</Text>
              </MenuItem>
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="Success"
        outlined
        radii="Pill"
        before={
          cords ? (
            <Icon size="50" src={Icons.ChevronBottom} />
          ) : (
            <PowerColorBadge color={tag.color} />
          )
        }
        after={tagIconSrc ? <PowerIcon size="50" iconSrc={tagIconSrc} /> : undefined}
        onClick={open}
        aria-pressed={!!cords}
      >
        <Text size="B300" truncate>
          {tag.name}
        </Text>
      </Chip>
    </PopOut>
  );
}
