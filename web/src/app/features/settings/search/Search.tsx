import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  color,
  config,
  Scroll,
  Spinner,
  Switch,
  Text,
  Tooltip,
  TooltipProvider,
  toRem,
} from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { getBackfillManager } from '../../message-index/BackfillManager';
import { requestRoomIndexReconcile } from '../../message-index/EncryptedRoomIndexer';
import { getMessageIndexClient } from '../../message-index/MessageIndexClient';
import type { IndexedRoomStatus } from '../../message-index/types';
import { ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON } from '../../message-index/useEncryptedSearchAvailability';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { IndexRoomPick, IndexRoomPicker } from './IndexRoomPicker';

type IndexedRoomsSectionProps = {
  rooms: IndexedRoomStatus[];
  totalRooms: number;
  page: number;
  pageSize: number;
  loading: boolean;
  canIndex: boolean;
  developerTools: boolean;
  databaseAction: 'delete' | 'reset' | 'rebuild-fts' | null;
  deletingRoomId: string | null;
  togglingRoomId: string | null;
  roomToggleErrors: Record<string, string>;
  onNextPage: () => void;
  onPrevPage: () => void;
  onIndexRoom: () => void;
  onDeleteDatabase: () => Promise<void>;
  onResetIndex: () => Promise<void>;
  onRebuildEventsFts: () => Promise<void>;
  onToggleBackfetch: (roomId: string, enabled: boolean) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
};

type IndexedRoomRowProps = {
  status: IndexedRoomsSectionProps['rooms'][number] & { name: string };
  toggling: boolean;
  deleting: boolean;
  toggleError?: string;
  onToggleBackfetch: (roomId: string, enabled: boolean) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
};

type RowLayout = Record<'grid' | 'info' | 'backfetch' | 'delete', React.CSSProperties>;

// Real and placeholder rows share this layout so every row has the same height
// and the pagination controls never move. Mobile stacks the controls in one
// column so the room name keeps most of the width.
const DESKTOP_ROW_LAYOUT: RowLayout = {
  grid: {
    width: '100%',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 10rem 6rem',
    alignItems: 'center',
    columnGap: config.space.S400,
  },
  info: {},
  backfetch: {},
  delete: {},
};
const MOBILE_ROW_LAYOUT: RowLayout = {
  grid: {
    width: '100%',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: config.space.S300,
    rowGap: config.space.S100,
  },
  info: { gridRow: '1 / span 2' },
  backfetch: { justifyContent: 'flex-end' },
  delete: { justifyContent: 'flex-end' },
};

const useRowLayout = (): RowLayout =>
  useScreenSizeContext() === ScreenSize.Mobile ? MOBILE_ROW_LAYOUT : DESKTOP_ROW_LAYOUT;

function IndexedRoomRow({
  status,
  toggling,
  deleting,
  toggleError,
  onToggleBackfetch,
  onDeleteRoom,
}: IndexedRoomRowProps) {
  const buttonText = deleting ? 'Deleting...' : 'Delete';

  const layout = useRowLayout();

  return (
    <Box
      style={{
        padding: config.space.S200,
        border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
        borderRadius: config.radii.R300,
      }}
    >
      <Box style={layout.grid}>
        <Box direction="Column" gap="100" style={{ minWidth: 0, ...layout.info }}>
          <Text size="T300" truncate title={status.name}>
            {status.name}
          </Text>
          {/* An error replaces the count so the row keeps its height. */}
          {toggleError ? (
            <Text size="T200" truncate title={toggleError} style={{ color: color.Critical.Main }}>
              {toggleError}
            </Text>
          ) : (
            <Text size="T200" priority="300" truncate>
              {status.eventCount} indexed messages
            </Text>
          )}
          <Text size="T200" priority="300" truncate title={status.roomId}>
            {status.roomId}
          </Text>
        </Box>
        <Box alignItems="Center" justifyContent="Center" style={layout.backfetch}>
          <TooltipProvider
            position="Top"
            offset={4}
            tooltip={
              <Tooltip style={{ maxWidth: toRem(240) }}>
                <Text size="T200">
                  First fetches and indexes the room&apos;s full history, then keeps this
                  room&apos;s search index complete by fetching missing messages.
                </Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <Box ref={triggerRef} alignItems="Center" justifyContent="Center" gap="200">
                <Text size="T300">Backfetch</Text>
                <Switch
                  variant="Primary"
                  value={status.backfetchEnabled}
                  onChange={(enabled) => onToggleBackfetch(status.roomId, enabled)}
                  disabled={toggling}
                />
              </Box>
            )}
          </TooltipProvider>
        </Box>
        <Box alignItems="Center" justifyContent="Center" style={layout.delete}>
          <TooltipProvider
            position="Top"
            offset={4}
            tooltip={
              <Tooltip style={{ maxWidth: toRem(220) }}>
                <Text size="T200">
                  Deletes this room&apos;s indexed search data and backfetch jobs only.
                </Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <Button
                ref={triggerRef}
                size="300"
                variant="Critical"
                fill="Soft"
                outlined
                radii="300"
                disabled={deleting}
                onClick={() => onDeleteRoom(status.roomId)}
              >
                <Text size="T200">{buttonText}</Text>
              </Button>
            )}
          </TooltipProvider>
        </Box>
      </Box>
    </Box>
  );
}

function IndexedRoomPlaceholderRow() {
  const layout = useRowLayout();

  return (
    <Box
      aria-hidden
      style={{
        padding: config.space.S200,
        border: `${config.borderWidth.B300} solid transparent`,
        borderRadius: config.radii.R300,
        visibility: 'hidden',
      }}
    >
      <Box style={layout.grid}>
        <Box direction="Column" gap="100" style={{ minWidth: 0, ...layout.info }}>
          <Text size="T300" truncate>
            Placeholder room
          </Text>
          <Text size="T200" priority="300" truncate>
            000 indexed messages
          </Text>
          <Text size="T200" priority="300" truncate>
            !placeholder:example.org
          </Text>
        </Box>
        <Box alignItems="Center" justifyContent="Center" style={layout.backfetch}>
          <Box alignItems="Center" justifyContent="Center" gap="200">
            <Text size="T300">Backfetch</Text>
            <Switch variant="Primary" value />
          </Box>
        </Box>
        <Box alignItems="Center" justifyContent="Center" style={layout.delete}>
          <Button size="300" variant="Critical" fill="Soft" outlined radii="300">
            <Text size="T200">Delete</Text>
          </Button>
        </Box>
      </Box>
    </Box>
  );
}

function IndexedRoomsSection({
  rooms,
  totalRooms,
  page,
  pageSize,
  loading,
  canIndex,
  developerTools,
  databaseAction,
  deletingRoomId,
  togglingRoomId,
  roomToggleErrors,
  onNextPage,
  onPrevPage,
  onIndexRoom,
  onDeleteDatabase,
  onResetIndex,
  onRebuildEventsFts,
  onToggleBackfetch,
  onDeleteRoom,
}: IndexedRoomsSectionProps) {
  const mx = useMatrixClient();

  const roomItems = useMemo(
    () =>
      rooms.map((status) => {
        const room = mx.getRoom(status.roomId);
        return {
          ...status,
          name: room?.name ?? status.roomId,
        };
      }),
    [mx, rooms]
  );
  const pageStart = totalRooms === 0 ? 0 : page * pageSize + 1;
  const pageEnd = Math.min((page + 1) * pageSize, totalRooms);
  const hasPrevPage = page > 0;
  const hasNextPage = pageEnd < totalRooms;
  const placeholderCount = Math.max(0, pageSize - roomItems.length);
  const placeholderSlots = Array.from(
    { length: placeholderCount },
    (_value, offset) => `slot-${offset + 1}`
  );
  const indexRoomButton = canIndex && (
    <Button
      size="300"
      variant="Primary"
      fill="Soft"
      outlined
      radii="300"
      disabled={databaseAction !== null}
      onClick={onIndexRoom}
    >
      <Text size="T200">Index a Room</Text>
    </Button>
  );

  let content;
  if (loading) {
    content = (
      <Box
        justifyContent="Center"
        alignItems="Center"
        style={{ padding: `${config.space.S400} 0` }}
      >
        <Spinner size="200" variant="Secondary" />
      </Box>
    );
  } else if (roomItems.length === 0) {
    content = (
      <Box
        direction="Column"
        justifyContent="Center"
        alignItems="Center"
        gap="300"
        style={{ padding: `${config.space.S400} 0` }}
      >
        <Text size="T300" priority="300" align="Center">
          No rooms have been indexed on this device yet.
        </Text>
        {indexRoomButton}
      </Box>
    );
  } else {
    content = (
      <Box direction="Column" gap="200">
        {roomItems.map((status) => (
          <IndexedRoomRow
            key={status.roomId}
            status={status}
            toggling={togglingRoomId === status.roomId}
            deleting={deletingRoomId === status.roomId}
            toggleError={roomToggleErrors[status.roomId]}
            onToggleBackfetch={onToggleBackfetch}
            onDeleteRoom={onDeleteRoom}
          />
        ))}
        {placeholderSlots.map((slotId) => (
          <IndexedRoomPlaceholderRow key={slotId} />
        ))}
      </Box>
    );
  }

  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="L400">Indexed Rooms</Text>
        {totalRooms > 0 && (
          <Text size="T200" priority="300">
            {pageStart}-{pageEnd} of {totalRooms}
          </Text>
        )}
      </Box>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="300"
      >
        {developerTools && (
          <Box gap="200" wrap="Wrap">
            <TooltipProvider
              position="Top"
              offset={4}
              tooltip={
                <Tooltip style={{ maxWidth: toRem(240) }}>
                  <Text size="T200">
                    Deletes the entire search database, including all indexed rooms, messages, and
                    backfetch jobs.
                  </Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="400"
                  variant="Critical"
                  fill="Soft"
                  outlined
                  radii="300"
                  disabled={databaseAction !== null}
                  onClick={onDeleteDatabase}
                >
                  <Text size="T300">
                    {databaseAction === 'delete' ? 'Deleting Search DB...' : 'Delete Search DB'}
                  </Text>
                </Button>
              )}
            </TooltipProvider>
            <TooltipProvider
              position="Top"
              offset={4}
              tooltip={
                <Tooltip style={{ maxWidth: toRem(240) }}>
                  <Text size="T200">
                    Deletes the entire search database, then restores backfetch for rooms that had
                    it enabled so reindexing resumes automatically.
                  </Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="400"
                  variant="Secondary"
                  fill="Soft"
                  outlined
                  radii="300"
                  disabled={databaseAction !== null}
                  onClick={onResetIndex}
                >
                  <Text size="T300">
                    {databaseAction === 'reset'
                      ? 'Resetting Search Index...'
                      : 'Reset Search Index'}
                  </Text>
                </Button>
              )}
            </TooltipProvider>
            <TooltipProvider
              position="Top"
              offset={4}
              tooltip={
                <Tooltip style={{ maxWidth: toRem(240) }}>
                  <Text size="T200">
                    Rebuilds the encrypted search FTS index from the stored event rows without
                    deleting the search database.
                  </Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="400"
                  variant="Secondary"
                  fill="Soft"
                  outlined
                  radii="300"
                  disabled={databaseAction !== null}
                  onClick={onRebuildEventsFts}
                >
                  <Text size="T300">
                    {databaseAction === 'rebuild-fts'
                      ? 'Rebuilding Search FTS...'
                      : 'Rebuild Search FTS'}
                  </Text>
                </Button>
              )}
            </TooltipProvider>
          </Box>
        )}
        {content}
        {!loading && totalRooms > 0 && (
          <Box justifyContent="End" gap="200">
            {indexRoomButton && <Box grow="Yes">{indexRoomButton}</Box>}
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              disabled={!hasPrevPage}
              onClick={onPrevPage}
            >
              <Text size="T200">Previous</Text>
            </Button>
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              disabled={!hasNextPage}
              onClick={onNextPage}
            >
              <Text size="T200">Next</Text>
            </Button>
          </Box>
        )}
      </SequenceCard>
    </Box>
  );
}

type SearchProps = {
  requestClose: () => void;
};

export function Search({ requestClose }: SearchProps) {
  const PAGE_SIZE = 4;
  const mx = useMatrixClient();
  const [encryptedSearchIndex, setEncryptedSearchIndex] = useSetting(
    settingsAtom,
    'encryptedSearchIndex'
  );
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const [opfsSupported, setOpfsSupported] = useState<boolean | null>(null);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  const [indexedRooms, setIndexedRooms] = useState<IndexedRoomStatus[]>([]);
  const [indexedRoomTotal, setIndexedRoomTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [deletingRoomId, setDeletingRoomId] = useState<string | null>(null);
  const [togglingRoomId, setTogglingRoomId] = useState<string | null>(null);
  const [roomToggleErrors, setRoomToggleErrors] = useState<Record<string, string>>({});
  const [databaseAction, setDatabaseAction] = useState<'delete' | 'reset' | 'rebuild-fts' | null>(
    null
  );
  const [indexRoomPickerOpen, setIndexRoomPickerOpen] = useState(false);
  const [indexRoomPick, setIndexRoomPick] = useState<IndexRoomPick>();
  const [refreshKey, setRefreshKey] = useState(0);

  const waitForLatestEventId = useCallback(
    (roomId: string, timeoutMs: number): Promise<string | undefined> => {
      const getLatestEventId = () => {
        const room = mx.getRoom(roomId);
        const liveEvents = room?.getLiveTimeline().getEvents();
        return liveEvents?.[liveEvents.length - 1]?.getId();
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
    [mx]
  );

  const refreshIndexedRooms = useCallback(() => {
    const client = getMessageIndexClient();
    if (!client.isInitialized() || !encryptedSearchIndex) {
      setIndexedRooms([]);
      setIndexedRoomTotal(0);
      setRoomsLoading(false);
      setRoomsLoaded(false);
      return;
    }

    if (!roomsLoaded) {
      setRoomsLoading(true);
    }
    client
      .listIndexedRooms(PAGE_SIZE, page * PAGE_SIZE)
      .then(({ rooms, total }) => {
        const maxPage = total > 0 ? Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) : 0;
        if (page > maxPage) {
          setPage(maxPage);
          return;
        }
        setIndexedRooms(rooms);
        setIndexedRoomTotal(total);
        setRoomsLoading(false);
        setRoomsLoaded(true);
      })
      .catch(() => {
        setRoomsLoading(false);
      });
  }, [PAGE_SIZE, encryptedSearchIndex, page, roomsLoaded]);

  useEffect(() => {
    let cancelled = false;
    const userId = mx.getUserId();
    if (!userId) {
      setOpfsSupported(null);
      return () => {
        cancelled = true;
      };
    }

    const client = getMessageIndexClient();
    client
      .init(userId)
      .then(() => {
        if (cancelled) return;
        const supported = client.isPersistentStorageAvailable();
        setOpfsSupported(supported);
        if (!supported) {
          setIndexedRooms([]);
          setIndexedRoomTotal(0);
          setRoomsLoaded(false);
          return;
        }

        if (encryptedSearchIndex) {
          refreshIndexedRooms();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setOpfsSupported(null);
      });

    return () => {
      cancelled = true;
    };
  }, [mx, encryptedSearchIndex, setEncryptedSearchIndex, refreshIndexedRooms]);

  useEffect(() => {
    if (!encryptedSearchIndex) {
      setRoomsLoaded(false);
      setRoomsLoading(false);
      setIndexedRoomTotal(0);
      setPage(0);
      return undefined;
    }

    refreshIndexedRooms();
    const timer = window.setInterval(refreshIndexedRooms, 3000);
    return () => {
      window.clearInterval(timer);
    };
    // refreshKey requests an immediate refresh of whatever page is current.
  }, [encryptedSearchIndex, refreshIndexedRooms, refreshKey]);

  const handleDeleteRoom = useCallback(
    async (roomId: string) => {
      const client = getMessageIndexClient();
      setDeletingRoomId(roomId);
      try {
        await client.deleteRoomIndex(roomId);
        const nextPage = indexedRooms.length === 1 && page > 0 ? page - 1 : page;
        if (nextPage !== page) {
          setPage(nextPage);
        } else {
          refreshIndexedRooms();
        }
      } finally {
        setDeletingRoomId(null);
      }
    },
    [indexedRooms.length, page, refreshIndexedRooms]
  );

  const clearRoomToggleError = useCallback((roomId: string) => {
    setRoomToggleErrors((current) => {
      if (!(roomId in current)) return current;
      const next = { ...current };
      delete next[roomId];
      return next;
    });
  }, []);

  const setRoomBackfetch = useCallback(
    async (roomId: string, enabled: boolean) => {
      const client = getMessageIndexClient();
      let latestEventId: string | undefined;
      if (enabled) {
        latestEventId = await waitForLatestEventId(roomId, 5_000);

        if (!latestEventId) {
          throw new Error(
            'Cannot enable continuous backfetching yet: room timeline is not ready. Open the room and try again.'
          );
        }
      }

      await client.setBackfetchEnabled(roomId, enabled, latestEventId);
      if (enabled) {
        const manager = getBackfillManager(mx);
        manager.start();
        manager.wake();
        requestRoomIndexReconcile(roomId);
      }
    },
    [mx, waitForLatestEventId]
  );

  const handleToggleBackfetch = useCallback(
    async (roomId: string, enabled: boolean) => {
      setTogglingRoomId(roomId);
      clearRoomToggleError(roomId);

      try {
        await setRoomBackfetch(roomId, enabled);
        refreshIndexedRooms();
      } catch (err) {
        setRoomToggleErrors((current) => ({
          ...current,
          [roomId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setTogglingRoomId((current) => (current === roomId ? null : current));
      }
    },
    [clearRoomToggleError, refreshIndexedRooms, setRoomBackfetch]
  );

  const handlePickRoom = useCallback(
    async (roomId: string) => {
      const roomName = mx.getRoom(roomId)?.name ?? roomId;
      setIndexRoomPick({ roomId, roomName });
      try {
        await setRoomBackfetch(roomId, true);
      } catch (err) {
        // Reopen the picker if it was dismissed meanwhile, so the failure is seen.
        setIndexRoomPick({
          roomId,
          roomName,
          error: err instanceof Error ? err.message : String(err),
        });
        setIndexRoomPickerOpen(true);
        return;
      }
      clearRoomToggleError(roomId);
      setIndexRoomPick(undefined);
      setIndexRoomPickerOpen(false);

      // Show the page the picked room landed on. Backfetch is already enabled,
      // so a failed lookup only skips the jump.
      const position = await getMessageIndexClient()
        .getIndexedRoomPosition(roomId)
        .catch(() => null);
      if (position !== null) setPage(Math.floor(position / PAGE_SIZE));
      setRefreshKey((key) => key + 1);
    },
    [PAGE_SIZE, clearRoomToggleError, mx, setRoomBackfetch]
  );

  const closeIndexRoomPicker = useCallback(() => {
    setIndexRoomPickerOpen(false);
    // A pick still in flight keeps running and reports back when it settles.
    setIndexRoomPick((current) => (current?.error ? undefined : current));
  }, []);

  const reinitializeDatabase = useCallback(async () => {
    const userId = mx.getUserId();
    if (!userId)
      throw new Error('Cannot reinitialize search index database without a logged in user.');
    const client = getMessageIndexClient();
    await client.close();
    await client.init(userId);
  }, [mx]);

  const handleDeleteDatabase = useCallback(async () => {
    const client = getMessageIndexClient();
    setDatabaseAction('delete');
    setRoomToggleErrors({});
    try {
      await client.deleteDatabase();
      await reinitializeDatabase();
      setIndexedRooms([]);
      setIndexedRoomTotal(0);
      setPage(0);
      setRoomsLoaded(false);
    } finally {
      setDatabaseAction(null);
    }
  }, [reinitializeDatabase]);

  const handleResetIndex = useCallback(async () => {
    const client = getMessageIndexClient();
    setDatabaseAction('reset');
    setRoomToggleErrors({});
    try {
      // Size the query from a fresh total; the polled one can be stale.
      const { total } = await client.listIndexedRooms(1, 0);
      const { rooms } = await client.listIndexedRooms(Math.max(total, 1), 0);
      const enabledRoomIds = rooms
        .filter((room) => room.backfetchEnabled)
        .map((room) => room.roomId);

      await client.deleteDatabase();
      await reinitializeDatabase();

      await Promise.all(
        enabledRoomIds.map(async (roomId) => {
          const latestEventId = await waitForLatestEventId(roomId, 5_000);
          if (!latestEventId) return;
          await client.setBackfetchEnabled(roomId, true, latestEventId);
          requestRoomIndexReconcile(roomId);
        })
      );

      if (enabledRoomIds.length > 0) {
        const manager = getBackfillManager(mx);
        manager.start();
        manager.wake();
      }

      setIndexedRooms([]);
      setIndexedRoomTotal(0);
      setPage(0);
      setRoomsLoaded(false);
      refreshIndexedRooms();
    } finally {
      setDatabaseAction(null);
    }
  }, [mx, reinitializeDatabase, refreshIndexedRooms, waitForLatestEventId]);

  const handleRebuildEventsFts = useCallback(async () => {
    const client = getMessageIndexClient();
    setDatabaseAction('rebuild-fts');
    try {
      await client.rebuildEventsFts();
      refreshIndexedRooms();
    } finally {
      setDatabaseAction(null);
    }
  }, [refreshIndexedRooms]);

  const handleNextPage = useCallback(() => {
    setPage((current) => current + 1);
  }, []);

  const handlePrevPage = useCallback(() => {
    setPage((current) => Math.max(0, current - 1));
  }, []);

  const description =
    opfsSupported === false
      ? ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON
      : 'Index messages from encrypted rooms locally to enable search. Disabling this stops all indexing but does not delete existing data.';

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Search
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
            <Box direction="Column" gap="300">
              <Box direction="Column" gap="100">
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                >
                  <SettingTile
                    title="Encrypted Room Search Index"
                    description={description}
                    after={
                      <Switch
                        variant="Primary"
                        value={opfsSupported === false ? false : encryptedSearchIndex}
                        onChange={setEncryptedSearchIndex}
                        disabled={opfsSupported === false}
                      />
                    }
                  />
                </SequenceCard>
              </Box>

              {encryptedSearchIndex && (
                <IndexedRoomsSection
                  rooms={indexedRooms}
                  totalRooms={indexedRoomTotal}
                  page={page}
                  pageSize={PAGE_SIZE}
                  loading={roomsLoading && !roomsLoaded}
                  canIndex={opfsSupported === true}
                  developerTools={developerTools}
                  databaseAction={databaseAction}
                  deletingRoomId={deletingRoomId}
                  togglingRoomId={togglingRoomId}
                  roomToggleErrors={roomToggleErrors}
                  onNextPage={handleNextPage}
                  onPrevPage={handlePrevPage}
                  onIndexRoom={() => setIndexRoomPickerOpen(true)}
                  onDeleteDatabase={handleDeleteDatabase}
                  onResetIndex={handleResetIndex}
                  onRebuildEventsFts={handleRebuildEventsFts}
                  onToggleBackfetch={handleToggleBackfetch}
                  onDeleteRoom={handleDeleteRoom}
                />
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
      {indexRoomPickerOpen && encryptedSearchIndex && (
        <IndexRoomPicker
          pick={indexRoomPick}
          onPick={handlePickRoom}
          requestClose={closeIndexRoomPicker}
        />
      )}
    </Page>
  );
}
