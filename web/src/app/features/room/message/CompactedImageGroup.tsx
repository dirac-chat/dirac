import React, { MouseEventHandler, useMemo, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { MatrixEvent, MsgType, Room, Thread } from 'matrix-js-sdk';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Spinner,
  Text,
} from 'folds';
import { IImageContent, IImageInfo, IThumbnailContent } from '../../../../types/matrix/common';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { canEditEvent } from '../../../utils/room';
import { mxcUrlToHttp } from '../../../utils/matrix';
import { stopPropagation } from '../../../utils/keyboard';
import { UrlPreviewHolder } from '../../../components/url-preview';
import { ThumbnailContent } from '../../../components/message/content/ThumbnailContent';
import {
  MessageAllReactionItem,
  MessageCopyLinkItem,
  MessageCopyTextItem,
  MessageDeleteItem,
  MessageDownloadImageItem,
  MessagePinItem,
  MessageQuickReactions,
  MessageReadReceiptItem,
  MessageReportItem,
  MessageSourceCodeItem,
} from './Message';
import * as css from './CompactedImageGroup.css';

export type CompactedImageGroupProps = {
  room: Room;
  thread?: Thread | null;
  events: MatrixEvent[];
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
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string) => void;
  onEditId?: (eventId?: string) => void;
  onOpenEvent: (eventId: string) => void;
};

type CompactedImageTileProps = {
  room: Room;
  thread?: Thread | null;
  mEvent: MatrixEvent;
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
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string) => void;
  onEditId?: (eventId?: string) => void;
  onOpenEvent: (eventId: string) => void;
};

function CompactedImageTile({
  room,
  thread,
  mEvent,
  canSendReaction,
  canPinEvent,
  hideReadReceipts,
  showDeveloperTools,
  canDelete,
  relations,
  onReplyClick,
  onReactionToggle,
  onEditId,
  onOpenEvent,
}: CompactedImageTileProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const eventId = mEvent.getId();
  const content = mEvent.getContent<IImageContent>();
  const isThreadedMessage = mEvent.threadRootId !== undefined;
  const info =
    content.info && typeof content.info === 'object'
      ? (content.info as IImageInfo & IThumbnailContent)
      : undefined;

  const thumbnailSrc = useMemo(() => {
    const mxcUrl = content.url;
    if (typeof mxcUrl !== 'string') return undefined;
    return mxcUrlToHttp(mx, mxcUrl, useAuthentication, 208, 208, 'crop') ?? undefined;
  }, [mx, useAuthentication, content.url]);

  const thumbnailInfo = useMemo<IThumbnailContent | undefined>(() => {
    if (typeof info?.thumbnail_url === 'string') return info;
    if (typeof info?.thumbnail_file?.url === 'string') return info;
    if (typeof content.file?.url === 'string') {
      return {
        thumbnail_file: content.file,
        thumbnail_info: {
          mimetype: typeof info?.mimetype === 'string' ? info.mimetype : 'image/jpeg',
        },
      };
    }
    return undefined;
  }, [content.file, info]);

  if (!eventId || content.msgtype !== MsgType.Image) return null;

  const closeMenu = () => {
    setMenuAnchor(undefined);
  };

  let tileMedia = (
    <div className={css.TileFallback}>
      <Icon src={Icons.Image} size="300" />
    </div>
  );

  if (thumbnailInfo) {
    tileMedia = (
      <ThumbnailContent
        info={thumbnailInfo}
        renderImage={(src) => (
          <img className={css.TileImg} src={src} alt={content.body || 'Image'} loading="lazy" />
        )}
        renderLoading={() => (
          <div className={css.TileFallback}>
            <Spinner size="200" variant="Secondary" />
          </div>
        )}
      />
    );
  } else if (thumbnailSrc) {
    tileMedia = (
      <img className={css.TileImg} src={thumbnailSrc} alt={content.body || 'Image'} loading="lazy" />
    );
  }

  return (
    <div className={css.Tile}>
      <button
        className={css.TileButton}
        type="button"
        onClick={() => onOpenEvent(eventId)}
        aria-label={content.body || 'Open image message'}
      >
        {tileMedia}
      </button>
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
                clickOutsideDeactivates: true,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
              }}
            >
              <Menu>
                {canSendReaction && (
                  <MessageQuickReactions
                    onReaction={(key, shortcode) => {
                      onReactionToggle(eventId, key, shortcode);
                      closeMenu();
                    }}
                  />
                )}
                <Box direction="Column" gap="100">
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
                        onReplyClick(evt as Parameters<MouseEventHandler<HTMLButtonElement>>[0], true);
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
                    <MessageReadReceiptItem room={room} thread={thread} eventId={eventId} onClose={closeMenu} />
                  )}
                  {showDeveloperTools && (
                    <MessageSourceCodeItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  )}
                  <MessageCopyTextItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  <MessageDownloadImageItem mEvent={mEvent} onClose={closeMenu} />
                  <MessageCopyLinkItem room={room} mEvent={mEvent} onClose={closeMenu} />
                  {canPinEvent && <MessagePinItem room={room} mEvent={mEvent} onClose={closeMenu} />}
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
            size="200"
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
      </div>
    </div>
  );
}

export function CompactedImageGroup({
  room,
  thread,
  events,
  canSendReaction,
  canPinEvent,
  hideReadReceipts,
  showDeveloperTools,
  canDeleteEvent,
  getRelations,
  onReplyClick,
  onReactionToggle,
  onEditId,
  onOpenEvent,
}: CompactedImageGroupProps) {
  return (
    <UrlPreviewHolder className={css.GroupRoot}>
      {events.map((mEvent) => {
        const eventId = mEvent.getId();
        if (!eventId) return null;
        return (
          <CompactedImageTile
            key={eventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            hideReadReceipts={hideReadReceipts}
            showDeveloperTools={showDeveloperTools}
            canDelete={canDeleteEvent(mEvent)}
            relations={getRelations(eventId)}
            onReplyClick={onReplyClick}
            onReactionToggle={onReactionToggle}
            onEditId={onEditId}
            onOpenEvent={onOpenEvent}
          />
        );
      })}
    </UrlPreviewHolder>
  );
}
