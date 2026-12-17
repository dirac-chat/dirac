import React from 'react';
import { Box, Text, Scroll } from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SystemNotification } from './SystemNotification';
import { AllMessagesNotifications } from './AllMessages';
import { SpecialMessagesNotifications } from './SpecialMessages';
import { KeywordMessagesNotifications } from './KeywordMessages';
import { BlockedMentionsNotifications } from './BlockedMentions';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { SyncAcrossDevicesTile } from '../../../components/SyncAcrossDevicesTile';
import {
  ROOM_NOTIFICATION_SYNC_COPY,
  useRoomNotificationSyncController,
} from '../../../state/hooks/roomNotificationSync';
import { useRoomNotificationOverrides } from '../../../state/hooks/roomNotificationOverrides';

const overriddenRoomsLine = (count: number): string => {
  if (count === 0) return 'No rooms have custom notification settings';
  return `${count} ${count === 1 ? 'room has' : 'rooms have'} custom notification settings`;
};

// Split out so the count line's re-render on every override change stays off
// the whole notifications page.
function PerRoomOverrides() {
  const syncController = useRoomNotificationSyncController();
  const roomOverrides = useRoomNotificationOverrides();

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Per-Room Overrides</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SyncAcrossDevicesTile
          description={
            'Share the notification settings you set on individual rooms between all your ' +
            'devices through your account. Turn off to keep this device’s room settings ' +
            'independent — for example, mute a room only on mobile. This choice itself applies ' +
            'to this device only. Your global notification levels below are always per device.'
          }
          controller={syncController}
          copy={ROOM_NOTIFICATION_SYNC_COPY}
          scope="room-notifications"
          footer={
            <Text size="T200" priority="400">
              {overriddenRoomsLine(Object.keys(roomOverrides).length)}
            </Text>
          }
        />
      </SequenceCard>
    </Box>
  );
}

type NotificationsProps = {
  requestClose: () => void;
};
export function Notifications({ requestClose }: NotificationsProps) {
  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Notifications
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <SystemNotification />
              <PerRoomOverrides />
              <AllMessagesNotifications />
              <SpecialMessagesNotifications />
              <KeywordMessagesNotifications />
              <BlockedMentionsNotifications />
              <Box direction="Column" gap="100">
                <Text size="L400">Block Messages</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile description='This option has been moved to "Account > Block Users" section.' />
                </SequenceCard>
              </Box>
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
