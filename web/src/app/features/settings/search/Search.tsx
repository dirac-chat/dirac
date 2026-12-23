import { backendRuns } from '../../../host/ways';
import React, { useCallback, useEffect, useMemo, useState, useId } from 'react';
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
import { SettingSwitch, SettingTile } from '../../../components/setting-tile';
import { useCommand } from '../../../../backend/hooks';
import type { IndexedRoom } from '../../../../backend/protocol.gen';
import { useRooms, useRoomSummary } from '../../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON,
  indexUnavailableReason,
  useSearchIndexState,
} from '../../message-search/searchIndex';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { IndexRoomPick, IndexRoomPicker } from './IndexRoomPicker';

type IndexedRoomsSectionProps = {
  rooms: IndexedRoom[] | undefined;
  totalRooms: number;
  page: number;
  pageSize: number;
  loading: boolean;
  canIndex: boolean;
  canDeleteRoom: boolean;
  developerTools: boolean;
  databaseAction: 'delete' | 'reset' | null;
  deletingRoomId: string | null;
  togglingRoomId: string | null;
  roomToggleErrors: Record<string, string>;
  onNextPage: () => void;
  onPrevPage: () => void;
  onIndexRoom: () => void;
  onDeleteDatabase: () => Promise<void>;
  onResetIndex: () => Promise<void>;
  onToggleBackfetch: (roomId: string, enabled: boolean) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
};

type IndexedRoomRowProps = {
  status: IndexedRoom;
  toggling: boolean;
  deleting: boolean;
  canDelete: boolean;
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
  canDelete,
  toggleError,
  onToggleBackfetch,
  onDeleteRoom,
}: IndexedRoomRowProps) {
  const id = useId();
  const buttonText = deleting ? 'Deleting...' : 'Delete';
  // The backend's last fetching error, while it tries again.
  const shownError = toggleError ?? status.error;

  const layout = useRowLayout();
  // Follows a rename while the list is open.
  const name = useRoomSummary(status.roomId)?.name ?? status.roomId;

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
          <Text id={`${id}room`} size="T300" truncate title={name}>
            {name}
          </Text>
          {/* An error replaces the count so the row keeps its height. */}
          {shownError ? (
            <Text size="T200" truncate title={shownError} style={{ color: color.Critical.Main }}>
              {shownError}
            </Text>
          ) : (
            <Text size="T200" priority="300" truncate>
              {status.messages} indexed messages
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
                <Text id={`${id}backfetch`} size="T300">
                  Backfetch
                </Text>
                <Switch
                  aria-labelledby={`${id}backfetch ${id}room`}
                  variant="Primary"
                  value={status.picked}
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
                disabled={deleting || !canDelete}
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
  canDeleteRoom,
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
  onToggleBackfetch,
  onDeleteRoom,
}: IndexedRoomsSectionProps) {
  const pageStart = totalRooms === 0 ? 0 : page * pageSize + 1;
  const pageEnd = Math.min((page + 1) * pageSize, totalRooms);
  const hasPrevPage = page > 0;
  const hasNextPage = pageEnd < totalRooms;
  const placeholderCount = Math.max(0, pageSize - (rooms?.length ?? 0));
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
  } else if (rooms?.length === 0) {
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
  } else if (rooms) {
    content = (
      <Box direction="Column" gap="200">
        {rooms.map((status) => (
          <IndexedRoomRow
            key={status.roomId}
            status={status}
            toggling={togglingRoomId === status.roomId || !canIndex}
            deleting={deletingRoomId === status.roomId}
            canDelete={canDeleteRoom}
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
  const command = useCommand();
  const roomStore = useRooms();
  const indexState = useSearchIndexState();
  const encryptedSearchIndex = indexState?.enabled ?? true;
  const roomsKnown = indexState?.roomsKnown === true;
  const storageUnavailable = indexState?.unavailable === 'noStorage';
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const [page, setPage] = useState(0);
  const [deletingRoomId, setDeletingRoomId] = useState<string | null>(null);
  const [togglingRoomId, setTogglingRoomId] = useState<string | null>(null);
  const [roomToggleErrors, setRoomToggleErrors] = useState<Record<string, string>>({});
  const [databaseAction, setDatabaseAction] = useState<'delete' | 'reset' | null>(null);
  const [resetError, setResetError] = useState<string>();
  const [indexRoomPickerOpen, setIndexRoomPickerOpen] = useState(false);
  const [indexRoomPick, setIndexRoomPick] = useState<IndexRoomPick>();

  // Rooms keep their place in the list as their counts change.
  const allRooms = useMemo(
    () =>
      [...(indexState?.rooms ?? [])].sort((a, b) =>
        a.roomId < b.roomId ? -1 : Number(a.roomId > b.roomId)
      ),
    [indexState]
  );
  const indexedRoomTotal = allRooms.length;
  const maxPage = Math.max(0, Math.ceil(indexedRoomTotal / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, maxPage);
  const indexedRooms = useMemo(
    () => allRooms.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE),
    [allRooms, currentPage]
  );

  const setEncryptedSearchIndex = useCallback(
    (enabled: boolean) => {
      command('search.setIndexing', { enabled, onlyIfUnset: false }).catch(() => undefined);
    },
    [command]
  );

  const handleDeleteRoom = useCallback(
    async (roomId: string) => {
      setDeletingRoomId(roomId);
      try {
        await command('search.forgetRoom', { roomId });
      } finally {
        setDeletingRoomId(null);
      }
    },
    [command]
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
    async (roomId: string, picked: boolean) => {
      await command('search.pickRoom', { roomId, picked });
    },
    [command]
  );

  const handleToggleBackfetch = useCallback(
    async (roomId: string, enabled: boolean) => {
      setTogglingRoomId(roomId);
      clearRoomToggleError(roomId);

      try {
        await setRoomBackfetch(roomId, enabled);
      } catch (err) {
        setRoomToggleErrors((current) => ({
          ...current,
          [roomId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setTogglingRoomId((current) => (current === roomId ? null : current));
      }
    },
    [clearRoomToggleError, setRoomBackfetch]
  );

  // The page a picked room lands on, once the index lists it.
  const [jumpTo, setJumpTo] = useState<string>();
  useEffect(() => {
    if (!jumpTo) return;
    const position = allRooms.findIndex((room) => room.roomId === jumpTo);
    if (position < 0) return;
    setPage(Math.floor(position / PAGE_SIZE));
    setJumpTo(undefined);
  }, [allRooms, jumpTo]);

  const handlePickRoom = useCallback(
    async (roomId: string) => {
      const roomName = roomStore.get(roomId)?.name ?? roomId;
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
      setJumpTo(roomId);
    },
    [clearRoomToggleError, roomStore, setRoomBackfetch]
  );

  const closeIndexRoomPicker = useCallback(() => {
    setIndexRoomPickerOpen(false);
    // A pick still in flight keeps running and reports back when it settles.
    setIndexRoomPick((current) => (current?.error ? undefined : current));
  }, []);

  const resetIndex = useCallback(
    async (action: 'delete' | 'reset') => {
      setDatabaseAction(action);
      setRoomToggleErrors({});
      setResetError(undefined);
      try {
        // A reset keeps the picked rooms, whose history is fetched again.
        // An index that cannot be opened is deleted and made again.
        await command('search.reset', { keepPicks: action === 'reset' });
        setPage(0);
      } catch (error) {
        setResetError(error instanceof Error ? error.message : String(error));
      } finally {
        setDatabaseAction(null);
      }
    },
    [command]
  );
  const handleDeleteDatabase = useCallback(() => resetIndex('delete'), [resetIndex]);
  const handleResetIndex = useCallback(() => resetIndex('reset'), [resetIndex]);

  const handleNextPage = useCallback(() => {
    setPage(Math.min(maxPage, currentPage + 1));
  }, [currentPage, maxPage]);

  const handlePrevPage = useCallback(() => {
    setPage(Math.max(0, currentPage - 1));
  }, [currentPage]);

  // Not started, unreadable, or a newer version's: each with its own words.
  const unopenableReason =
    indexState?.unavailable === 'noStorage'
      ? undefined
      : indexUnavailableReason(indexState?.unavailable, backendRuns() !== 'page');

  const description = storageUnavailable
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
                      <SettingSwitch
                        variant="Primary"
                        value={storageUnavailable ? false : encryptedSearchIndex}
                        onChange={setEncryptedSearchIndex}
                        disabled={!roomsKnown || storageUnavailable || !!unopenableReason}
                      />
                    }
                  />
                </SequenceCard>
              </Box>

              {/* An index that cannot be opened can still be deleted and made
                  again, without developer tools. */}
              {(unopenableReason || resetError) && (
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="300"
                >
                  {unopenableReason && (
                    <SettingTile
                      title="The Search Index Cannot Be Opened"
                      description={unopenableReason}
                      after={
                        <Button
                          size="300"
                          variant="Critical"
                          fill="Soft"
                          outlined
                          radii="300"
                          disabled={databaseAction !== null}
                          onClick={handleResetIndex}
                        >
                          <Text size="T200">
                            {databaseAction === 'reset'
                              ? 'Making It Again...'
                              : 'Delete and Make Again'}
                          </Text>
                        </Button>
                      }
                    />
                  )}
                  {resetError && (
                    <Text size="T200" style={{ color: color.Critical.Main }}>
                      {resetError}
                    </Text>
                  )}
                </SequenceCard>
              )}

              {/* Shown while indexing is off too, as in v1.9.3 it kept what was
                  indexed: what is kept can still be deleted. */}
              {!storageUnavailable && (
                <IndexedRoomsSection
                  rooms={roomsKnown ? indexedRooms : undefined}
                  totalRooms={indexedRoomTotal}
                  page={currentPage}
                  pageSize={PAGE_SIZE}
                  loading={!roomsKnown && !unopenableReason}
                  canIndex={roomsKnown && encryptedSearchIndex && !unopenableReason}
                  canDeleteRoom={!unopenableReason}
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
