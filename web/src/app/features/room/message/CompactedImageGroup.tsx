import React, { MouseEventHandler, useCallback, useEffect, useRef, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { MatrixEvent, MsgType, Room, Thread } from 'matrix-js-sdk';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Line, Menu, MenuItem, RectCords, Text } from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { IImageContent } from '../../../../types/matrix/common';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { canEditEvent } from '../../../utils/room';
import { stopPropagation } from '../../../utils/keyboard';
import { UrlPreviewHolder } from '../../../components/url-preview';
import { MImage, ImageThumbnailPreference } from '../../../components/message';
import { ImageContent } from '../../../components/message/content';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { EmojiBoard } from '../../../components/emoji-board';
import {
  MessageAllReactionItem,
  MessageCopyLinkItem,
  MessageCopyTextItem,
  MessageDeleteItem,
  MessageDownloadImageItem,
  MessageHideUserMediaItem,
  MessageHideMediaItem,
  MessagePinItem,
  MessageQuickReactions,
  MessageReadReceiptItem,
  MessageReportItem,
  MessageSourceCodeItem,
} from './Message';
import { Reactions } from './Reactions';
import * as css from './CompactedImageGroup.css';
import { PopOut } from '../../../components/popout';
import { isInteractivePressTarget, useLongPress } from '../../../hooks/useLongPress';

export type CompactedImageGroupProps = {
  room: Room;
  thread?: Thread | null;
  events: MatrixEvent[];
  wrap?: boolean;
  highlightedEventId?: string;
  imagePackRooms?: Room[];
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  canDeleteEvent: (event: MatrixEvent) => boolean;
  getRelations: (eventId: string) => Relations | undefined;
  onReplyClick: (
    ev: Parameters<MouseEventHandler<HTMLButtonElement>>[0],
    startThread?: boolean
  ) => void;
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string, source?: 'join') => void;
  onEditId?: (eventId?: string) => void;
  outlineAttachment?: boolean;
  onImageViewerRequest?: (mEvent: MatrixEvent, alt: string) => void;
  thumbnailPreference?: ImageThumbnailPreference;
  mediaAutoLoad?: boolean;
};

type CompactedImageTileProps = {
  room: Room;
  thread?: Thread | null;
  mEvent: MatrixEvent;
  highlight?: boolean;
  tileRef?: (node: HTMLDivElement | null) => void;
  imagePackRooms?: Room[];
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  canDelete: boolean;
  relations?: Relations;
  onReplyClick: (
    ev: Parameters<MouseEventHandler<HTMLButtonElement>>[0],
    startThread?: boolean
  ) => void;
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string, source?: 'join') => void;
  onEditId?: (eventId?: string) => void;
  outlineAttachment?: boolean;
  onImageViewerRequest?: (mEvent: MatrixEvent, alt: string) => void;
  thumbnailPreference?: ImageThumbnailPreference;
  mediaAutoLoad?: boolean;
};

function CompactedImageTile({
  room,
  thread,
  mEvent,
  highlight,
  tileRef,
  imagePackRooms,
  canSendReaction,
  canPinEvent,
  hideReadReceipts,
  showDeveloperTools,
  canDelete,
  relations,
  onReplyClick,
  onReactionToggle,
  onEditId,
  outlineAttachment,
  onImageViewerRequest,
  thumbnailPreference,
  mediaAutoLoad,
}: CompactedImageTileProps) {
  const mx = useMatrixClient();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [emojiBoardAnchor, setEmojiBoardAnchor] = useState<RectCords>();
  const eventId = mEvent.getId();
  const content = mEvent.getContent<IImageContent>();
  const isThreadedMessage = mEvent.threadRootId !== undefined;

  const longPressHandlers = useLongPress(
    ({ x, y }) => setMenuAnchor({ x, y, width: 0, height: 0 }),
    { identity: eventId }
  );

  if (!eventId || content.msgtype !== MsgType.Image) return null;

  const closeMenu = () => {
    setMenuAnchor(undefined);
  };
  const closeEmojiBoard = () => {
    setEmojiBoardAnchor(undefined);
  };

  const handleTileContextMenu: MouseEventHandler<HTMLDivElement> = (evt) => {
    if (isInteractivePressTarget(evt.target)) return;
    evt.preventDefault();
    evt.stopPropagation();
    setMenuAnchor({
      x: evt.clientX,
      y: evt.clientY,
      width: 0,
      height: 0,
    });
  };

  const handleAddReactions = () => {
    const rect = menuAnchor;
    closeMenu();
    setTimeout(() => {
      setEmojiBoardAnchor(rect);
    }, 100);
  };

  return (
    <div
      ref={tileRef}
      className={classNames(css.Tile, highlight && css.TileHighlight)}
      onContextMenu={handleTileContextMenu}
      {...longPressHandlers}
    >
      <MImage
        content={content}
        outlined={outlineAttachment}
        renderImageContent={(props) => (
          <ImageContent
            {...props}
            autoPlay={mediaAutoLoad}
            senderId={mEvent.getSender()}
            onImageViewerRequest={
              onImageViewerRequest
                ? (alt) => {
                    onImageViewerRequest(mEvent, alt);
                  }
                : undefined
            }
            thumbnailPreference={thumbnailPreference}
            showDeveloperTools={showDeveloperTools}
            renderImage={(imgProps) => <Image {...imgProps} />}
            renderViewer={(viewerProps) => <ImageViewer {...viewerProps} />}
          />
        )}
      />
      {relations && (
        <Reactions
          className={css.TileReactions}
          room={room}
          relations={relations}
          mEventId={eventId}
          canSendReaction={canSendReaction}
          onReactionToggle={onReactionToggle}
        />
      )}
      <div className={css.TileOptions}>
        <PopOut
          anchor={menuAnchor}
          position="Bottom"
          align={menuAnchor?.width === 0 ? 'Start' : 'End'}
          offset={menuAnchor?.width === 0 ? 0 : undefined}
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                onDeactivate: closeMenu,
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
              }}
            >
              <Menu>
                {canSendReaction && (
                  <MessageQuickReactions
                    roomId={room.roomId}
                    onReaction={(key, shortcode) => {
                      onReactionToggle(eventId, key, shortcode);
                      closeMenu();
                    }}
                  />
                )}
                <Box direction="Column" gap="100">
                  {canSendReaction && (
                    <MenuItem
                      size="300"
                      after={<Icon size="100" src={Icons.SmilePlus} />}
                      radii="300"
                      onClick={handleAddReactions}
                    >
                      <Text as="span" size="T300" truncate>
                        Add Reaction
                      </Text>
                    </MenuItem>
                  )}
                  {relations && (
                    <MessageAllReactionItem room={room} relations={relations} onClose={closeMenu} />
                  )}
                  <MenuItem
                    size="300"
                    after={<Icon size="100" src={Icons.ReplyArrow} />}
                    radii="300"
                    data-event-id={eventId}
                    onClick={(evt) => {
                      onReplyClick(evt as Parameters<MouseEventHandler<HTMLButtonElement>>[0]);
                      closeMenu();
                    }}
                  >
                    <Text as="span" size="T300" truncate>
                      Reply
                    </Text>
                  </MenuItem>
                  {!isThreadedMessage && (
                    <MenuItem
                      size="300"
                      after={<Icon src={Icons.ThreadPlus} size="100" />}
                      radii="300"
                      data-event-id={eventId}
                      onClick={(evt) => {
                        onReplyClick(
                          evt as Parameters<MouseEventHandler<HTMLButtonElement>>[0],
                          true
                        );
                        closeMenu();
                      }}
                    >
                      <Text as="span" size="T300" truncate>
                        Reply in Thread
                      </Text>
                    </MenuItem>
                  )}
                  {canEditEvent(mx, mEvent) && onEditId && (
                    <MenuItem
                      size="300"
                      after={<Icon size="100" src={Icons.Pencil} />}
                      radii="300"
                      onClick={() => {
                        onEditId(eventId);
                        closeMenu();
                      }}
                    >
                      <Text as="span" size="T300" truncate>
                        Edit Message
                      </Text>
                    </MenuItem>
                  )}
                  {!hideReadReceipts && (
                    <MessageReadReceiptItem
                      room={room}
                      thread={thread}
                      eventId={eventId}
                      onClose={closeMenu}
                    />
                  )}
                  {showDeveloperTools && (
                    <MessageSourceCodeItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  )}
                  <MessageCopyTextItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  <MessageDownloadImageItem mEvent={mEvent} onClose={closeMenu} />
                  <MessageHideMediaItem mEvent={mEvent} onClose={closeMenu} />
                  <MessageHideUserMediaItem mEvent={mEvent} onClose={closeMenu} />
                  <MessageCopyLinkItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  {canPinEvent && (
                    <MessagePinItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  )}
                </Box>
                {((!mEvent.isRedacted() && canDelete) || mEvent.getSender() !== mx.getUserId()) && (
                  <>
                    <Line size="300" />
                    <Box direction="Column" gap="100">
                      {!mEvent.isRedacted() && canDelete && (
                        <MessageDeleteItem room={room} mEvent={mEvent} onClose={closeMenu} />
                      )}
                      {mEvent.getSender() !== mx.getUserId() && (
                        <MessageReportItem room={room} mEvent={mEvent} onClose={closeMenu} />
                      )}
                    </Box>
                  </>
                )}
              </Menu>
            </FocusTrap>
          }
        >
          <IconButton
            variant="SurfaceVariant"
            size="300"
            radii="300"
            onClick={(evt) => {
              evt.stopPropagation();
              const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
              setMenuAnchor(target.getBoundingClientRect());
            }}
            aria-pressed={!!menuAnchor}
          >
            <Icon src={Icons.VerticalDots} size="100" />
          </IconButton>
        </PopOut>
        <PopOut
          position="Bottom"
          align={emojiBoardAnchor?.width === 0 ? 'Start' : 'End'}
          offset={emojiBoardAnchor?.width === 0 ? 0 : undefined}
          anchor={emojiBoardAnchor}
          content={
            <EmojiBoard
              suggestionContext="reaction"
              imagePackRooms={imagePackRooms ?? []}
              returnFocusOnDeactivate={false}
              allowTextCustomEmoji
              onEmojiSelect={(key, shortcode) => {
                onReactionToggle(eventId, key, shortcode);
                closeEmojiBoard();
              }}
              onCustomEmojiSelect={(mxc, shortcode) => {
                onReactionToggle(eventId, mxc, shortcode);
                closeEmojiBoard();
              }}
              requestClose={closeEmojiBoard}
            />
          }
        >
          <span />
        </PopOut>
      </div>
    </div>
  );
}

export function CompactedImageGroup({
  room,
  thread,
  events,
  wrap,
  highlightedEventId,
  imagePackRooms,
  canSendReaction,
  canPinEvent,
  hideReadReceipts,
  showDeveloperTools,
  canDeleteEvent,
  getRelations,
  onReplyClick,
  onReactionToggle,
  onEditId,
  outlineAttachment,
  onImageViewerRequest,
  thumbnailPreference,
  mediaAutoLoad,
}: CompactedImageGroupProps) {
  const tileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const setTileRef = useCallback(
    (eventId: string) => (node: HTMLDivElement | null) => {
      if (node) {
        tileRefs.current.set(eventId, node);
        return;
      }
      tileRefs.current.delete(eventId);
    },
    []
  );

  useEffect(() => {
    if (!highlightedEventId || wrap) return;
    const tile = tileRefs.current.get(highlightedEventId);
    if (!tile) return;
    requestAnimationFrame(() => {
      tile.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center',
      });
    });
  }, [highlightedEventId, wrap]);

  return (
    <UrlPreviewHolder className={css.GroupRoot} wrap={wrap}>
      {events.map((mEvent) => {
        const eventId = mEvent.getId();
        if (!eventId) return null;
        return (
          <CompactedImageTile
            key={eventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            highlight={eventId === highlightedEventId}
            tileRef={setTileRef(eventId)}
            imagePackRooms={imagePackRooms}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            hideReadReceipts={hideReadReceipts}
            showDeveloperTools={showDeveloperTools}
            canDelete={canDeleteEvent(mEvent)}
            relations={getRelations(eventId)}
            onReplyClick={onReplyClick}
            onReactionToggle={onReactionToggle}
            onEditId={onEditId}
            outlineAttachment={outlineAttachment}
            onImageViewerRequest={onImageViewerRequest}
            thumbnailPreference={thumbnailPreference}
            mediaAutoLoad={mediaAutoLoad}
          />
        );
      })}
    </UrlPreviewHolder>
  );
}
