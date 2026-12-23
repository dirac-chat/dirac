import React from 'react';
import { Box, color, Spinner, Text } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../../room-settings/styles.css';
import { SettingTile, SettingSwitch } from '../../../components/setting-tile';
import { useRoomDirectoryVisibility } from '../../../hooks/useRoomDirectoryVisibility';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { JoinRule, StateEvent } from '../../../../types/matrix/room';
import { useAccount } from '../../../../backend/hooks';
import { useRoomStateContent, useSettingsRoom } from '../settingsRoom';
import { ExtendedJoinRules } from '../../../components/JoinRulesSwitcher';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';

type RoomPublishProps = {
  permissions: RoomPermissionsAPI;
};
export function RoomPublish({ permissions }: RoomPublishProps) {
  const userId = useAccount();
  const { roomId, summary } = useSettingsRoom();

  const canEditCanonical = permissions.stateEvent(StateEvent.RoomCanonicalAlias, userId);
  const content = useRoomStateContent<{ join_rule?: string }>(StateEvent.RoomJoinRules);
  const rule: ExtendedJoinRules = (content?.join_rule as ExtendedJoinRules) ?? JoinRule.Invite;

  const { visibility, setVisibility } = useRoomDirectoryVisibility(roomId);

  const [toggleState, toggleVisibility] = useAsyncCallback(setVisibility);

  const toggling = toggleState.status === AsyncStatus.Loading;
  const validRule =
    rule === JoinRule.Public || rule === JoinRule.Knock || rule === 'knock_restricted';

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="Publish to Directory"
        description={
          summary.isSpace
            ? 'List the space in the public directory to make it discoverable by others.'
            : 'List the room in the public directory to make it discoverable by others.'
        }
        after={
          <Box gap="200" alignItems="Center">
            {(visibility.loading || toggling) && <Spinner variant="Secondary" />}
            {visibility.data !== undefined && (
              <SettingSwitch
                value={visibility.data}
                onChange={toggleVisibility}
                disabled={!canEditCanonical || !validRule || toggling || visibility.refreshing}
              />
            )}
          </Box>
        }
      >
        {visibility.error !== undefined && (
          <Text style={{ color: color.Critical.Main }} size="T200">
            {visibility.error instanceof Error
              ? visibility.error.message
              : 'Could not load the directory listing.'}
          </Text>
        )}

        {toggleState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200">
            {(toggleState.error as Error).message}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}
