import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, color } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import type { RoomPrefetch as Choice } from '../../../../backend/protocol.gen';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSettingsRoom } from '../../common-settings/settingsRoom';
import {
  NotificationLevelOption,
  NotificationModeSwitcher,
} from '../../settings/notifications/NotificationModeSwitcher';
import { SequenceCardStyle } from '../styles.css';

const CHOICES: NotificationLevelOption<Choice>[] = [
  { label: 'Default', value: 'default' },
  { label: 'Always', value: 'always' },
  { label: 'Never', value: 'never' },
];

/**
 * The room's own pre-fetch choice, beside the one of Settings → Media &
 * Uploads. Only on hosts with `mediaPrefetch`.
 */
export function RoomPrefetch() {
  const { roomId } = useSettingsRoom();
  const account = useAccount();
  const command = useCommand();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [revision, setRevision] = useState(0);
  const read = useKeptRead<Choice>({
    view: [account, 'prefetch-room', roomId],
    revision,
    read: useCallback(() => command('prefetch.roomChoice', { roomId }), [command, roomId]),
  });
  // The choice as last made here, shown until it is saved and read back.
  const [pending, setPending] = useState<Choice>();
  const [changing, setChanging] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const choice = pending ?? read.data;
  const readError = read.error as { message?: string } | undefined;
  const error = actionError ?? (readError ? readError.message ?? String(readError) : undefined);

  const answered = read.current;
  useEffect(() => {
    if (!changing && answered) setPending(undefined);
  }, [changing, answered]);

  const change = (next: Choice) => {
    setPending(next);
    setChanging(true);
    command('prefetch.setRoomChoice', { roomId, choice: next })
      .then(() => setActionError(undefined))
      .catch((e: { message?: string }) => setActionError(e.message ?? String(e)))
      .finally(() => {
        setRevision((r) => r + 1);
        setChanging(false);
      });
  };

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Pre-fetch</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          stackActions={phone}
          title="Pre-fetch media"
          description="Default follows Settings → Media & Uploads, which leaves out muted, low-priority and large public rooms. Always fetches from this room whatever its size; Never deletes what was fetched from it. Only you see this choice."
          after={
            <NotificationModeSwitcher
              value={choice ?? 'default'}
              options={CHOICES}
              onChange={change}
              changing={changing || choice === undefined}
            />
          }
        />
        {error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            {error}
          </Text>
        )}
      </SequenceCard>
    </Box>
  );
}
