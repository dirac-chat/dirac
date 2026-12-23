import React, { useCallback, useMemo, useState, useId } from 'react';
import {
  Box,
  Button,
  color,
  config,
  Header,
  Icon,
  Icons,
  Scroll,
  Spinner,
  Switch,
  Text,
} from 'folds';
import { Page, PageContent } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { useSettingsRoom } from '../../common-settings/settingsRoom';
import { useSetting, useTimeZone } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { TimeZone, timeDateAndTime } from '../../../utils/time';
import { copyToClipboard } from '../../../utils/dom';
import { useCommand } from '../../../../backend/hooks';
import type { HistoryState } from '../../../../backend/protocol.gen';
import {
  ENCRYPTED_SEARCH_DISABLED_REASON,
  useEncryptedSearchAvailability,
  useRoomIndexStatus,
} from '../../message-search/searchIndex';

type SearchIndexProps = {
  requestClose: () => void;
};

// In the date and time formats and the zone chosen in Settings > General,
// with the raw value beside it.
function formatTimestamp(
  ts: number | null | undefined,
  dateFormatString: string,
  hour24Clock: boolean,
  zone: TimeZone
): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'unknown';
  return `${timeDateAndTime(ts, dateFormatString, hour24Clock, zone)} (${ts})`;
}

const HISTORY_TEXT: Record<HistoryState, string> = {
  notPicked: '',
  fetching: ' (fetching history)',
  retrying: ' (fetching history, trying again)',
  complete: ' (history complete)',
  incomplete: ' (history fetched, some messages missing)',
};

export function SearchIndex({ requestClose }: SearchIndexProps) {
  const id = useId();
  const { roomId, summary } = useSettingsRoom();
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const timeZone = useTimeZone();
  const stamp = (ts: number | null | undefined) =>
    formatTimestamp(ts, dateFormatString, hour24Clock, timeZone);
  const room = useMemo(() => ({ roomId, name: summary.name }), [roomId, summary.name]);
  const command = useCommand();
  const {
    encryptedSearchEnabled,
    loading,
    unavailableReason: encryptedSearchUnavailableReason,
  } = useEncryptedSearchAvailability();
  const { status, roomsKnown } = useRoomIndexStatus(room.roomId);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const progress = status?.progress;
  const gap = progress?.nextGap;
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [copiedDebugDump, setCopiedDebugDump] = useState(false);

  const handleToggleBackfetch = useCallback(
    async (enabled: boolean) => {
      setToggleError(null);
      try {
        await command('search.pickRoom', { roomId: room.roomId, picked: enabled });
      } catch (err) {
        setToggleError(err instanceof Error ? err.message : String(err));
      }
    },
    [command, room.roomId]
  );

  const handleDeleteIndex = useCallback(async () => {
    await command('search.forgetRoom', { roomId: room.roomId });
  }, [command, room.roomId]);

  const handleCopyDebugDump = useCallback(() => {
    const payload = { roomId: room.roomId, roomName: room.name ?? null, status: status ?? null };
    copyToClipboard(JSON.stringify(payload, null, 2));
    setCopiedDebugDump(true);
    window.setTimeout(() => setCopiedDebugDump(false), 1500);
  }, [room.name, room.roomId, status]);

  const statusText = status
    ? `${status.messages} messages indexed${HISTORY_TEXT[status.history]}`
    : 'Not indexed yet';

  // As v1.9.3 offered: delete the room's index, and fetch its history again.
  const missingText =
    status && status.missing > 0
      ? `${
          status.missing === 1
            ? '1 message could not be read: it waited too long for its keys and was let go.'
            : `${status.missing} messages could not be read: they waited too long for their keys and were let go.`
        } To fetch them again, delete the index, then enable continuous backfetching.`
      : undefined;

  const jobStatusText =
    status && status.waitingForKeys > 0
      ? `${status.waitingForKeys} messages wait for their keys`
      : status?.error;
  const searchIndexUnavailableReason = encryptedSearchEnabled
    ? encryptedSearchUnavailableReason
    : ENCRYPTED_SEARCH_DISABLED_REASON;
  const searchIndexUnavailable = !!searchIndexUnavailableReason;

  return (
    <Page>
      <Header
        style={{
          padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
          borderBottomWidth: config.borderWidth.B300,
        }}
        variant="Surface"
        size="500"
      >
        <Box grow="Yes" alignItems="Center" gap="200">
          <Text size="H3" truncate>
            Search Index
          </Text>
        </Box>
        <SettingsHeaderClose onClick={requestClose} />
      </Header>

      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <Box direction="Column" gap="700">
              <Box direction="Column" gap="200">
                <Text size="T300" priority="300">
                  Room
                </Text>
                <Text size="T400">{room.name ?? room.roomId}</Text>
              </Box>

              {searchIndexUnavailable && (
                <Box
                  style={{
                    padding: config.space.S300,
                    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                    borderRadius: config.radii.R300,
                  }}
                  direction="Column"
                  gap="200"
                >
                  <Box alignItems="Center" gap="200">
                    <Icon size="200" src={Icons.Warning} />
                    <Text size="T300">Encrypted search is unavailable in this tab.</Text>
                  </Box>
                  <Text size="T200" priority="300">
                    {searchIndexUnavailableReason}
                  </Text>
                </Box>
              )}

              <Box direction="Column" gap="200">
                <Text size="T300" priority="300">
                  Index Status
                </Text>
                {loading && <Spinner size="200" variant="Secondary" />}
                {roomsKnown && (
                  <Box direction="Column" gap="100">
                    <Text size="T400">{statusText}</Text>
                    {jobStatusText && (
                      <Text size="T300" priority="300">
                        {jobStatusText}
                      </Text>
                    )}
                    {missingText && (
                      <Text size="T300" priority="300">
                        {missingText}
                      </Text>
                    )}
                  </Box>
                )}
              </Box>

              <Box direction="Column" gap="300">
                {roomsKnown && (
                  <Box alignItems="Center" justifyContent="SpaceBetween">
                    <Text id={`${id}backfetch`} size="T300">
                      Enable continuous backfetching
                    </Text>
                    <Switch
                      aria-labelledby={`${id}backfetch`}
                      variant="Primary"
                      value={status?.picked ?? false}
                      onChange={handleToggleBackfetch}
                      disabled={searchIndexUnavailable}
                    />
                  </Box>
                )}
                {toggleError && (
                  <Text size="T200" priority="300">
                    {toggleError}
                  </Text>
                )}

                <Box gap="200" wrap="Wrap">
                  {status && (status.messages > 0 || status.missing > 0) && (
                    <Button
                      size="300"
                      variant="Critical"
                      fill="Soft"
                      outlined
                      radii="300"
                      onClick={handleDeleteIndex}
                      disabled={searchIndexUnavailable}
                    >
                      <Text size="T200">Delete index</Text>
                    </Button>
                  )}
                </Box>
              </Box>

              {developerTools && roomsKnown && (
                <Box direction="Column" gap="200">
                  <Box alignItems="Center" justifyContent="SpaceBetween" gap="200" wrap="Wrap">
                    <Text size="T300" priority="300">
                      Developer Tools
                    </Text>
                    <Button
                      size="300"
                      variant="Secondary"
                      fill="Soft"
                      radii="300"
                      onClick={handleCopyDebugDump}
                    >
                      <Text size="T200">{copiedDebugDump ? 'Copied' : 'Copy Debug JSON'}</Text>
                    </Button>
                  </Box>
                  <Box
                    direction="Column"
                    gap="100"
                    style={{
                      padding: config.space.S200,
                      borderRadius: config.radii.R300,
                      border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                    }}
                  >
                    <Text size="T200" priority="300">
                      history: {status?.history ?? 'notPicked'}
                    </Text>
                    <Text size="T200" priority="300">
                      oldest: {stamp(status?.oldest)}
                    </Text>
                    <Text size="T200" priority="300">
                      newest: {stamp(status?.newest)}
                    </Text>
                    <Text size="T200" priority="300">
                      waiting for keys: {status?.waitingForKeys ?? 0}
                    </Text>
                    {progress && (
                      <>
                        <Text size="T200" priority="300">
                          Sync head: {progress.headEvent ?? 'unknown'} ({stamp(progress.headTs)})
                        </Text>
                        <Text size="T200" priority="300">
                          Backfetch resume position: {progress.backToken ?? 'none'}
                        </Text>
                        <Text size="T200" priority="300">
                          Pending gaps: {progress.pendingGaps}
                        </Text>
                        {gap && (
                          <Text size="T200" priority="300">
                            Next gap ends at {gap.stopEvent} ({stamp(gap.stopTs)}). Resume position:{' '}
                            {gap.token ?? 'none'}
                          </Text>
                        )}
                        <Text size="T200" priority="300">
                          Fetch failures: {progress.failures}
                        </Text>
                        {progress.retryAt !== null && (
                          <Text size="T200" priority="300">
                            Next retry: {stamp(progress.retryAt)}
                          </Text>
                        )}
                      </>
                    )}
                    {status?.error && (
                      <Text size="T200" priority="300">
                        error: {status.error}
                      </Text>
                    )}
                  </Box>
                </Box>
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
