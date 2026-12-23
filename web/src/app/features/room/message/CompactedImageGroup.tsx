import React, {
  MouseEventHandler,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { FocusTrap } from 'focus-trap-react';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Line, Menu, MenuItem, RectCords, Text } from 'folds';
import { EventItem, Focus } from '../../../../backend/protocol.gen';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { IImageContent } from '../../../../types/matrix/common';
import { droppedPlace } from '../../../utils/droppedSends';
import { stopPropagation } from '../../../utils/keyboard';
import { UrlPreviewHolder } from '../../../components/url-preview';
import { MImage, ImageContent, ImageThumbnailPreference } from '../../../components/message';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { EmojiBoard } from '../../../components/emoji-board';
import { PopOut } from '../../../components/popout';
import { isInteractivePressTarget, useLongPress } from '../../../hooks/useLongPress';
import {
  MessageAllReactionItem,
  MessageCopyLinkItem,
  MessageCopyTextItem,
  MessageDeleteItem,
  MessageDiscardItem,
  MessageDownloadImageItem,
  MessageHideMediaItem,
  MessageHideUserMediaItem,
  MessagePinItem,
  MessageDroppedSends,
  MessageQuickReactions,
  MessageReadReceiptItem,
  MessageReportItem,
  MessageResendItem,
  MessageSendStatus,
  MessageSourceCodeItem,
  MessageUploading,
  isFailedToSend,
  isLocalEcho,
  isUploading,
} from './Message';
import { Reactions } from './Reactions';
import * as css from './CompactedImageGroup.css';
import { MessageMenuItemText } from './styles.css';
import { MediaShownForProvider } from '../../../hooks/useMediaShownFor';
import { useHeldWhile } from '../../../hooks/useHeldWhile';
import { RowKeys } from '../rowKeys';
import { canEditMessage } from './messageEdit';
import { unsentState } from './sendStatus';

type GroupActions = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  isPinned: (eventId: string) => boolean;
  canDelete: (item: EventItem) => boolean;
  /** Picks the message to answer; `startThread` answers it in its thread. */
  onReply: (item: EventItem, startThread?: boolean) => void;
  /** Whether answering is possible here at all: the user may write. */
  offersReply: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string) => void;
  onEdit?: (item?: EventItem) => void;
  onPinToggle?: (eventId: string) => void;
  outlineAttachment?: boolean;
  onImageViewerRequest?: (eventId: string, alt: string) => void;
  thumbnailPreference?: ImageThumbnailPreference;
  mediaAutoLoad?: boolean;
};

export type CompactedImageGroupProps = GroupActions & {
  /**
   * The pictures of the group, the first one first. One alone is the picture
   * of a message, whose own the menu and the reactions are.
   */
  items: EventItem[];
  /** Lays the pictures out in rows instead of one scrolling strip. */
  wrap?: boolean;
  /** The item to mark, when it is one of the group's. */
  highlightedId?: string;
};

type CompactedImageTileProps = GroupActions & {
  item: EventItem;
  /** The first picture's id is already on the message around the group. */
  head: boolean;
  /** No group: only the picture. */
  alone?: boolean;
  highlight?: boolean;
  tileRef?: (node: HTMLDivElement | null) => void;
};

/** One picture of a group, with its own reactions and menu. */
function CompactedImageTile({
  roomId,
  focus,
  showHidden,
  item,
  head,
  alone,
  highlight,
  tileRef,
  canSendReaction,
  canPinEvent,
  hideReadReceipts,
  showDeveloperTools,
  isPinned,
  canDelete,
  onReply,
  offersReply,
  onReactionToggle,
  onEdit,
  onPinToggle,
  outlineAttachment,
  onImageViewerRequest,
  thumbnailPreference,
  mediaAutoLoad,
}: CompactedImageTileProps) {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [emojiBoardAnchor, setEmojiBoardAnchor] = useState<RectCords>();
  const { eventId } = item;
  const content = (item.body.t === 'message' ? item.body.content : {}) as IImageContent;
  const localEcho = isLocalEcho(item);
  const unsent = unsentState(item) !== undefined;
  const failed = isFailedToSend(item);
  const redacted = item.body.t === 'redacted';
  const canReact = !!canSendReaction && !localEcho && !redacted;
  const canReply = offersReply && !localEcho && item.canReply;
  // A thread starts at a message that is not itself in one. As in v1.9.3,
  // "Reply in thread" picks the message as the one answered, in its thread;
  // the thread opens once the answer is sent.
  const canReplyInThread = canReply && !item.threadRoot;
  const canEdit = canEditMessage(item) && !!onEdit;
  // As in `Message`: what an open menu offers stays where it is.
  const offers = useHeldWhile(!!menuAnchor, {
    sent: !localEcho,
    resend: failed,
    discard: unsent || failed,
    react: canReact,
    reactions: item.reactions.length > 0,
    reply: canReply,
    replyInThread: canReplyInThread,
    edit: canEdit,
    pin: !!eventId && !!canPinEvent && !!onPinToggle,
    remove: !localEcho && !redacted && canDelete(item),
    report: !localEcho && !item.isOwn,
  });

  const longPressHandlers = useLongPress(
    ({ x, y }) => setMenuAnchor({ x, y, width: 0, height: 0 }),
    { identity: item.id }
  );

  if (content.msgtype !== 'm.image') return null;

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
    setMenuAnchor({ x: evt.clientX, y: evt.clientY, width: 0, height: 0 });
  };

  const handleAddReactions = () => {
    const rect = menuAnchor;
    closeMenu();
    setTimeout(() => {
      setEmojiBoardAnchor(rect);
    }, 100);
  };

  const picture = (
    <MediaShownForProvider roomId={roomId} eventId={eventId ?? undefined}>
      <MImage
        content={content}
        outlined={outlineAttachment}
        renderImageContent={(props) => (
          <ImageContent
            {...props}
            autoPlay={mediaAutoLoad}
            senderId={item.sender}
            onImageViewerRequest={
              onImageViewerRequest && eventId
                ? (alt) => onImageViewerRequest(eventId, alt)
                : undefined
            }
            thumbnailPreference={thumbnailPreference}
            showDeveloperTools={showDeveloperTools}
            renderImage={(imgProps) => <Image {...imgProps} />}
            renderViewer={(viewerProps) => <ImageViewer {...viewerProps} />}
          />
        )}
      />
    </MediaShownForProvider>
  );

  // The same element around the picture as in a group, which it may become.
  if (alone) return <div style={{ display: 'contents' }}>{picture}</div>;

  return (
    <div
      ref={tileRef}
      className={classNames(css.Tile, highlight && css.TileHighlight)}
      data-image-tile
      data-item-id={head ? undefined : item.id}
      data-message-id={head ? undefined : eventId}
      {...droppedPlace(eventId)}
      onContextMenu={handleTileContextMenu}
      {...longPressHandlers}
    >
      {picture}
      {(unsent || failed) && (
        <MessageSendStatus roomId={roomId} focus={focus} showHidden={showHidden} item={item} />
      )}
      {isUploading(item) && (
        <MessageUploading roomId={roomId} focus={focus} showHidden={showHidden} item={item} />
      )}
      {item.reactions.length > 0 && (
        <Reactions
          data-copy="skip"
          className={css.TileReactions}
          roomId={roomId}
          item={item}
          canSendReaction={canSendReaction}
          onReactionToggle={onReactionToggle}
        />
      )}
      <div data-copy="skip" style={{ display: 'contents' }}>
        <MessageDroppedSends item={item} />
      </div>
      <div data-copy="skip" className={css.TileOptions}>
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
                {offers.react && (
                  <MessageQuickReactions
                    roomId={roomId}
                    onReaction={(key, shortcode) => {
                      onReactionToggle(item.id, key, shortcode);
                      closeMenu();
                    }}
                  />
                )}
                <Box direction="Column" gap="100">
                  {offers.resend && (
                    <MessageResendItem
                      roomId={roomId}
                      focus={focus}
                      showHidden={showHidden}
                      item={item}
                      onClose={closeMenu}
                    />
                  )}
                  {offers.discard && (
                    <MessageDiscardItem
                      roomId={roomId}
                      focus={focus}
                      showHidden={showHidden}
                      item={item}
                      onClose={closeMenu}
                    />
                  )}
                  {offers.react && (
                    <MenuItem
                      size="300"
                      after={<Icon size="100" src={Icons.SmilePlus} />}
                      radii="300"
                      onClick={handleAddReactions}
                    >
                      <Text className={MessageMenuItemText} as="span" size="T300" truncate>
                        Add Reaction
                      </Text>
                    </MenuItem>
                  )}
                  {offers.reactions && (
                    <MessageAllReactionItem roomId={roomId} item={item} onClose={closeMenu} />
                  )}
                  {offers.reply && (
                    <MenuItem
                      size="300"
                      after={<Icon size="100" src={Icons.ReplyArrow} />}
                      radii="300"
                      onClick={() => {
                        onReply(item);
                        closeMenu();
                      }}
                    >
                      <Text className={MessageMenuItemText} as="span" size="T300" truncate>
                        Reply
                      </Text>
                    </MenuItem>
                  )}
                  {offers.replyInThread && (
                    <MenuItem
                      size="300"
                      after={<Icon src={Icons.ThreadPlus} size="100" />}
                      radii="300"
                      onClick={() => {
                        onReply(item, true);
                        closeMenu();
                      }}
                    >
                      <Text className={MessageMenuItemText} as="span" size="T300" truncate>
                        Reply in Thread
                      </Text>
                    </MenuItem>
                  )}
                  {offers.edit && (
                    <MenuItem
                      size="300"
                      after={<Icon size="100" src={Icons.Pencil} />}
                      radii="300"
                      onClick={() => {
                        closeMenu();
                        setTimeout(() => onEdit?.(item), 100);
                      }}
                    >
                      <Text className={MessageMenuItemText} as="span" size="T300" truncate>
                        Edit Message
                      </Text>
                    </MenuItem>
                  )}
                  {offers.sent && !hideReadReceipts && (
                    <MessageReadReceiptItem
                      roomId={roomId}
                      focus={focus}
                      item={item}
                      onClose={closeMenu}
                    />
                  )}
                  {showDeveloperTools && (
                    <MessageSourceCodeItem roomId={roomId} item={item} onClose={closeMenu} />
                  )}
                  <MessageCopyTextItem item={item} onClose={closeMenu} />
                  <MessageDownloadImageItem item={item} onClose={closeMenu} />
                  <MessageHideMediaItem item={item} onClose={closeMenu} />
                  <MessageHideUserMediaItem item={item} onClose={closeMenu} />
                  {offers.sent && (
                    <MessageCopyLinkItem roomId={roomId} item={item} onClose={closeMenu} />
                  )}
                  {offers.pin && eventId && (
                    <MessagePinItem
                      pinned={isPinned(eventId)}
                      onToggle={() => onPinToggle?.(eventId)}
                      onClose={closeMenu}
                    />
                  )}
                </Box>
                {(offers.remove || offers.report) && (
                  <>
                    <Line size="300" />
                    <Box direction="Column" gap="100">
                      {offers.remove && (
                        <MessageDeleteItem
                          roomId={roomId}
                          focus={focus}
                          showHidden={showHidden}
                          item={item}
                          onClose={closeMenu}
                        />
                      )}
                      {offers.report && (
                        <MessageReportItem roomId={roomId} item={item} onClose={closeMenu} />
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
            aria-label="Image options"
            aria-pressed={!!menuAnchor}
          >
            <Icon src={Icons.VerticalDots} size="100" />
          </IconButton>
        </PopOut>
        <PopOut
          wideSheet
          position="Bottom"
          align={emojiBoardAnchor?.width === 0 ? 'Start' : 'End'}
          offset={emojiBoardAnchor?.width === 0 ? 0 : undefined}
          anchor={emojiBoardAnchor}
          content={
            <EmojiBoard
              suggestionContext="reaction"
              roomId={roomId}
              returnFocusOnDeactivate={false}
              allowTextCustomEmoji
              onEmojiSelect={(key, shortcode) => {
                onReactionToggle(item.id, key, shortcode);
                closeEmojiBoard();
              }}
              onCustomEmojiSelect={(mxc, shortcode) => {
                onReactionToggle(item.id, mxc, shortcode);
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

/** An element that takes no part in the layout itself. */
const holder = (): HTMLElement => {
  const element = document.createElement('div');
  element.style.display = 'contents';
  return element;
};

/** Where `node`, which holds a picture, is in the page. */
function PicturePlace({ node }: { node: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.append(node);
  }, [node]);
  return <div ref={ref} style={{ display: 'contents' }} />;
}

/**
 * Pictures one sender sent one after another, side by side in one message:
 * a strip that scrolls sideways, or rows when `wrap` is set.
 *
 * Each is drawn into an element of its own that goes along when others join
 * or leave, and the first one is another: it is not drawn again.
 */
export function CompactedImageGroup({
  items,
  wrap,
  highlightedId,
  ...actions
}: CompactedImageGroupProps) {
  const tileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const setTileRef = useCallback(
    (id: string) => (node: HTMLDivElement | null) => {
      if (node) {
        tileRefs.current.set(id, node);
        return;
      }
      tileRefs.current.delete(id);
    },
    []
  );

  // A marked picture further along the strip is scrolled into view, as in
  // v1.9.3 with an animation.
  useEffect(() => {
    if (!highlightedId || wrap) return;
    const tile = tileRefs.current.get(highlightedId);
    if (!tile) return;
    requestAnimationFrame(() => {
      tile.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    });
  }, [highlightedId, wrap]);

  const [keys] = useState(() => new RowKeys());
  const [nodes] = useState(() => new Map<string, HTMLElement>());
  const nodeOf = (key: string): HTMLElement => {
    const node = nodes.get(key) ?? holder();
    nodes.set(key, node);
    return node;
  };
  const alone = items.length === 1;
  const places = items.map((item) => {
    const key = keys.of(item);
    return <PicturePlace key={key} node={nodeOf(key)} />;
  });

  return (
    <>
      {items.map((item, index) => {
        const key = keys.of(item);
        return createPortal(
          <CompactedImageTile
            item={item}
            head={index === 0}
            alone={alone}
            highlight={item.id === highlightedId}
            tileRef={setTileRef(item.id)}
            {...actions}
          />,
          nodeOf(key),
          key
        );
      })}
      {alone ? (
        places
      ) : (
        <UrlPreviewHolder className={css.GroupRoot} wrap={wrap} data-testid="image-group">
          {places}
        </UrlPreviewHolder>
      )}
    </>
  );
}
