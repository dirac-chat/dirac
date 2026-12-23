import React, { useCallback, useEffect, useState } from 'react';
import {
  Button,
  color,
  Spinner,
  Text,
  Dialog,
  Header,
  config,
  Box,
  IconButton,
  Icon,
  Icons,
} from 'folds';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../../room-settings/styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { StateEvent } from '../../../../types/matrix/room';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { JsonValue } from '../../../../backend/protocol.gen';
import { useRoomStateContent, useSettingsCreators, useSettingsRoom } from '../settingsRoom';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useCapabilities } from '../../../hooks/useCapabilities';
import { stopPropagation } from '../../../utils/keyboard';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import {
  AdditionalCreatorInput,
  RoomVersionSelector,
  useAdditionalCreators,
} from '../../../components/create-room';
import { useAlive } from '../../../hooks/useAlive';
import { creatorsSupported } from '../../../utils/matrix';
import { BreakWord } from '../../../styles/Text.css';

function RoomUpgradeDialog({ requestClose }: { requestClose: () => void }) {
  const command = useCommand();
  const { roomId, summary } = useSettingsRoom();
  const alive = useAlive();
  const creators = useSettingsCreators();

  const capabilities = useCapabilities();
  const roomVersions = capabilities['m.room_versions'];
  const [selectedRoomVersion, selectRoomVersion] = useState(roomVersions?.default ?? '1');
  useEffect(() => {
    // capabilities load async
    selectRoomVersion(roomVersions?.default ?? '1');
  }, [roomVersions?.default]);

  const allowAdditionalCreators = creatorsSupported(selectedRoomVersion);
  const { additionalCreators, addAdditionalCreator, removeAdditionalCreator } =
    useAdditionalCreators(Array.from(creators));

  const [upgradeState, upgrade] = useAsyncCallback(
    useCallback(
      async (version: string, newAdditionalCreators?: string[]) => {
        const body: Record<string, JsonValue> = { new_version: version };
        if (newAdditionalCreators) body.additional_creators = newAdditionalCreators;
        await command('raw.request', {
          method: 'POST',
          path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/upgrade`,
          body,
        });
      },
      [command, roomId]
    )
  );

  const upgrading = upgradeState.status === AsyncStatus.Loading;

  const handleUpgradeRoom = () => {
    const version = selectedRoomVersion;

    upgrade(version, allowAdditionalCreators ? additionalCreators : undefined)
      .then(() => {
        if (alive()) {
          requestClose();
        }
      })
      // The dialog stays open and shows the homeserver's answer.
      .catch(() => undefined);
  };

  return (
    <DrawerOrModal
      open
      desktopContent
      scope="room-upgrade"
      requestClose={requestClose}
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: requestClose,
        clickOutsideDeactivates: true,
        escapeDeactivates: stopPropagation,
      }}
    >
      <Dialog variant="Surface">
        <Header
          style={{
            padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
            borderBottomWidth: config.borderWidth.B300,
          }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">{summary.isSpace ? 'Space Upgrade' : 'Room Upgrade'}</Text>
          </Box>
          <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
          <Text priority="400" style={{ color: color.Critical.Main }}>
            <b>This action is irreversible!</b>
          </Text>
          <Box direction="Column" gap="100">
            <Text size="L400">Options</Text>
            <RoomVersionSelector
              versions={roomVersions?.available ? Object.keys(roomVersions.available) : ['1']}
              value={selectedRoomVersion}
              onChange={selectRoomVersion}
              disabled={upgrading}
            />
            {allowAdditionalCreators && (
              <SequenceCard
                style={{ padding: config.space.S300 }}
                variant="SurfaceVariant"
                direction="Column"
                gap="500"
              >
                <AdditionalCreatorInput
                  additionalCreators={additionalCreators}
                  onSelect={addAdditionalCreator}
                  onRemove={removeAdditionalCreator}
                  disabled={upgrading}
                />
              </SequenceCard>
            )}
          </Box>
          {upgradeState.status === AsyncStatus.Error && (
            <Text
              role="alert"
              className={BreakWord}
              style={{ color: color.Critical.Main }}
              size="T200"
            >
              {(upgradeState.error as Error).message}
            </Text>
          )}
          <Button
            onClick={handleUpgradeRoom}
            variant="Secondary"
            disabled={upgrading}
            before={upgrading && <Spinner size="200" variant="Secondary" fill="Solid" />}
          >
            <Text size="B400">{summary.isSpace ? 'Upgrade Space' : 'Upgrade Room'}</Text>
          </Button>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}

type RoomUpgradeProps = {
  permissions: RoomPermissionsAPI;
  requestClose: () => void;
};
export function RoomUpgrade({ permissions, requestClose }: RoomUpgradeProps) {
  const userId = useAccount();
  const { summary, details } = useSettingsRoom();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const roomVersion = details.version ?? '1';
  const predecessorRoomId = details.predecessor;
  const replacementRoom = summary.tombstoned ? summary.successor : undefined;
  const tombstoneBody = useRoomStateContent<{ body?: string }>(StateEvent.RoomTombstone)?.body;

  const canUpgrade = permissions.stateEvent(StateEvent.RoomTombstone, userId);

  const openRoom = (roomId: string, eventId?: string) =>
    navigateAfterModalHistory(() => {
      requestClose();
      if (summary.isSpace) navigateSpace(roomId);
      else navigateRoom(roomId, eventId);
    });

  const [prompt, setPrompt] = useState(false);

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title={summary.isSpace ? 'Upgrade Space' : 'Upgrade Room'}
        description={
          replacementRoom
            ? tombstoneBody || `This ${summary.isSpace ? 'space' : 'room'} has been replaced!`
            : `Current version: ${roomVersion}.`
        }
        after={
          <Box alignItems="Center" gap="200">
            {predecessorRoomId && (
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                outlined
                radii="300"
                onClick={() => openRoom(predecessorRoomId, details.predecessorEventId)}
              >
                <Text size="B300">{summary.isSpace ? 'Old Space' : 'Old Room'}</Text>
              </Button>
            )}
            {replacementRoom ? (
              <Button
                size="300"
                variant="Success"
                fill="Solid"
                radii="300"
                onClick={() => openRoom(replacementRoom)}
              >
                <Text size="B300">{summary.isSpace ? 'Open New Space' : 'Open New Room'}</Text>
              </Button>
            ) : (
              <Button
                size="300"
                variant="Secondary"
                fill="Solid"
                radii="300"
                disabled={!canUpgrade}
                onClick={() => setPrompt(true)}
              >
                <Text size="B300">Upgrade</Text>
              </Button>
            )}
          </Box>
        }
      >
        {prompt && <RoomUpgradeDialog requestClose={() => setPrompt(false)} />}
      </SettingTile>
    </SequenceCard>
  );
}
