import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Box, Chip, Icon, IconButton, Icons, Scroll, Spinner, Text, config, toRem } from 'folds';
import { useSearchParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomUnread } from '../../../state/rooms';
import { VirtualTile } from '../../../components/virtualizer';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useMarkAsRead } from '../../../hooks/useMarkAsRead';
import { ScrollTopContainer } from '../../../components/scroll-top-container';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { SearchResultGroup } from '../../../features/message-search/SearchResultGroup';
import { ResultItem } from '../../../features/message-search/useMessageSearch';
import { SearchEvent } from '../../../features/message-search/searchIndex';
import { BackendError } from '../../../../backend/client';
import { useAccount, useCommand, useStreamItems } from '../../../../backend/hooks';
import { ListedNotification } from '../../../../backend/protocol.gen';
import {
  StillUnreadAnswer,
  checkedRows,
  groupKeys,
  markReadSince,
  mergeNotifications,
  notifiedSource,
  sourceKey,
  withoutIgnored,
  withoutUnchecked,
} from './mergeNotifications';
import { nextNotificationCursor } from './pagination';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';

const PAGE_SIZE = 30;

type Command = ReturnType<typeof useCommand>;
/** The homeserver's list of the account's notifications, page by page. */
const notificationsQuery = (command: Command, account: string, onlyHighlights: boolean) => ({
  queryKey: ['inbox-notifications', account, onlyHighlights],
  // A homeserver that keeps no such list says so for good: that is its
  // answer, kept like any other, not an error to ask again on every visit.
  queryFn: async ({ pageParam }: { pageParam: string }) => {
    try {
      const page = await command('notifications.list', {
        from: pageParam || undefined,
        limit: PAGE_SIZE,
        onlyHighlights,
      });
      return { ...page, unsupported: false };
    } catch (error) {
      if (!(error instanceof BackendError && error.code === 'unsupported')) throw error;
      return { notifications: [], nextToken: undefined, unsupported: true };
    }
  },
  initialPageParam: '',
  getNextPageParam: (
    lastPage: { nextToken?: string },
    _pages: unknown[],
    _lastPageParam: string,
    pageParams: string[]
  ) => nextNotificationCursor(lastPage.nextToken, pageParams),
});

/** Whether two rooms-to-`listed` maps hold the same counts. */
const sameListed = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean =>
  a.size === b.size && Array.from(a).every(([roomId, listed]) => b.get(roomId) === listed);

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

/**
 * The last value read for a view, kept while a newer read is on its way or
 * failed: what the list showed stays until the next answer replaces it. A
 * change of view (another account) starts from nothing.
 */
function useKept<T>(view: string, value: T | undefined): T | undefined {
  const kept = useRef<{ view: string; value: T }>(undefined);
  if (value !== undefined) kept.current = { view, value };
  return value ?? (kept.current?.view === view ? kept.current.value : undefined);
}

const ROW = '[data-testid="search-result"][data-event-id]';

type Anchor = { view: string; eventId: string; top: number; scrollTop: number };

/**
 * The first row at least partly in sight, where it is in the scroller, and
 * the scroller's offset then.
 */
const rowInSight = (scroller: HTMLElement, view: string): Anchor | undefined => {
  const { top } = scroller.getBoundingClientRect();
  const rows = scroller.querySelectorAll<HTMLElement>(ROW);
  for (let i = 0; i < rows.length; i += 1) {
    const rect = rows[i].getBoundingClientRect();
    const eventId = rows[i].getAttribute('data-event-id');
    if (eventId && rect.bottom > top) {
      return { view, eventId, top: rect.top - top, scrollTop: scroller.scrollTop };
    }
  }
  return undefined;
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
  const roomSnapshots = useStreamItems('rooms', {}, account);
  const rooms = useMemo(
    () =>
      new Map(
        roomSnapshots
          .filter((room) => room.membership === 'joined' && !room.unread.muted)
          .map((room) => [room.roomId, room])
      ),
    [roomSnapshots]
  );
  const mDirects = useAtomValue(mDirectAtom);
  const ignoredUsers = useIgnoredUsers();
  const ignored = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const { navigateRoom } = useRoomNavigate();
  const markAsRead = useMarkAsRead();
  const screenSize = useScreenSizeContext();
  const setMobileNavOpen = useSetMobileNavOpen();
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopAnchorRef = useRef<HTMLDivElement>(null);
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

  const {
    data,
    status,
    error,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
  } = useInfiniteQuery(notificationsQuery(command, account, onlyHighlights));

  // The ledger publishes this revision when receipts or the rows they
  // cover change. Use it for both queries so a fetch started before a sync
  // cannot leave an older result in use, including on local-only servers.
  const listed = useMemo(
    () => Array.from(rooms.values(), (room) => `${room.roomId}:${room.unread.listed}`).join(' '),
    [rooms]
  );
  // Each room's `listed` now, and as it was when each answer was asked for:
  // the answer shown while the next one is on its way keeps only the rows of
  // rooms that have not changed since.
  const listedNow = useMemo(
    () => new Map(Array.from(rooms.values(), (room) => [room.roomId, room.unread.listed])),
    [rooms]
  );
  const listedNowRef = useRef(listedNow);
  listedNowRef.current = listedNow;
  const {
    data: localRead,
    refetch: refetchLocal,
    isPlaceholderData: localIsPrevious,
    error: localError,
  } = useQuery({
    queryKey: ['inbox-local-notifications', account, listed],
    queryFn: async () => {
      const listedAt = listedNowRef.current;
      const rows = await command('notifications.local', {});
      return { rows, listedAt };
    },
    placeholderData: keepPreviousData,
    gcTime: 0,
  });
  // This device's own rows stay as last listed while they are listed again,
  // also when that fails: a row leaves when a new listing leaves it out.
  const local = useKept(account, localRead);

  const server = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((page) => page.notifications)
        // Invitations and other state events have their own UI.
        .filter((notification) => !isStateEvent(notification) && rooms.has(notification.roomId)),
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
  const {
    data: stillUnreadRead,
    refetch: refetchStillUnread,
    error: stillUnreadError,
  } = useQuery({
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
    gcTime: 0,
  });
  const stillUnread = useKept(account, stillUnreadRead);

  // Every row stays as its last check left it while its room is checked
  // again (`checkedRows`, `useKept`): a row leaves the list only when an
  // answer says it was read or redacted, when its room is left or muted, or
  // when its sender is ignored. A homeserver row never checked yet waits for
  // its first check.
  const { read, unchecked, stale } = useMemo(
    () => checkedRows(server, stillUnread, listedNow),
    [server, stillUnread, listedNow]
  );
  const groups = useMemo(() => {
    const own = (local?.rows ?? []).filter((notification) => rooms.has(notification.roomId));
    return groupByRoom(
      withoutIgnored(
        mergeNotifications(
          markReadSince(withoutUnchecked(server, unchecked), read),
          own,
          onlyHighlights
        ),
        ignored
      )
    );
  }, [server, read, unchecked, local, rooms, onlyHighlights, ignored]);

  const viewKey = `${account} ${onlyHighlights}`;
  // Each group keeps its key, and so its mounted rows, reply quotes and
  // media, while rows come, go or move around it (`groupKeys`).
  const keysByRow = useRef<{ view: string; byRow: ReadonlyMap<string, string> }>(undefined);
  const keys = useMemo(() => {
    const previous = keysByRow.current?.view === viewKey ? keysByRow.current.byRow : new Map();
    const next = groupKeys(
      groups.map((group) => ({
        roomId: group.roomId,
        eventIds: group.items.map((item) => item.event.event_id),
      })),
      previous
    );
    keysByRow.current = { view: viewKey, byRow: next.byRow };
    return next.keys;
  }, [groups, viewKey]);

  const virtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => keys[index] ?? index,
    estimateSize: () => 40,
    overscan: 4,
  });

  // The row first in sight stays where it is when rows come or go above it,
  // or a group above it grows or shrinks: the list never moves under the
  // reader. The row is taken again after every render and every scroll; a
  // render that follows a scroll (the user's, or the virtualizer's own
  // correction) only takes it again, so scrolling is never undone.
  const anchor = useRef<Anchor>(undefined);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return undefined;
    const onScroll = () => {
      anchor.current = rowInSight(scroller, viewKey);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [viewKey]);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const held = anchor.current;
    if (held && held.view === viewKey && held.scrollTop === scroller.scrollTop) {
      const node = scroller.querySelector<HTMLElement>(
        `${ROW}[data-event-id="${CSS.escape(held.eventId)}"]`
      );
      if (node) {
        const moved =
          node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - held.top;
        if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
      }
    }
    anchor.current = rowInSight(scroller, viewKey);
  });
  const virtualItems = virtualizer.getVirtualItems();
  const pages = data?.pages;
  const nextCursor = hasNextPage && pages ? pages[pages.length - 1].nextToken : undefined;
  const lastGroupInRange =
    groups.length === 0 || virtualItems[virtualItems.length - 1]?.index === groups.length - 1;
  useEffect(() => {
    if (lastGroupInRange && nextCursor && !isFetching && !isFetchNextPageError) {
      fetchNextPage({ cancelRefetch: false });
    }
  }, [lastGroupInRange, nextCursor, isFetching, isFetchNextPageError, fetchNextPage]);

  const unsupported = data?.pages[0]?.unsupported === true;

  // Whether what the list shows is the answer for the rooms as they are now:
  // the homeserver's first page is not being asked again, this device's own
  // rows were listed with the counts the rooms have now, and every
  // homeserver row has been checked. Until then an empty list says nothing;
  // a check that failed says so, and never that everything was read.
  const checkError = localError ?? stillUnreadError ?? undefined;
  const hasError = status === 'error' || !!checkError;
  const failure = status === 'error' ? error : checkError;
  const known =
    !hasError &&
    status === 'success' &&
    !(isFetching && !isFetchingNextPage) &&
    local !== undefined &&
    !localIsPrevious &&
    sameListed(local.listedAt, listedNow) &&
    unchecked.size === 0 &&
    stale.size === 0;
  const emptyKnown = known && !unsupported && !hasNextPage && groups.length === 0;
  // The list keeps what it last showed for this filter while it checks
  // again: "No Notifications" stays up while a new count is looked at, and
  // otherwise the loading cards stand in until the answer is there.
  const lastShown = useRef<{ key: string; empty: boolean }>(undefined);
  const keepEmpty =
    !known &&
    !hasError &&
    groups.length === 0 &&
    lastShown.current?.key === viewKey &&
    lastShown.current.empty;
  const showEmpty = emptyKnown || keepEmpty;
  const showLoading =
    status === 'pending' ||
    (!known && !hasError && groups.length === 0 && !showEmpty && !unsupported);
  useEffect(() => {
    if (groups.length > 0) lastShown.current = { key: viewKey, empty: false };
    else if (emptyKnown) lastShown.current = { key: viewKey, empty: true };
  });

  const markGroupRead = async (roomId: string) => {
    // The room's own timeline, and a manual unread mark stays: as v1.9.3.
    const failed = await markAsRead([roomId], { keepMarkedUnread: true });
    if (failed.length > 0) return;
    if (!unsupported) refetch();
    refetchLocal();
    if (asked.length > 0) refetchStillUnread();
  };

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
                refetchLocal();
                if (asked.length > 0) refetchStillUnread();
              }}
              aria-label="Refresh"
            >
              <Icon src={Icons.Reload} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box style={{ position: 'relative' }} grow="Yes">
        <ScrollTopContainer scrollRef={scrollRef} anchorRef={scrollTopAnchorRef}>
          <IconButton
            onClick={() => scrollRef.current?.scrollTo({ top: 0 })}
            variant="SurfaceVariant"
            radii="Pill"
            outlined
            size="300"
            aria-label="Scroll to Top"
          >
            <Icon src={Icons.ChevronTop} size="300" />
          </IconButton>
        </ScrollTopContainer>
        <Scroll ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="700" data-testid="inbox-notifications">
                <Box ref={scrollTopAnchorRef} direction="Column" gap="100">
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

                {showLoading && (
                  <Box direction="Column" gap="100" data-testid="notifications-loading">
                    {[...Array(4).keys()].map((key) => (
                      <SequenceCard
                        variant="SurfaceVariant"
                        key={key}
                        style={{ minHeight: toRem(80) }}
                      />
                    ))}
                  </Box>
                )}

                {(hasError || unsupported) && (
                  <Box
                    className={ContainerColor({ variant: unsupported ? 'Warning' : 'Critical' })}
                    style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
                    direction="Column"
                    gap="200"
                  >
                    <Text size="T300">
                      {unsupported
                        ? 'Your homeserver does not keep a list of notifications.'
                        : (failure instanceof Error && failure.message) || 'Unexpected Error!'}
                    </Text>
                  </Box>
                )}

                {showEmpty && (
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

                {groups.length > 0 && (
                  <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
                    {virtualItems.map((virtualItem) => {
                      const group = groups[virtualItem.index];
                      const room = rooms.get(group.roomId);
                      if (!room) return null;
                      return (
                        <VirtualTile
                          key={virtualItem.key}
                          virtualItem={virtualItem}
                          ref={virtualizer.measureElement}
                          style={{ paddingBottom: config.space.S700 }}
                        >
                          <SearchResultGroup
                            room={room}
                            direct={mDirects.has(group.roomId)}
                            highlights={[]}
                            items={group.items}
                            headerAction={
                              roomUnread(room) &&
                              room.unread.activity && (
                                <Chip
                                  variant="Primary"
                                  radii="Pill"
                                  onClick={() => markGroupRead(group.roomId)}
                                  before={<Icon size="100" src={Icons.CheckTwice} />}
                                >
                                  <Text size="T200">Mark as Read</Text>
                                </Chip>
                              )
                            }
                            showReplyContext
                            onOpen={(roomId, eventId, threadRootId) =>
                              navigateRoom(roomId, eventId, undefined, threadRootId)
                            }
                            legacyUsernameColor={mDirects.has(group.roomId)}
                            hour24Clock={hour24Clock}
                            dateFormatString={dateFormatString}
                          />
                        </VirtualTile>
                      );
                    })}
                  </div>
                )}

                {hasNextPage && (
                  <Box justifyContent="Center" style={{ minHeight: toRem(24) }}>
                    {isFetchingNextPage && <Spinner size="300" variant="Secondary" />}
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
