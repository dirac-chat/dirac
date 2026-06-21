import React, { useCallback, useEffect, useState } from 'react';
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
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useRoom } from '../../../hooks/useRoom';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { copyToClipboard } from '../../../utils/dom';
import { getBackfillManager } from '../../message-index/BackfillManager';
import { requestRoomIndexReconcile } from '../../message-index/EncryptedRoomIndexer';
import { getMessageIndexClient } from '../../message-index/MessageIndexClient';
import type { BackfillJob, StoredMessage } from '../../message-index/types';
import {
  ENCRYPTED_SEARCH_DISABLED_REASON,
  useEncryptedSearchAvailability,
} from '../../message-index/useEncryptedSearchAvailability';
import { useRoomIndexStatus } from '../../message-index/useRoomIndexStatus';

type SearchIndexProps = {
  requestClose: () => void;
};

type JobDebugMessages = {
  fromMessage: StoredMessage | null;
  toMessage: StoredMessage | null;
};

function getStoredMessagePreview(message: StoredMessage | null): string {
  if (!message) return 'not indexed or not text';
  if (message.body) return message.body;

  try {
    const content = JSON.parse(message.effective_content_json) as Record<string, unknown>;
    const { body } = content;
    if (typeof body === 'string' && body.trim()) return body;

    const stablePoll = content['m.poll.start'] as Record<string, unknown> | undefined;
    const unstablePoll = content['org.matrix.msc3381.poll.start'] as
      | Record<string, unknown>
      | undefined;
    const poll = stablePoll ?? unstablePoll;
    if (poll && typeof poll === 'object') {
      const question = poll.question as Record<string, unknown> | undefined;
      const text =
        (question?.['m.text'] as string | undefined) ||
        (question?.['org.matrix.msc1767.text'] as string | undefined) ||
        (question?.body as string | undefined);
      if (text && text.trim()) return text;
    }
  } catch {
    // ignore malformed stored content in debug preview
  }

  return 'not indexed or not text';
}

function formatTimestamp(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'unknown';
  return `${new Date(ts).toLocaleString()} (${ts})`;
}

function formatDuration(startTs: number, endTs: number): string {
  const diffMs = Math.max(0, endTs - startTs);
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes}m`);
  return parts.join(' ');
}

function getGapRangeText(job: BackfillJob, details: JobDebugMessages | undefined): string | null {
  if (job.kind !== 'gap') return null;
  const fromTs = details?.fromMessage?.origin_server_ts ?? null;
  const toTs = details?.toMessage?.origin_server_ts ?? null;
  if (fromTs === null || toTs === null) return 'range: unknown';

  const startTs = Math.min(fromTs, toTs);
  const endTs = Math.max(fromTs, toTs);
  return `range: ${formatTimestamp(startTs)} -> ${formatTimestamp(endTs)} (${formatDuration(
    startTs,
    endTs
  )})`;
}

export function SearchIndex({ requestClose }: SearchIndexProps) {
  const mx = useMatrixClient();
  const room = useRoom();
  const { encryptedSearchEnabled, unavailableReason: encryptedSearchUnavailableReason } =
    useEncryptedSearchAvailability();
  const { status, loading, refresh } = useRoomIndexStatus(room.roomId);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [jobs, setJobs] = useState<BackfillJob[]>([]);
  const [syncHeadMessage, setSyncHeadMessage] = useState<StoredMessage | null>(null);
  const [jobMessages, setJobMessages] = useState<Record<number, JobDebugMessages>>({});
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [copiedDebugDump, setCopiedDebugDump] = useState(false);
  const syncHeadEventId = status?.syncHeadEventId ?? null;

  const waitForLatestEventId = useCallback(
    (timeoutMs: number): Promise<string | undefined> => {
      const getLatestEventId = () => {
        const liveEvents = room.getLiveTimeline().getEvents();
        return liveEvents[liveEvents.length - 1]?.getId();
      };

      const immediate = getLatestEventId();
      if (immediate) return Promise.resolve(immediate);

      return new Promise((resolve) => {
        const startedAt = Date.now();
        const timer = window.setInterval(() => {
          const latestEventId = getLatestEventId();
          if (latestEventId) {
            window.clearInterval(timer);
            resolve(latestEventId);
            return;
          }

          if (Date.now() - startedAt >= timeoutMs) {
            window.clearInterval(timer);
            resolve(undefined);
          }
        }, 250);
      });
    },
    [room]
  );

  const refreshJobs = useCallback(() => {
    if (!developerTools) {
      setJobs([]);
      setJobMessages({});
      setSyncHeadMessage(null);
      setJobsLoaded(false);
      return;
    }

    const client = getMessageIndexClient();
    if (!client.isInitialized()) {
      setJobs([]);
      setJobMessages({});
      setSyncHeadMessage(null);
      setJobsLoaded(false);
      return;
    }

    if (!jobsLoaded) {
      setJobsLoading(true);
    }
    Promise.all([
      client.listRoomBackfillJobs(room.roomId),
      syncHeadEventId
        ? client.getStoredMessage(room.roomId, syncHeadEventId)
        : Promise.resolve(null),
    ])
      .then(async ([nextJobs, nextSyncHeadMessage]) => {
        const uniqueEventIds = Array.from(
          new Set(
            nextJobs
              .flatMap((job) => [job.fromEventId, job.toEventId])
              .filter((eventId): eventId is string => !!eventId)
          )
        );
        const messages = await Promise.all(
          uniqueEventIds.map(
            async (eventId) =>
              [eventId, await client.getStoredMessage(room.roomId, eventId)] as const
          )
        );
        const messageMap = new Map<string, StoredMessage | null>(messages);
        const nextJobMessages = Object.fromEntries(
          nextJobs.map((job) => [
            job.jobId,
            {
              fromMessage: job.fromEventId ? messageMap.get(job.fromEventId) ?? null : null,
              toMessage: job.toEventId ? messageMap.get(job.toEventId) ?? null : null,
            },
          ])
        ) as Record<number, JobDebugMessages>;

        setJobs(nextJobs);
        setJobMessages(nextJobMessages);
        setSyncHeadMessage(nextSyncHeadMessage);
        setJobsLoading(false);
        setJobsLoaded(true);
      })
      .catch(() => {
        setJobMessages({});
        setSyncHeadMessage(null);
        setJobsLoading(false);
        setJobsLoaded(true);
      });
  }, [developerTools, jobsLoaded, room.roomId, syncHeadEventId]);

  useEffect(() => {
    refreshJobs();
    if (!developerTools) return undefined;

    const timer = window.setInterval(refreshJobs, 3000);
    return () => {
      window.clearInterval(timer);
    };
  }, [developerTools, refreshJobs]);

  const handleToggleBackfetch = useCallback(
    async (enabled: boolean) => {
      const client = getMessageIndexClient();
      setToggleError(null);

      try {
        let latestEventId: string | undefined;
        if (enabled) {
          latestEventId = await waitForLatestEventId(5_000);

          if (!latestEventId) {
            throw new Error(
              'Cannot enable continuous backfetching yet: room timeline is not ready. Open the room and try again.'
            );
          }
        }

        await client.setBackfetchEnabled(room.roomId, enabled, latestEventId);
        if (enabled) {
          const manager = getBackfillManager(mx);
          manager.start();
          manager.wake();
          requestRoomIndexReconcile(room.roomId);
        }
        refresh();
        refreshJobs();
      } catch (err) {
        setToggleError(err instanceof Error ? err.message : String(err));
      }
    },
    [mx, waitForLatestEventId, room.roomId, refresh, refreshJobs]
  );

  const handleDeleteIndex = useCallback(async () => {
    const client = getMessageIndexClient();
    await client.deleteRoomIndex(room.roomId);
    refresh();
    refreshJobs();
  }, [room.roomId, refresh, refreshJobs]);

  const handleCopyDebugDump = useCallback(() => {
    const payload = {
      roomId: room.roomId,
      roomName: room.name ?? null,
      status,
      syncHead: syncHeadEventId
        ? {
            eventId: syncHeadEventId,
            timestamp: syncHeadMessage?.origin_server_ts ?? null,
            timestampText: formatTimestamp(syncHeadMessage?.origin_server_ts ?? null),
            sender: syncHeadMessage?.sender ?? null,
            preview: getStoredMessagePreview(syncHeadMessage),
          }
        : null,
      jobs: jobs.map((job) => {
        const details = jobMessages[job.jobId];
        return {
          ...job,
          rangeText: getGapRangeText(job, details),
          fromMessage: job.fromEventId
            ? {
                eventId: job.fromEventId,
                timestamp: details?.fromMessage?.origin_server_ts ?? null,
                timestampText: formatTimestamp(details?.fromMessage?.origin_server_ts ?? null),
                sender: details?.fromMessage?.sender ?? null,
                preview: getStoredMessagePreview(details?.fromMessage ?? null),
              }
            : null,
          toMessage: job.toEventId
            ? {
                eventId: job.toEventId,
                timestamp: details?.toMessage?.origin_server_ts ?? null,
                timestampText: formatTimestamp(details?.toMessage?.origin_server_ts ?? null),
                sender: details?.toMessage?.sender ?? null,
                preview: getStoredMessagePreview(details?.toMessage ?? null),
              }
            : null,
        };
      }),
    };
    copyToClipboard(JSON.stringify(payload, null, 2));
    setCopiedDebugDump(true);
    window.setTimeout(() => setCopiedDebugDump(false), 1500);
  }, [jobMessages, jobs, room.name, room.roomId, status, syncHeadEventId, syncHeadMessage]);

  const statusText = status
    ? `${status.eventCount} messages indexed${
        status.isBackwardComplete ? ' (main backfill complete)' : ''
      }`
    : 'Not indexed yet';

  const jobStatusText = status
    ? `Jobs: ${status.pendingJobs} pending, ${status.runningJobs} running, ${
        status.blockedJobs
      } blocked${status.mainJobStatus ? `, main=${status.mainJobStatus}` : ''}`
    : undefined;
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
                {loading ? (
                  <Spinner size="200" variant="Secondary" />
                ) : (
                  <Box direction="Column" gap="100">
                    <Text size="T400">{statusText}</Text>
                    {jobStatusText && (
                      <Text size="T300" priority="300">
                        {jobStatusText}
                      </Text>
                    )}
                  </Box>
                )}
              </Box>

              <Box direction="Column" gap="300">
                <Box alignItems="Center" justifyContent="SpaceBetween">
                  <Text size="T300">Enable continuous backfetching</Text>
                  <Switch
                    variant="Primary"
                    value={status?.backfetchEnabled ?? false}
                    onChange={handleToggleBackfetch}
                    disabled={searchIndexUnavailable}
                  />
                </Box>
                {toggleError && (
                  <Text size="T200" priority="300">
                    {toggleError}
                  </Text>
                )}

                <Box gap="200" wrap="Wrap">
                  {status && status.eventCount > 0 && (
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

              {developerTools && (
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
                  {jobsLoading ? (
                    <Spinner size="200" variant="Secondary" />
                  ) : (
                    <Scroll
                      hideTrack
                      visibility="Hover"
                      size="300"
                      style={{
                        maxHeight: '220px',
                        padding: config.space.S100,
                        borderRadius: config.radii.R300,
                        border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                      }}
                    >
                      <Box direction="Column" gap="100">
                        <Box
                          direction="Column"
                          gap="100"
                          style={{
                            padding: config.space.S100,
                            borderRadius: config.radii.R300,
                            border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                          }}
                        >
                          <Text size="T300">sync_head: {syncHeadEventId ?? 'null'}</Text>
                          <Text size="T200" priority="300">
                            message: {getStoredMessagePreview(syncHeadMessage)}
                          </Text>
                          {syncHeadMessage && (
                            <Text size="T200" priority="300">
                              sender: {syncHeadMessage.sender} | ts:{' '}
                              {syncHeadMessage.origin_server_ts}
                            </Text>
                          )}
                        </Box>
                        {jobs.length === 0 && (
                          <Text size="T300" priority="300">
                            No backfetch jobs found for this room.
                          </Text>
                        )}
                        {jobs.map((job) => {
                          const details = jobMessages[job.jobId];
                          const gapRangeText = getGapRangeText(job, details);
                          return (
                            <Box
                              key={job.jobId}
                              direction="Column"
                              gap="100"
                              style={{
                                padding: config.space.S100,
                                borderRadius: config.radii.R300,
                                border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                              }}
                            >
                              <Text size="T300">
                                #{job.jobId} {job.kind} - {job.status}
                              </Text>
                              <Text size="T200" priority="300">
                                from: {job.fromEventId ?? 'null'}
                              </Text>
                              {job.fromEventId && (
                                <Text size="T200" priority="300">
                                  fromTs:{' '}
                                  {formatTimestamp(details?.fromMessage?.origin_server_ts ?? null)}
                                </Text>
                              )}
                              <Text size="T200" priority="300">
                                to: {job.toEventId ?? 'null'}
                              </Text>
                              {job.toEventId && (
                                <Text size="T200" priority="300">
                                  toTs:{' '}
                                  {formatTimestamp(details?.toMessage?.origin_server_ts ?? null)}
                                </Text>
                              )}
                              {gapRangeText && (
                                <Text size="T200" priority="300">
                                  {gapRangeText}
                                </Text>
                              )}
                              <Text size="T200" priority="300">
                                resume: {job.resumeToken ?? 'null'}
                              </Text>
                              <Text size="T200" priority="300">
                                retryAt: {job.retryAt ?? 'null'} | failures: {job.failureCount}
                              </Text>
                              <Text size="T200" priority="300">
                                scanned: {job.processedEventCount}
                              </Text>
                              <Text size="T200" priority="300">
                                indexed: {job.indexedEventCount} total | {job.indexedMessageCount}{' '}
                                messages | {job.indexedReactionCount} reactions
                              </Text>
                              {job.lastError && (
                                <Text size="T200" priority="300">
                                  error: {job.lastError}
                                </Text>
                              )}
                            </Box>
                          );
                        })}
                      </Box>
                    </Scroll>
                  )}
                </Box>
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
