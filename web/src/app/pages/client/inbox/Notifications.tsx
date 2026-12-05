import React, { useEffect, useMemo, useRef } from 'react';
import {
  Box,
  Button,
  Chip,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Spinner,
  Text,
  config,
  toRem,
} from 'folds';
import { useSearchParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { mDirectAtom } from '../../../state/mDirectList';
import { useRooms } from '../../../hooks/useRooms';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { SearchResultGroup } from '../../../features/message-search/SearchResultGroup';
import { ResultItem } from '../../../features/message-search/useMessageSearch';
import { SearchEvent } from '../../../features/message-search/searchIndex';
import { BackendError } from '../../../../backend/client';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { ListedNotification } from '../../../../backend/protocol.gen';
import {
  StillUnreadAnswer,
  listedSince,
  markReadSince,
  mergeNotifications,
  notifiedSource,
  readOrUnchecked,
  sourceKey,
} from './mergeNotifications';

const PAGE_SIZE = 30;

type NotificationGroup = { roomId: string; items: ResultItem[] };

const toResultItem = (notification: ListedNotification): ResultItem => {
  const event = notification.event as unknown as SearchEvent;
  return {
    rank: 0,
    event: { ...event, room_id: notification.roomId },
    context: {
      events_before: [],
      events_after: [],
      profile_info: {
        [event.sender]: {
          displayname: notification.senderName,
          avatar_url: notification.senderAvatarUrl,
        },
      },
    },
  };
};

const isStateEvent = (notification: ListedNotification): boolean => {
  const { event } = notification;
  return (
    !!event &&
    typeof event === 'object' &&
    !Array.isArray(event) &&
    typeof (event as Record<string, unknown>).state_key === 'string'
  );
};

/** Neighbors in the same room make one group, as the list goes. */
const groupByRoom = (notifications: ListedNotification[]): NotificationGroup[] =>
  notifications.reduce<NotificationGroup[]>((groups, notification) => {
    const last = groups[groups.length - 1];
    const item = toResultItem(notification);
    if (last && last.roomId === notification.roomId) last.items.push(item);
    else groups.push({ roomId: notification.roomId, items: [item] });
    return groups;
  }, []);

/**
 * The messages the homeserver notified about and that are still unread,
 * newest first, from every room the account is in and has not muted, with
 * the unread messages this device's own rules count that the homeserver's
 * list leaves out. The homeserver keeps its list by its push rules; the
 * backend decrypts what it can, and finds its own matches among the events
 * it holds.
 */
export function Notifications() {
  const account = useAccount();
  const command = useCommand();
  const rooms = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const { navigateRoom } = useRoomNavigate();
  const screenSize = useScreenSizeContext();
  const setMobileNavOpen = useSetMobileNavOpen();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');

  const [searchParams, setSearchParams] = useSearchParams();
  const onlyHighlights = searchParams.get('only') === 'highlight';
  const setOnlyHighlights = (only: boolean) =>
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete('only');
      if (only) next.append('only', 'highlight');
      return next;
    });

  const { data, status, error, fetchNextPage, hasNextPage, isFetchingNextPage, refetch } =
    useInfiniteQuery({
      queryKey: ['inbox-notifications', account, onlyHighlights],
      queryFn: ({ pageParam }) =>
        command('notifications.list', {
          from: pageParam || undefined,
          limit: PAGE_SIZE,
          onlyHighlights,
        }),
      initialPageParam: '',
      getNextPageParam: (lastPage) => lastPage.nextToken,
    });

  // Fetched again whenever the messages a room counts change, or how they
  // read, under one key: earlier lists are not kept. Every room, since a
  // row of a room that shows nothing unread waits for its check too.
  const listed = useMemo(
    () =>
      rooms
        .all()
        .map((room) => `${room.roomId}:${room.unread.listed}`)
        .join(' '),
    [rooms]
  );
  // Each room's `listed` now, and as it was when each answer was asked for.
  const listedNow = useMemo(
    () => new Map(rooms.all().map((room) => [room.roomId, room.unread.listed])),
    [rooms]
  );
  const listedNowRef = useRef(listedNow);
  listedNowRef.current = listedNow;
  const local = useQuery({
    queryKey: ['inbox-local-notifications', account],
    queryFn: async () => {
      const listedAt = listedNowRef.current;
      const rows = await command('notifications.local', {});
      return { rows, listedAt };
    },
  });
  const { refetch: refetchLocal } = local;
  const firstListed = useRef(listed);
  useEffect(() => {
    if (firstListed.current === listed) return;
    firstListed.current = listed;
    refetchLocal();
  }, [listed, refetchLocal]);

  const server = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((page) => page.notifications)
        .filter(
          (notification) =>
            // Messages only: an invitation, say, is a notification too, and
            // the invites have a page of their own.
            !isStateEvent(notification) &&
            rooms.get(notification.roomId) !== undefined &&
            // The backend applies this device's mutes.
            rooms.get(notification.roomId)?.unread.muted !== true
        ),
    [data, rooms]
  );
  // Whether each of the homeserver's unread rows is still unread, as the
  // rooms' counts have it: asked again whenever a count changes (`listed`),
  // without fetching the homeserver's list again.
  const asked = useMemo(
    () =>
      server.flatMap((notification) => {
        const source = notification.read ? undefined : notifiedSource(notification);
        return source ? [source] : [];
      }),
    [server]
  );
  const askedKey = asked.map(sourceKey).join(' ');
  const stillUnread = useQuery({
    queryKey: ['inbox-still-unread', account, listed, askedKey],
    queryFn: async (): Promise<StillUnreadAnswer> => {
      const listedAt = listedNowRef.current;
      const unread = await command('notifications.stillUnread', { messages: asked });
      return {
        asked: new Set(asked.map(sourceKey)),
        readNow: new Set(asked.filter((_, index) => unread[index] === false).map(sourceKey)),
        listedAt,
      };
    },
    enabled: asked.length > 0,
    placeholderData: keepPreviousData,
  });

  const groups = useMemo(() => {
    // A homeserver row shows only once checked against its room as it is
    // now, and a row of this device's own only while its room is as it was
    // listed: one read or redacted since never shows in between.
    const readNow = readOrUnchecked(server, stillUnread.data, listedNow);
    const listedLocal = local.data
      ? listedSince(local.data.rows, local.data.listedAt, listedNow)
      : [];
    const own = listedLocal.filter(
      (notification) =>
        rooms.get(notification.roomId) !== undefined &&
        rooms.get(notification.roomId)?.unread.muted !== true
    );
    return groupByRoom(mergeNotifications(markReadSince(server, readNow), own, onlyHighlights));
  }, [server, stillUnread.data, local.data, rooms, onlyHighlights, listedNow]);

  const unsupported = error instanceof BackendError && error.code === 'unsupported';

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes" basis="No">
            {screenSize === ScreenSize.Mobile && (
              <IconButton onClick={() => setMobileNavOpen(true)}>
                <Icon src={Icons.ArrowLeft} />
              </IconButton>
            )}
          </Box>
          <Box justifyContent="Center" alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.Message} />}
            <Text size="H3" truncate>
              Notification Messages
            </Text>
          </Box>
          <Box grow="Yes" basis="No" justifyContent="End">
            <IconButton
              onClick={() => {
                refetch();
                local.refetch();
              }}
              aria-label="Refresh"
            >
              <Icon src={Icons.Reload} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box style={{ position: 'relative' }} grow="Yes">
        <Scroll ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="700" data-testid="inbox-notifications">
                <Box direction="Column" gap="100">
                  <Text size="L400">Filter</Text>
                  <Box gap="200">
                    <Chip
                      onClick={() => setOnlyHighlights(false)}
                      variant={!onlyHighlights ? 'Success' : 'Surface'}
                      aria-pressed={!onlyHighlights}
                      before={!onlyHighlights && <Icon size="100" src={Icons.Check} />}
                      outlined
                    >
                      <Text size="T200">All Notifications</Text>
                    </Chip>
                    <Chip
                      onClick={() => setOnlyHighlights(true)}
                      variant={onlyHighlights ? 'Success' : 'Surface'}
                      aria-pressed={onlyHighlights}
                      before={onlyHighlights && <Icon size="100" src={Icons.Check} />}
                      outlined
                    >
                      <Text size="T200">Highlighted</Text>
                    </Chip>
                  </Box>
                </Box>

                {status === 'pending' && (
                  <Box direction="Column" gap="100">
                    {[...Array(4).keys()].map((key) => (
                      <SequenceCard
                        variant="SurfaceVariant"
                        key={key}
                        style={{ minHeight: toRem(80) }}
                      />
                    ))}
                  </Box>
                )}

                {status === 'error' && (
                  <Box
                    className={ContainerColor({ variant: unsupported ? 'Warning' : 'Critical' })}
                    style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
                    direction="Column"
                    gap="200"
                  >
                    <Text size="T300">
                      {unsupported
                        ? 'Your homeserver does not keep a list of notifications.'
                        : (error instanceof Error && error.message) || 'Unexpected Error!'}
                    </Text>
                  </Box>
                )}

                {status !== 'pending' && groups.length === 0 && status !== 'error' && (
                  <Box
                    className={ContainerColor({ variant: 'SurfaceVariant' })}
                    style={{ padding: config.space.S400, borderRadius: config.radii.R400 }}
                    direction="Column"
                    alignItems="Center"
                    gap="200"
                  >
                    <Icon size="400" src={Icons.CheckTwice} />
                    <Text size="H5" align="Center">
                      No Notifications
                    </Text>
                    <Text size="T300" align="Center">
                      You have read everything you were notified about.
                    </Text>
                  </Box>
                )}

                {groups.map((group) => {
                  const room = rooms.get(group.roomId);
                  if (!room) return null;
                  const first = group.items[0]?.event.event_id ?? 'empty';
                  return (
                    <SearchResultGroup
                      key={`${group.roomId}:${first}`}
                      room={room}
                      direct={mDirects.has(group.roomId)}
                      highlights={[]}
                      items={group.items}
                      onOpen={(roomId, eventId, threadRootId) =>
                        navigateRoom(roomId, eventId, undefined, threadRootId)
                      }
                      legacyUsernameColor={legacyUsernameColor || mDirects.has(group.roomId)}
                      hour24Clock={hour24Clock}
                      dateFormatString={dateFormatString}
                    />
                  );
                })}

                {hasNextPage && (
                  <Box justifyContent="Center">
                    <Button
                      variant="Secondary"
                      fill="Soft"
                      size="300"
                      radii="300"
                      disabled={isFetchingNextPage}
                      before={isFetchingNextPage && <Spinner size="100" variant="Secondary" />}
                      onClick={() => fetchNextPage()}
                    >
                      <Text size="B300">Load More</Text>
                    </Button>
                  </Box>
                )}
              </Box>
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
