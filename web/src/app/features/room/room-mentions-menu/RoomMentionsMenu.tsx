import React, {
  UIEventHandler,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  useId,
} from 'react';
import {
  Button,
  Box,
  Checkbox,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  IconSrc,
  Menu,
  Scroll,
  Spinner,
  Text,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import { SequenceCard } from '../../../components/sequence-card';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { VirtualTile } from '../../../components/virtualizer';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useRoomMentions } from '../../../hooks/useRoomMentions';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../../state/roomSettings';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { formatDurationShort } from '../../../utils/time';
import * as css from '../room-pin-menu/RoomPinMenu.css';
import {
  RoomEventSummaryCard,
  useRoomEventSummaryRenderer,
} from '../room-event-summary/RoomEventSummary';
import { EventItem, RoomSummary } from '../../../../backend/protocol.gen';
import { useAccount } from '../../../../backend/hooks';
import { useMember } from '../../../hooks/useMembers';

type RoomMentionsMenuProps = {
  room: RoomSummary;
  /** Whether the room is a direct chat, where every name has a color of its own. */
  direct: boolean;
  requestClose: () => void;
};

type EmptyStateProps = {
  icon: IconSrc;
  title: string;
  description: string;
};

function EmptyState({ icon, title, description }: EmptyStateProps) {
  return (
    <Box
      className={ContainerColor({ variant: 'SurfaceVariant' })}
      style={{
        marginBottom: config.space.S200,
        padding: `${config.space.S700} ${config.space.S400} ${toRem(60)}`,
        borderRadius: config.radii.R300,
      }}
      grow="Yes"
      direction="Column"
      gap="400"
      justifyContent="Center"
      alignItems="Center"
    >
      <Icon src={icon} size="600" />
      <Box style={{ maxWidth: toRem(320) }} direction="Column" gap="200" alignItems="Center">
        <Text size="H4" align="Center">
          {title}
        </Text>
        <Text size="T400" align="Center">
          {description}
        </Text>
      </Box>
    </Box>
  );
}

type NoticeStateProps = {
  description: string;
  action?: React.ReactNode;
  /** Place the action on its own row below the description instead of inline. */
  stack?: boolean;
};

function NoticeState({ description, action, stack }: NoticeStateProps) {
  if (stack) {
    return (
      <Box
        className={ContainerColor({ variant: 'SurfaceVariant' })}
        style={{
          marginBottom: config.space.S100,
          padding: config.space.S300,
          borderRadius: config.radii.R300,
        }}
        direction="Column"
        gap="300"
      >
        <Text size="T300">{description}</Text>
        {action && (
          <Box direction="Column" gap="200">
            {action}
          </Box>
        )}
      </Box>
    );
  }

  return (
    <Box
      className={ContainerColor({ variant: 'SurfaceVariant' })}
      style={{
        marginBottom: config.space.S100,
        padding: config.space.S300,
        borderRadius: config.radii.R300,
      }}
      gap="300"
      alignItems="Center"
      justifyContent="SpaceBetween"
    >
      <Box grow="Yes">
        <Text size="T300">{description}</Text>
      </Box>
      {action && (
        <Box shrink="No" alignItems="Center">
          {action}
        </Box>
      )}
    </Box>
  );
}

type MentionCardProps = {
  eventId: string;
  readMention: (eventId: string) => Promise<EventItem | null>;
  readStands: (eventId: string, read: Promise<EventItem | null>) => boolean;
  renderer: ReturnType<typeof useRoomEventSummaryRenderer>;
  onOpen: (threadRootId?: string) => void;
};
/**
 * A mention as it reads now: loading until read, failed when it cannot be.
 * Read again when its read is dropped (`readStands`), which it is when its
 * message may read differently; from that moment it shows the placeholder
 * until the new read answers, never what the earlier read said. A card
 * whose read stands goes on showing it while others are read again.
 */
function MentionCard({ eventId, readMention, readStands, renderer, onOpen }: MentionCardProps) {
  const [read, setRead] = useState<{
    eventId: string;
    source: MentionCardProps['readMention'];
    promise: Promise<EventItem | null>;
    item: EventItem | null | undefined;
  }>();
  useEffect(() => {
    let current = true;
    // Nothing to show now (withheld, or no mention any more) replaces what
    // was shown with the placeholder: a card never keeps text it may no
    // longer show.
    const promise = readMention(eventId);
    promise.then(
      (item) =>
        current && setRead({ eventId, source: readMention, promise, item: item ?? undefined }),
      () =>
        current &&
        // A failed read again leaves what the card showed, while that stands.
        setRead((was) =>
          was?.eventId === eventId && readStands(eventId, was.promise)
            ? was
            : { eventId, source: readMention, promise, item: null }
        )
    );
    return () => {
      current = false;
    };
  }, [eventId, readMention, readStands]);
  // What was read for another event, or before the card was to read again,
  // is never shown.
  const item =
    read?.eventId === eventId && (read.source === readMention || readStands(eventId, read.promise))
      ? read.item
      : undefined;
  return <RoomEventSummaryCard item={item} renderer={renderer} onOpen={onOpen} />;
}

const RoomMentionsContent = forwardRef<
  HTMLDivElement,
  RoomMentionsMenuProps & {
    includeNames: boolean;
    /**
     * The user's nickname in the room, which a scan with names looks for:
     * `''` for none, undefined until the member is known.
     */
    displayName?: string;
    setIncludeNames: (value: boolean) => void;
    focusTab: boolean;
  }
>(({ room, direct, requestClose, includeNames, displayName, setIncludeNames, focusTab }, ref) => {
  const id = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const selectedTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusTab) selectedTabRef.current?.focus();
  }, [focusTab]);
  const { navigateRoom } = useRoomNavigate();
  const openRoomSettings = useOpenRoomSettings();
  const spaceId = useSpaceIdOptionally();
  const {
    mentions,
    indexedResults: indexMode,
    incomplete,
    loading,
    loadingMore,
    hasMore,
    error,
    scannedMessageCount,
    oldestScannedTs,
    fallbackActive,
    loadMore,
    autoScanning,
    startAutoScan,
    stopAutoScan,
    readMention,
    readStands,
  } = useRoomMentions(room.roomId, room.encrypted, includeNames, displayName);
  const renderer = useRoomEventSummaryRenderer(room.roomId, direct);

  const handleOpenSearchSettings = useCallback(() => {
    openRoomSettings(room.roomId, spaceId ?? undefined, RoomSettingsPage.SearchIndexPage);
    requestClose();
  }, [openRoomSettings, requestClose, room.roomId, spaceId]);

  const historyEndLabel = incomplete
    ? ' · reached the oldest indexed message'
    : ' · reached the start';

  const virtualizer = useVirtualizer({
    count: mentions.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 75,
    overscan: 4,
  });

  const handleOpen = (eventId: string, threadRootId?: string) => {
    navigateRoom(room.roomId, eventId, undefined, threadRootId);
    requestClose();
  };

  // What the index found is read a page at a time as the list scrolls.
  const handleScroll: UIEventHandler<HTMLDivElement> = useCallback(
    (evt) => {
      if (!indexMode || loading || loadingMore || !hasMore) return;
      const target = evt.currentTarget;
      const nearBottom = target.scrollTop + target.clientHeight >= target.scrollHeight - 160;
      if (nearBottom) {
        loadMore().catch(() => undefined);
      }
    },
    [hasMore, indexMode, loadMore, loading, loadingMore]
  );

  return (
    <Box ref={ref} grow="Yes" direction="Column">
      <Header className={css.PinMenuHeader} size="500">
        <Box grow="Yes">
          <Text size="H5">Recent Mentions</Text>
        </Box>
        <Box shrink="No">
          <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
            <Icon src={Icons.Cross} size="400" />
          </IconButton>
        </Box>
      </Header>
      <Box
        role="tablist"
        aria-label="Mention types"
        gap="100"
        shrink="No"
        style={{ padding: config.space.S200 }}
      >
        {[false, true].map((withNames) => (
          <Button
            key={String(withNames)}
            role="tab"
            aria-selected={includeNames === withNames}
            ref={includeNames === withNames ? selectedTabRef : undefined}
            tabIndex={includeNames === withNames ? 0 : -1}
            size="300"
            radii="300"
            variant={includeNames === withNames ? 'Primary' : 'Secondary'}
            fill="Soft"
            onClick={() => setIncludeNames(withNames)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                setIncludeNames(!includeNames);
              }
            }}
          >
            <Text size="T300">{withNames ? '@mentions + names' : '@mentions'}</Text>
          </Button>
        ))}
      </Box>
      <Box grow="Yes">
        <Scroll ref={scrollRef} size="300" hideTrack visibility="Hover" onScroll={handleScroll}>
          <Box className={css.PinMenuContent} direction="Column" gap="100">
            {includeNames && (
              <Text size="T200" priority="300">
                Includes whole-word matches of your display name and username.
              </Text>
            )}
            {fallbackActive && (
              <NoticeState
                description="These results use a live history scan, which can be slow. Room Settings has options for indexing encrypted history."
                action={
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    onClick={handleOpenSearchSettings}
                  >
                    <Text size="T200">Room Settings</Text>
                  </Button>
                }
              />
            )}
            {incomplete && (
              <NoticeState description="Results may be incomplete until encrypted history backfill finishes." />
            )}
            {loading && mentions.length === 0 && (
              <Box
                style={{ minHeight: toRem(180) }}
                justifyContent="Center"
                alignItems="Center"
                grow="Yes"
              >
                <Spinner size="400" />
              </Box>
            )}
            {!loading && error && (
              <EmptyState
                icon={Icons.MessageUnread}
                title="Failed to Load Mentions"
                description={error}
              />
            )}
            {!loading && !error && mentions.length === 0 && (
              <EmptyState
                icon={Icons.MessageUnread}
                title="No Mentions Yet"
                description={
                  indexMode
                    ? 'Messages that mention you in this room will appear here in reverse chronological order.'
                    : `No mentions were found within the last ${scannedMessageCount} messages scanned.`
                }
              />
            )}
            {mentions.length > 0 && (
              <div
                style={{
                  position: 'relative',
                  height: virtualizer.getTotalSize(),
                }}
              >
                {virtualizer.getVirtualItems().map((vItem) => {
                  const mention = mentions[vItem.index];
                  if (!mention) return null;

                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      style={{ paddingBottom: config.space.S200 }}
                      ref={virtualizer.measureElement}
                      key={mention.eventId}
                    >
                      <SequenceCard
                        style={{ padding: config.space.S400, borderRadius: config.radii.R300 }}
                        variant="SurfaceVariant"
                        direction="Column"
                        data-event-id={mention.eventId}
                      >
                        <MentionCard
                          eventId={mention.eventId}
                          readMention={readMention}
                          readStands={readStands}
                          renderer={renderer}
                          onOpen={(threadRootId) => handleOpen(mention.eventId, threadRootId)}
                        />
                      </SequenceCard>
                    </VirtualTile>
                  );
                })}
              </div>
            )}
            {indexMode && hasMore && !loading && !loadingMore && (
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() => loadMore().catch(() => undefined)}
              >
                <Text size="T300">Load more</Text>
              </Button>
            )}
            {loadingMore && (
              <Box
                justifyContent="Center"
                alignItems="Center"
                style={{ padding: config.space.S300 }}
              >
                <Spinner size="300" />
              </Box>
            )}
          </Box>
        </Scroll>
      </Box>
      {!indexMode && !loading && !error && (
        <Box
          shrink="No"
          direction="Column"
          style={{ paddingLeft: config.space.S200, paddingRight: config.space.S200 }}
        >
          <NoticeState
            stack
            description={`${scannedMessageCount} messages scanned${
              oldestScannedTs !== undefined
                ? ` · back to ${formatDurationShort(Date.now() - oldestScannedTs)} ago`
                : ''
            } · ${mentions.length} mention${mentions.length === 1 ? '' : 's'} found${
              hasMore ? '' : historyEndLabel
            }`}
            action={
              hasMore ? (
                <>
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    disabled={loadingMore || autoScanning}
                    onClick={() => loadMore().catch(() => undefined)}
                  >
                    <Text size="T200">Scan more</Text>
                  </Button>
                  <Box
                    alignItems="Center"
                    gap="200"
                    role="checkbox"
                    aria-checked={autoScanning}
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      if (autoScanning) stopAutoScan();
                      else startAutoScan().catch(() => undefined);
                    }}
                  >
                    <Checkbox
                      aria-labelledby={`${id}scan`}
                      size="300"
                      variant="Primary"
                      checked={autoScanning}
                      readOnly
                    />
                    <Text id={`${id}scan`} size="T200">
                      {autoScanning
                        ? 'Scanning until a new mention is found…'
                        : 'Scan until a new mention is found'}
                    </Text>
                  </Box>
                </>
              ) : undefined
            }
          />
        </Box>
      )}
    </Box>
  );
});

export const RoomMentionsMenu = forwardRef<HTMLDivElement, RoomMentionsMenuProps>((props, ref) => {
  // On mobile this menu is rendered inside a bottom-sheet drawer that scrolls
  // on its own. The menu's fixed 90vh height can exceed the sheet, pushing the
  // footer controls below the visible area — so fill the drawer instead.
  const screenSize = useScreenSizeContext();
  const mobile = screenSize === ScreenSize.Mobile || mobileOrTablet();
  const [includeNames, setIncludeNames] = useSetting(settingsAtom, 'recentMentionsIncludeNames');
  // The user's nickname in the room: none (`''`) once the member is known
  // without one, as after it was taken away.
  const me = useMember(props.room.roomId, useAccount());
  const displayName = me ? me.displayName ?? '' : undefined;
  const focusTab = useRef(false);
  const selectTab = (value: boolean) => {
    focusTab.current = true;
    setIncludeNames(value);
  };
  return (
    // Keep the focus-trap container mounted: replacing it makes later tab clicks
    // appear outside the trap. Only tab content/scan state needs to reset.
    <Menu
      ref={ref}
      className={css.PinMenu}
      data-testid="mentions-menu"
      style={mobile ? { height: '100%', maxHeight: '100%' } : undefined}
    >
      <RoomMentionsContent
        {...props}
        key={JSON.stringify([props.room.roomId, includeNames])}
        includeNames={includeNames}
        displayName={displayName}
        setIncludeNames={selectTab}
        focusTab={focusTab.current}
      />
    </Menu>
  );
});
