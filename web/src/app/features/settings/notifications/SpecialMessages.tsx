import React from 'react';
import { Box, Text, Badge } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useUserProfile } from '../../../hooks/useUserProfile';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { NotificationModeSwitcher } from './NotificationModeSwitcher';
import {
  updateSpecialNotificationDefault,
  useGlobalNotificationSettings,
  useSetNotificationSettings,
} from '../../../hooks/useNotificationSettings';
import { SpecialNotificationKind, SpecialNotificationLevel } from '../../../notifications/types';
import { useMatrixClient } from '../../../hooks/useMatrixClient';

const SPECIAL_OPTIONS = [
  { label: 'Notify Loud', value: 'notify_loud' },
  { label: 'Notify Silent', value: 'notify_silent' },
  { label: 'Show Ping', value: 'show_ping' },
  { label: 'Disable', value: 'disable' },
] satisfies Array<{ label: string; value: SpecialNotificationLevel }>;

type SpecialTileProps = {
  title: string;
  kind: SpecialNotificationKind;
};
function SpecialTile({ title, kind }: SpecialTileProps) {
  const notificationSettings = useGlobalNotificationSettings();
  const setNotificationSettings = useSetNotificationSettings();

  return (
    <SettingTile
      title={title}
      after={
        <NotificationModeSwitcher
          value={notificationSettings.specials[kind]}
          options={SPECIAL_OPTIONS}
          onChange={(value) =>
            setNotificationSettings((current) =>
              updateSpecialNotificationDefault(current, kind, value)
            )
          }
        />
      }
    />
  );
}

export function SpecialMessagesNotifications() {
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const { displayName } = useUserProfile(userId);

  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="L400">Special Messages</Text>
        <Box gap="100">
          <Text size="T200">Badge: </Text>
          <Badge radii="300" variant="Success" fill="Solid">
            <Text size="L400">1</Text>
          </Badge>
        </Box>
      </Box>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile title={`Mention User ID ("${userId}")`} kind="user_mention" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile
          title={`Contains Displayname ${displayName ? `("${displayName}")` : ''}`}
          kind="display_name"
        />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile
          title={`Contains Username ("${getMxIdLocalPart(userId)}")`}
          kind="username"
        />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile title="Mention @room" kind="room_mention" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile title="Contains @room" kind="at_room" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SpecialTile title="Keyword Matches" kind="keyword" />
      </SequenceCard>
    </Box>
  );
}
