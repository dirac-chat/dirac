import {
  Box,
  Button,
  Chip,
  config,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Spinner,
  Text,
  toRem,
} from 'folds';
import React, { MouseEventHandler, useCallback, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { useAtomValue } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import { PowerColorBadge, PowerIcon } from '../power';
import { IPowerLevels, useGetMemberPowerLevel } from '../../hooks/usePowerLevels';
import { getPowers } from '../../hooks/usePowerLevelTags';
import { stopPropagation } from '../../utils/keyboard';
import { StateEvent } from '../../../types/matrix/room';
import { CutoutCard } from '../cutout-card';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { BreakWord } from '../../styles/Text.css';
import { useGetPowerTag, usePowerTags } from '../../hooks/usePowerTags';
import { powerTagIconSrc } from '../../utils/powerTagIcon';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useProfileRoom } from './context';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useOpenSpaceSettings } from '../../state/hooks/spaceSettings';
import { SpaceSettingsPage } from '../../state/spaceSettings';
import { useCloseUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { userRoomProfileAtom } from '../../state/userRoomProfile';
import { useMemberPowerCompare } from '../../hooks/useMemberPowerCompare';
import { PopOut } from '../popout';

type SelfDemoteAlertProps = {
  power: number;
  onCancel: () => void;
  onChange: (power: number) => void;
};
function SelfDemoteAlert({ power, onCancel, onChange }: SelfDemoteAlertProps) {
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="self-demotion"
      requestClose={onCancel}
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: onCancel,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
      }}
    >
      <Dialog variant="Surface">
        <Header
          style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">Self Demotion</Text>
          </Box>
          <IconButton size="300" onClick={onCancel} radii="300" aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="500">
          <Box direction="Column" gap="200">
            <Text priority="400">
              You are about to demote yourself! You will not be able to regain this power yourself.
              Are you sure?
            </Text>
          </Box>
          <Box direction="Column" gap="200">
            <Button type="submit" variant="Warning" onClick={() => onChange(power)}>
              <Text size="B400">Demote</Text>
            </Button>
          </Box>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}

type SharedPowerAlertProps = {
  power: number;
  onCancel: () => void;
  onChange: (power: number) => void;
};
function SharedPowerAlert({ power, onCancel, onChange }: SharedPowerAlertProps) {
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="shared-power"
      requestClose={onCancel}
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: onCancel,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
      }}
    >
      <Dialog variant="Surface">
        <Header
          style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">Shared Power</Text>
          </Box>
          <IconButton size="300" onClick={onCancel} radii="300" aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="500">
          <Box direction="Column" gap="200">
            <Text priority="400">
              You are promoting the user to have the same power as yourself! You will not be able to
              change their power afterward. Are you sure?
            </Text>
          </Box>
          <Box direction="Column" gap="200">
            <Button type="submit" variant="Warning" onClick={() => onChange(power)}>
              <Text size="B400">Promote</Text>
            </Button>
          </Box>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}

/**
 * The stored power levels with one user's level changed. A user set to the
 * room's default level is taken off the list, as the default says the same.
 */
export const withUserPower = (
  powerLevels: IPowerLevels,
  userId: string,
  power: number
): IPowerLevels => {
  const users = { ...powerLevels.users };
  if (power === (powerLevels.users_default ?? 0)) delete users[userId];
  else users[userId] = power;
  return { ...powerLevels, users };
};

export function PowerChip({ userId }: { userId: string }) {
  const command = useCommand();
  const mediaUrl = useMediaUrl();
  const { roomId, details, powerLevels, creators } = useProfileRoom();
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  const closeProfile = useCloseUserRoomProfile();
  // The space the profile was opened in, which settings keep for the room's
  // access options, as before.
  const spaceId = useAtomValue(userRoomProfileAtom)?.spaceId;

  const permissions = useRoomPermissions(creators, powerLevels);
  const getMemberPowerLevel = useGetMemberPowerLevel(powerLevels);
  const { hasMorePower } = useMemberPowerCompare(creators, powerLevels);

  const powerLevelTags = usePowerTags(roomId, powerLevels);
  const getMemberPowerTag = useGetPowerTag(roomId, creators, powerLevels);

  const myUserId = useAccount();
  const canChangePowers =
    permissions.stateEvent(StateEvent.RoomPowerLevels, myUserId) &&
    (myUserId === userId ? true : hasMorePower(myUserId, userId));

  const tag = getMemberPowerTag(userId);
  const tagIconSrc = tag.icon && powerTagIconSrc(mediaUrl, tag.icon);

  const [cords, setCords] = useState<RectCords>();

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => setCords(undefined);

  const [powerState, changePower] = useAsyncCallback<undefined, Error, [number]>(
    useCallback(
      async (power: number) => {
        // The change is made to the event as the room has it, not to the copy
        // the room details carry, which has the defaults written out.
        const type = StateEvent.RoomPowerLevels;
        const [stored] = await command('room.getState', { roomId, type, stateKey: '' });
        const content = (stored as { content?: IPowerLevels } | undefined)?.content ?? {};
        await command('room.setState', {
          roomId,
          type,
          stateKey: '',
          content: withUserPower(content, userId, power),
        });
      },
      [command, userId, roomId]
    )
  );
  const changing = powerState.status === AsyncStatus.Loading;
  const error = powerState.status === AsyncStatus.Error;
  const [selfDemote, setSelfDemote] = useState<number>();
  const [sharedPower, setSharedPower] = useState<number>();

  const handlePowerSelect = (power: number): void => {
    close();
    if (!canChangePowers) return;
    if (power === getMemberPowerLevel(userId)) return;

    if (userId === myUserId) {
      setTimeout(() => setSelfDemote(power), 100);
      return;
    }
    if (!creators.has(myUserId) && power === getMemberPowerLevel(myUserId)) {
      setTimeout(() => setSharedPower(power), 100);
      return;
    }

    changePower(power).catch(() => undefined);
  };

  const handleSelfDemote = (power: number) => {
    setSelfDemote(undefined);
    changePower(power).catch(() => undefined);
  };
  const handleSharedPower = (power: number) => {
    setSharedPower(undefined);
    changePower(power).catch(() => undefined);
  };

  return (
    <>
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
              <Box
                direction="Column"
                gap="100"
                style={{ padding: config.space.S100, maxWidth: toRem(200) }}
              >
                {error && (
                  <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
                    <Text size="L400">Error: {powerState.error.name}</Text>
                    <Text className={BreakWord} size="T200">
                      {powerState.error.message}
                    </Text>
                  </CutoutCard>
                )}
                {getPowers(powerLevelTags).map((power) => {
                  const powerTag = powerLevelTags[power];
                  const iconSrc = powerTag.icon && powerTagIconSrc(mediaUrl, powerTag.icon);

                  const selected = getMemberPowerLevel(userId) === power;
                  const canAssignPower = creators.has(myUserId)
                    ? true
                    : power <= getMemberPowerLevel(myUserId);

                  return (
                    <MenuItem
                      key={power}
                      variant={selected ? 'Primary' : 'Surface'}
                      fill="None"
                      size="300"
                      radii="300"
                      aria-disabled={changing || !canChangePowers || !canAssignPower}
                      aria-pressed={selected}
                      before={<PowerColorBadge color={powerTag.color} />}
                      after={iconSrc ? <PowerIcon size="50" iconSrc={iconSrc} /> : undefined}
                      onClick={
                        canChangePowers && canAssignPower
                          ? () => handlePowerSelect(power)
                          : undefined
                      }
                    >
                      <Text size="B300">{powerTag.name}</Text>
                    </MenuItem>
                  );
                })}
              </Box>
              <Line size="300" />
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
          variant={error ? 'Critical' : 'SurfaceVariant'}
          radii="Pill"
          before={
            cords ? (
              <Icon size="50" src={Icons.ChevronBottom} />
            ) : (
              <>
                {!changing && <PowerColorBadge color={tag.color} />}
                {changing && <Spinner size="50" variant="Secondary" fill="Soft" />}
              </>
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
      {typeof selfDemote === 'number' ? (
        <SelfDemoteAlert
          power={selfDemote}
          onCancel={() => setSelfDemote(undefined)}
          onChange={handleSelfDemote}
        />
      ) : null}
      {typeof sharedPower === 'number' ? (
        <SharedPowerAlert
          power={sharedPower}
          onCancel={() => setSharedPower(undefined)}
          onChange={handleSharedPower}
        />
      ) : null}
    </>
  );
}
