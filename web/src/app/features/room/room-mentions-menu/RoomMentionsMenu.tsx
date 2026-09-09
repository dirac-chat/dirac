import React, { UIEventHandler, forwardRef, useCallback, useEffect, useRef } from 'react';
import { Room } from 'matrix-js-sdk';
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
import { useSpaceOptionally } from '../../../hooks/useSpace';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { formatDurationShort } from '../../../utils/time';
import * as css from '../room-pin-menu/RoomPinMenu.css';
import {
  RoomEventSummaryCard,
  useRoomEventSummaryRenderer,
} from '../room-event-summary/RoomEventSummary';

type RoomMentionsMenuProps = {
  room: Room;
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

const RoomMentionsContent = forwardRef<
  HTMLDivElement,
  RoomMentionsMenuProps & {
    includeNames: boolean;
    setIncludeNames: (value: boolean) => void;
    focusTab: boolean;
  }
>(({ room, requestClose, includeNames, setIncludeNames, focusTab }, ref) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const selectedTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusTab) selectedTabRef.current?.focus();
  }, [focusTab]);
  const { navigateRoom } = useRoomNavigate();
  const openRoomSettings = useOpenRoomSettings();
  const space = useSpaceOptionally();
  // On mobile this menu is rendered inside a bottom-sheet drawer that scrolls
  // on its own. The menu's fixed 90vh height can exceed the sheet, pushing the
  // footer controls below the visible area — so fill the drawer instead.
  const screenSize = useScreenSizeContext();
  const mobile = screenSize === ScreenSize.Mobile || mobileOrTablet();
  const {
    mentions,
    loading,
    loadingMore,
    hasMore,
    error,
    unavailableReason,
    incomplete,
    scannedMessageCount,
    oldestScannedTs,
    fallbackActive,
    loadMore,
    autoScanning,
    startAutoScan,
    stopAutoScan,
  } = useRoomMentions(room, includeNames);
  // Encrypted rooms backed by the local index get infinite scroll; unencrypted
  // rooms and the encrypted live-scan fallback use an explicit "scan more"
  // button, since each scan is comparatively expensive.
  const indexMode = room.hasEncryptionStateEvent() && !fallbackActive && !includeNames;
  const {
    renderMatrixEvent,
    getMemberPowerTag,
    accessibleTagColors,
    legacyUsernameColor,
    hour24Clock,
    dateFormatString,
  } = useRoomEventSummaryRenderer(room);

  const handleOpenSearchSettings = useCallback(() => {
    openRoomSettings(room.roomId, space?.roomId, RoomSettingsPage.SearchIndexPage);
    requestClose();
  }, [openRoomSettings, requestClose, room.roomId, space?.roomId]);

  const historyEndLabel = incomplete
    ? ' · reached the oldest indexed message'
    : ' · reached the start';

  const virtualizer = useVirtualizer({
    count: mentions.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 75,
    overscan: 4,
  });

  const handleOpen = (roomId: string, eventId: string, threadRootId?: string) => {
    navigateRoom(roomId, eventId, undefined, threadRootId);
    requestClose();
  };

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
    <Menu
      ref={ref}
      className={css.PinMenu}
      style={mobile ? { height: '100%', maxHeight: '100%' } : undefined}
    >
      <Box grow="Yes" direction="Column">
        <Header className={css.PinMenuHeader} size="500">
          <Box grow="Yes">
            <Text size="H5">Recent Mentions</Text>
          </Box>
          <Box shrink="No">
            <IconButton size="300" onClick={requestClose} radii="300">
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
              {!loading && unavailableReason && (
                <EmptyState
                  icon={Icons.MessageUnread}
                  title="Mentions Unavailable"
                  description={unavailableReason}
                />
              )}
              {!loading && !unavailableReason && error && (
                <EmptyState
                  icon={Icons.MessageUnread}
                  title="Failed to Load Mentions"
                  description={error}
                />
              )}
              {!loading && !unavailableReason && !error && mentions.length === 0 && (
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
                        >
                          <RoomEventSummaryCard
                            room={room}
                            eventId={mention.eventId}
                            renderContent={renderMatrixEvent}
                            onOpen={handleOpen}
                            getMemberPowerTag={getMemberPowerTag}
                            accessibleTagColors={accessibleTagColors}
                            legacyUsernameColor={legacyUsernameColor}
                            hour24Clock={hour24Clock}
                            dateFormatString={dateFormatString}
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
        {!indexMode && !loading && !unavailableReason && !error && (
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
                      <Checkbox size="300" variant="Primary" checked={autoScanning} readOnly />
                      <Text size="T200">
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
    </Menu>
  );
});

export const RoomMentionsMenu = forwardRef<HTMLDivElement, RoomMentionsMenuProps>((props, ref) => {
  const [includeNames, setIncludeNames] = useSetting(settingsAtom, 'recentMentionsIncludeNames');
  const focusTab = useRef(false);
  const selectTab = (value: boolean) => {
    focusTab.current = true;
    setIncludeNames(value);
  };
  return (
    <RoomMentionsContent
      {...props}
      ref={ref}
      key={`${props.room.roomId}:${includeNames}`}
      includeNames={includeNames}
      setIncludeNames={selectTab}
      focusTab={focusTab.current}
    />
  );
});
