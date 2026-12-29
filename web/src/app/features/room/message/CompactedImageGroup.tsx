import React, { MouseEvent, useEffect, useMemo, useRef } from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons } from 'folds';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import type { IImageContent } from '../../../../types/matrix/common';
import { ImageContent, ImageThumbnailPreference, MImage } from '../../../components/message';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { UrlPreviewHolder } from '../../../components/url-preview';
import { useLongPress } from '../../../hooks/useLongPress';
import { MediaShownForProvider } from '../../../hooks/useMediaShownFor';
import { getMouseEventCords } from '../../../utils/dom';
import { dropPressSelection } from '../../../utils/pressSelection';
import { droppedPlace } from '../../../utils/droppedSends';
import { asksForMenu } from './ItemRow';
import type { ItemRights } from './menuOffers';
import { messageContent } from './messageEmojis';
import { Reactions } from './Reactions';
import { MessageDroppedSends, MessageSendStatus, MessageUploading } from './SendLines';
import { useItemMenu } from './useItemMenu';
import { isUploading } from './useSendActs';
import * as css from './CompactedImageGroup.css';

type OfAll = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  onReply: (item: EventItem, startThread?: boolean) => void;
  offersReply: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
  onEdit?: (item?: EventItem) => void;
  onPinToggle?: (eventId: string) => void;
  outlineAttachment?: boolean;
  onImageViewerRequest?: (eventId: string, alt: string) => void;
  thumbnailPreference?: ImageThumbnailPreference;
  mediaAutoLoad?: boolean;
};

/** Brings a picture to the middle of the strip it is in, and moves nothing else. */
const showInStrip = (tile: HTMLElement): void => {
  const group = tile.closest('[data-testid="image-group"]');
  let strip = tile.parentElement;
  while (strip && strip !== group && strip.scrollWidth <= strip.clientWidth) {
    strip = strip.parentElement;
  }
  if (!strip || strip === group) return;
  const at = tile.getBoundingClientRect();
  const frame = strip.getBoundingClientRect();
  const left = strip.scrollLeft + at.left + at.width / 2 - (frame.left + frame.width / 2);
  strip.scrollTo({ left, behavior: 'smooth' });
};

type TileProps = OfAll & {
  item: EventItem;
  /** The row bears the marks of the first. */
  first: boolean;
  highlight: boolean;
  /** The pictures stand in a strip that scrolls. */
  inStrip: boolean;
  pinned: boolean;
  canDelete: boolean;
};

/** One of the pictures, with its own menu, reactions and state. */
function PictureTile({
  roomId,
  focus,
  showHidden,
  item,
  first,
  highlight,
  inStrip,
  outlineAttachment,
  onImageViewerRequest,
  thumbnailPreference,
  mediaAutoLoad,
  ...rights
}: TileProps) {
  const { id, eventId } = item;
  const { canSendReaction, onReactionToggle, showDeveloperTools }: ItemRights = rights;
  const place = { roomId, focus, showHidden, item };
  const tile = useRef<HTMLDivElement>(null);
  const { opened, open, node } = useItemMenu(place, rights, 'picture');
  const longPress = useLongPress(
    ({ x, y }) => open('menu', { x, y, width: 0, height: 0 }, 'finger'),
    {
      identity: id,
    }
  );

  useEffect(() => {
    if (highlight && inStrip && tile.current) showInStrip(tile.current);
  }, [highlight, inStrip]);

  const content = useMemo(() => (messageContent(item) ?? {}) as IImageContent, [item]);
  return (
    // The button in it opens the same menu for the keyboard.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      ref={tile}
      className={classNames(css.Tile, highlight && css.TileHighlight)}
      data-image-tile
      data-item-id={first ? undefined : id}
      data-message-id={first ? undefined : eventId}
      {...droppedPlace(eventId, item.body.t === 'redacted')}
      {...longPress}
      onContextMenu={(evt: MouseEvent<HTMLElement>) => {
        // The menu of the row is that of the first picture.
        evt.stopPropagation();
        if (!asksForMenu(evt)) return;
        evt.preventDefault();
        dropPressSelection();
        open('menu', getMouseEventCords(evt.nativeEvent), 'point');
      }}
    >
      <MediaShownForProvider roomId={roomId} eventId={eventId}>
        <MImage
          content={content}
          outlined={outlineAttachment}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={mediaAutoLoad}
              senderId={item.sender}
              onImageViewerRequest={
                eventId && onImageViewerRequest
                  ? (alt) => onImageViewerRequest(eventId, alt)
                  : undefined
              }
              thumbnailPreference={thumbnailPreference}
              showDeveloperTools={showDeveloperTools}
              renderImage={(image) => <Image {...image} />}
              renderViewer={(viewer) => <ImageViewer {...viewer} />}
            />
          )}
        />
      </MediaShownForProvider>
      <div data-copy="skip">
        <IconButton
          className={css.TileOptions}
          variant="SurfaceVariant"
          size="300"
          radii="300"
          aria-label="Image options"
          aria-pressed={opened?.what === 'menu'}
          onClick={(evt) => {
            evt.stopPropagation();
            open('menu', evt.currentTarget.getBoundingClientRect(), 'button');
          }}
        >
          <Icon src={Icons.VerticalDots} size="100" />
        </IconButton>
        {item.isOwn && <MessageSendStatus {...place} />}
        {isUploading(item) && <MessageUploading {...place} />}
        {item.reactions.length > 0 && (
          <Reactions
            className={css.TileReactions}
            roomId={roomId}
            item={item}
            canSendReaction={canSendReaction}
            onReactionToggle={onReactionToggle}
          />
        )}
        <MessageDroppedSends eventId={eventId} />
      </div>
      {node}
    </div>
  );
}

type CompactedImageGroupProps = OfAll & {
  items: EventItem[];
  /** In lines, instead of a strip that scrolls sideways. */
  wrap?: boolean;
  highlightedId?: string;
  isPinned: (eventId: string) => boolean;
  canDelete: (item: EventItem) => boolean;
};

/** Pictures that somebody sent one after the other, as the body of one message. */
export function CompactedImageGroup({
  items,
  wrap,
  highlightedId,
  isPinned,
  canDelete,
  ...ofAll
}: CompactedImageGroupProps) {
  return (
    <UrlPreviewHolder className={css.GroupRoot} data-testid="image-group" wrap={wrap}>
      {items.map((item, index) => (
        <PictureTile
          key={item.id}
          {...ofAll}
          item={item}
          first={index === 0}
          highlight={
            highlightedId !== undefined &&
            (highlightedId === item.id || highlightedId === item.eventId)
          }
          inStrip={!wrap}
          pinned={!!item.eventId && isPinned(item.eventId)}
          canDelete={canDelete(item)}
        />
      ))}
    </UrlPreviewHolder>
  );
}
