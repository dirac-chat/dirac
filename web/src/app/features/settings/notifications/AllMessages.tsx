import React from 'react';
import { Badge, Box, Text } from 'folds';
import { NotificationModeSwitcher } from './NotificationModeSwitcher';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import {
  updateNotificationDefault,
  useGlobalNotificationSettings,
  useSetNotificationSettings,
} from '../../../hooks/useNotificationSettings';
import { NotificationTarget, RegularNotificationLevel } from '../../../notifications/types';

const REGULAR_OPTIONS = [
  { label: 'Notify Loud', value: 'notify_loud' },
  { label: 'Notify Silent', value: 'notify_silent' },
  { label: 'Show Unread', value: 'show_unread' },
  { label: 'Ignore', value: 'ignore' },
] satisfies Array<{ label: string; value: RegularNotificationLevel }>;

type RegularTileProps = {
  title: string;
  target: NotificationTarget;
};
function RegularTile({ title, target }: RegularTileProps) {
  const notificationSettings = useGlobalNotificationSettings();
  const setNotificationSettings = useSetNotificationSettings();

  return (
    <SettingTile
      title={title}
      after={
        <NotificationModeSwitcher
          value={notificationSettings.defaults[target]}
          options={REGULAR_OPTIONS}
          onChange={(value) =>
            setNotificationSettings((current) => updateNotificationDefault(current, target, value))
          }
        />
      }
    />
  );
}

export function AllMessagesNotifications() {
  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="L400">All Messages</Text>
        <Box gap="100">
          <Text size="T200">Badge: </Text>
          <Badge radii="300" variant="Secondary" fill="Solid">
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
        <RegularTile title="1-to-1 Chats" target="dm" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <RegularTile title="1-to-1 Chats (Encrypted)" target="encrypted_dm" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <RegularTile title="Rooms" target="room" />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <RegularTile title="Rooms (Encrypted)" target="encrypted_room" />
      </SequenceCard>
    </Box>
  );
}
