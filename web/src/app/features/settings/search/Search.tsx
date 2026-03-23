import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  color,
  config,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Spinner,
  Switch,
  Text,
} from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { getMessageIndexClient } from '../../message-index/MessageIndexClient';
import type { IndexedRoomStatus } from '../../message-index/types';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';

type IndexedRoomsSectionProps = {
  rooms: IndexedRoomStatus[];
  totalRooms: number;
  page: number;
  pageSize: number;
  loading: boolean;
  deletingRoomId: string | null;
  onNextPage: () => void;
  onPrevPage: () => void;
  onDeleteRoom: (roomId: string) => Promise<void>;
};

type IndexedRoomRowProps = {
  status: IndexedRoomsSectionProps['rooms'][number] & { name: string };
  deleting: boolean;
  onDeleteRoom: (roomId: string) => Promise<void>;
};

function IndexedRoomRow({ status, deleting, onDeleteRoom }: IndexedRoomRowProps) {
  const description = `${status.eventCount} indexed messages | Continuous backfetching ${
    status.backfetchEnabled ? 'enabled' : 'disabled'
  }`;
  const buttonText = deleting ? 'Deleting...' : 'Delete';

  return (
    <Box
      style={{
        padding: config.space.S200,
        border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
        borderRadius: config.radii.R300,
      }}
    >
      <Box
        alignItems="Center"
        justifyContent="SpaceBetween"
        gap="300"
        style={{ width: '100%' }}
      >
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="T300">{status.name}</Text>
          <Text size="T200" priority="300">
            {description}
          </Text>
          <Text size="T200" priority="300">
            {status.roomId}
          </Text>
        </Box>
        <Box shrink="No">
          <Button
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
        </Box>
      </Box>
    </Box>
  );
}

function IndexedRoomPlaceholderRow() {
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
      <Box
        alignItems="Center"
        justifyContent="SpaceBetween"
        gap="300"
        style={{ width: '100%' }}
      >
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="T300">Placeholder room</Text>
          <Text size="T200" priority="300">
            000 indexed messages | Continuous backfetching enabled
          </Text>
          <Text size="T200" priority="300">
            !placeholder:example.org
          </Text>
        </Box>
        <Box shrink="No">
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
  deletingRoomId,
  onNextPage,
  onPrevPage,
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

  let content;
  if (loading) {
    content = (
      <Box justifyContent="Center" alignItems="Center" style={{ padding: `${config.space.S400} 0` }}>
        <Spinner size="200" variant="Secondary" />
      </Box>
    );
  } else if (roomItems.length === 0) {
    content = (
      <Box justifyContent="Center" alignItems="Center" style={{ padding: `${config.space.S400} 0` }}>
        <Text size="T300" priority="300">
          No rooms have indexed encrypted messages yet.
        </Text>
      </Box>
    );
  } else {
    content = (
      <Box direction="Column" gap="200">
        {roomItems.map((status) => (
          <IndexedRoomRow
            key={status.roomId}
            status={status}
            deleting={deletingRoomId === status.roomId}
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
        {content}
        {!loading && totalRooms > 0 && (
          <Box justifyContent="End" gap="200">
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
  const [encryptedSearchIndex, setEncryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
  const [opfsSupported, setOpfsSupported] = useState<boolean | null>(null);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  const [indexedRooms, setIndexedRooms] = useState<IndexedRoomStatus[]>([]);
  const [indexedRoomTotal, setIndexedRoomTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [deletingRoomId, setDeletingRoomId] = useState<string | null>(null);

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
  }, [encryptedSearchIndex, refreshIndexedRooms]);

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

  const handleNextPage = useCallback(() => {
    setPage((current) => current + 1);
  }, []);

  const handlePrevPage = useCallback(() => {
    setPage((current) => Math.max(0, current - 1));
  }, []);

  const description =
    opfsSupported === false
      ? 'Encrypted room indexing is unavailable in this browser because persistent OPFS storage is not supported. This setting is disabled.'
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
            <IconButton onClick={requestClose} variant="Surface">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <Box direction="Column" gap="100">
                <Text size="L400">Encrypted Search</Text>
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
                  deletingRoomId={deletingRoomId}
                  onNextPage={handleNextPage}
                  onPrevPage={handlePrevPage}
                  onDeleteRoom={handleDeleteRoom}
                />
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
