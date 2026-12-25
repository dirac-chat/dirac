import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  ProgressBar,
  RectCords,
  Text,
  Tooltip,
  TooltipProvider,
  as,
  color,
  config,
} from 'folds';
import React, {
  MouseEventHandler,
  ReactNode,
  TouchEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import { useHover, useFocusWithin, useFocusRing } from 'react-aria';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import classNames from 'classnames';
import { useAtom, useSetAtom } from 'jotai';
import { BackendError } from '../../../../backend/client';
import {
  AvatarBase,
  CompactLayout,
  MessageBase,
  ModernLayout,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import { trimReplyFromBody } from '../../../utils/room';
import { shownTextOf } from '../../../utils/copyChatLog';
import { useHeld } from '../../replaced-identity';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { useTimeZone, type SettingValue } from '../../../state/preferences';
import * as css from './styles.css';
import { useMessageViewerAtom } from './messageViewer';
import { doubleClickReplies } from './doubleClickReply';
import {
  QUIET_FOR_MS,
  canResend,
  failedState,
  failedText,
  sendingText,
  unsentState,
} from './sendStatus';
import { Announced } from '../../../components/Announced';
import { EmojiBoard } from '../../../components/emoji-board';
import { MessageEditor } from './MessageEditor';
import { UserAvatar } from '../../../components/user-avatar';
import { IdBeside } from '../../../components/user-id';
import { copyToClipboard, copyToClipboardWhenReady } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoomEvent } from '../../../plugins/matrix-to';
import { MATRIX_SPOILER_PROPERTY_NAME } from '../../../../types/matrix/common';
import {
  HIDE_USER_MEDIA_TITLE,
  UNHIDE_USER_MEDIA_TITLE,
  hiddenMediaKey,
  hiddenUserMediaKey,
  revealedMediaKey,
} from '../../../state/hiddenMedia';
import {
  useIsMediaHidden,
  useMediaVisibility,
  useSetMediaHidden,
} from '../../../state/hooks/hiddenMedia';
import { PowerIcon } from '../../../components/power';
import { useNameColor } from '../../../hooks/useNameColor';
import { useHeldWhile } from '../../../hooks/useHeldWhile';
import { namePictureUrl } from '../../../utils/nameHue';
import { useLastKnownPortrait } from '../../../utils/currentPortraits';
import { SenderLook } from '../../../hooks/usePowerTags';
import { PopOut } from '../../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { isInteractivePressTarget, useLongPress } from '../../../hooks/useLongPress';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { mediaStableId } from '../../../utils/downloadName';
import { useMediaDownload } from '../../../hooks/useMediaDownload';
import { MessageEmojisItem } from './MessageEmojisItem';
import { MessageStickerItem } from './MessageStickerItem';
import { messageContent } from './messageEmojis';
import { replyDraftOf } from './replyDraft';
import { canEditMessage } from './messageEdit';
import { EventItem, Focus, UserRef } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { droppedHereAtom, droppedPlace, droppedText } from '../../../utils/droppedSends';
import { usePushNotice } from '../../../hooks/useNotice';
import { memberName, senderNameOf, senderNameShared, useMember } from '../../../hooks/useMembers';
import { useMediaClient, useMediaUrl } from '../../../hooks/useMediaClient';
import { useQuickReactions } from '../../../hooks/useRecentEmoji';
import { PackMedia } from '../../../components/PackMedia';
import { SwipeReply, SwipeReplyHandle } from './SwipeReply';
import { ToolbarReactions, createFlag } from './ToolbarReactions';
import { nameInWords } from '../../../utils/nameInWords';

export type ReactionHandler = (keyOrMxc: string, shortcode: string) => void;

type MessageQuickReactionsProps = {
  roomId?: string;
  onReaction: ReactionHandler;
};
/** Quick reaction shortcuts at the top of a message's menu. */
export const MessageQuickReactions = as<'div', MessageQuickReactionsProps>(
  ({ onReaction, roomId, ...props }, ref) => {
    const reactions = useQuickReactions(true);

    return (
      <>
        <Box
          style={{ padding: config.space.S200 }}
          alignItems="Center"
          justifyContent="Center"
          gap="200"
          {...props}
          ref={ref}
        >
          {reactions.map((emoji) => {
            const isCustom = 'url' in emoji;
            const key = isCustom ? emoji.url : emoji.unicode;
            return (
              <IconButton
                key={key}
                className={css.MessageQuickReaction}
                size="300"
                variant="SurfaceVariant"
                radii="Pill"
                title={emoji.shortcode}
                aria-label={`React with ${emoji.shortcode}`}
                onClick={() => onReaction(key, emoji.shortcode)}
              >
                {isCustom ? (
                  <PackMedia
                    asked
                    interactive={false}
                    roomId={roomId}
                    mxc={key}
                    size={32}
                    alt={emoji.shortcode}
                    style={{ width: '1em', height: '1em', objectFit: 'contain' }}
                  />
                ) : (
                  <Text size="T500">{emoji.unicode}</Text>
                )}
              </IconButton>
            );
          })}
        </Box>
        <Line size="300" />
      </>
    );
  }
);

/**
 * True while an event is a local echo: it has no event ID yet, so anything
 * that addresses it by ID (replies, pins, receipts, permalinks) has to wait
 * until the server has it.
 */
export const isLocalEcho = (item: EventItem): boolean => !item.eventId;

export const isFailedToSend = (item: EventItem): boolean => failedState(item) !== undefined;

/** Where the send queue keeps a file it has not uploaded yet. */
const LOCAL_MEDIA_PREFIX = 'mxc://send-queue.localhost/';

/**
 * An attachment the send queue has not sent yet: its file is still going up,
 * or waits for its turn.
 */
export const isUploading = (item: EventItem): boolean => {
  const state = unsentState(item);
  if (!state) return false;
  if (state.t === 'pending' && state.progress) return true;
  if (item.body.t !== 'message') return false;
  const content = item.body.content as { url?: unknown; file?: { url?: unknown } };
  const url = content.url ?? content.file?.url;
  return typeof url === 'string' && url.startsWith(LOCAL_MEDIA_PREFIX);
};

type ItemProps = {
  roomId: string;
  item: EventItem;
  onClose?: () => void;
};

export const MessageAllReactionItem = as<'button', ItemProps>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const setViewer = useSetAtom(useMessageViewerAtom());

    // Close this menu first, then open the reactions viewer (rendered outside the
    // menu by MessageViewerRenderer) so it replaces the menu rather than stacking.
    // The timeout mirrors handleAddReactions: closeMenu unmounts the menu drawer,
    // which calls history.back(); opening synchronously would let that back()'s
    // popstate immediately close the just-opened viewer drawer.
    return (
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.Smile} />}
        radii="300"
        onClick={() => {
          onClose?.();
          setTimeout(() => {
            setViewer({ kind: 'reactions', roomId, item });
          }, 100);
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          View Reactions
        </Text>
      </MenuItem>
    );
  }
);

export const MessageReadReceiptItem = as<'button', ItemProps & { focus: Focus }>(
  ({ roomId, focus, item, onClose, ...props }, ref) => {
    const setViewer = useSetAtom(useMessageViewerAtom());

    // See MessageAllReactionItem: close the menu, then open the viewer after the
    // menu's history.back() popstate settles, so the viewer isn't auto-dismissed.
    return (
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.CheckTwice} />}
        radii="300"
        onClick={() => {
          onClose?.();
          setTimeout(() => {
            setViewer({ kind: 'readReceipts', roomId, focus, item });
          }, 100);
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Read Receipts
        </Text>
      </MenuItem>
    );
  }
);

export const MessageSourceCodeItem = as<'button', ItemProps>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const setViewer = useSetAtom(useMessageViewerAtom());

    // See MessageAllReactionItem for the wait.
    const handleClick = () => {
      onClose?.();
      setTimeout(() => setViewer({ kind: 'source', roomId, item }), 100);
    };

    return (
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.BlockCode} />}
        radii="300"
        onClick={handleClick}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          View Source
        </Text>
      </MenuItem>
    );
  }
);

export const MessageCopyLinkItem = as<'button', ItemProps>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const command = useCommand();
    const pushNotice = usePushNotice();

    const handleCopy = () => {
      const { eventId } = item;
      onClose?.();
      if (!eventId) return;
      const threadRoot = item.threadRoot ?? (item.threadSummary ? eventId : undefined);
      const link = command('room.via', { roomId })
        .catch(() => [] as string[])
        .then((via) => getMatrixToRoomEvent(roomId, eventId, via, threadRoot));
      copyToClipboardWhenReady(link).then((copied) => {
        if (!copied) pushNotice('Could not copy the link to the message.', 'error');
      });
    };

    return (
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.Link} />}
        radii="300"
        onClick={handleCopy}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Copy Link
        </Text>
      </MenuItem>
    );
  }
);

/** Whether a message says anything: words of its own, or the name of its file. */
const hasTextToCopy = (item: EventItem): boolean => {
  const { body, formatted_body: formatted } = messageContent(item) ?? {};
  return typeof body === 'string' && !!(trimReplyFromBody(body).trim() || formatted);
};

/** The text its row shows; the name of a file, which may show only as a picture, else. */
const textToCopy = (item: EventItem): string => {
  const shown = shownTextOf(item.id);
  if (shown !== undefined) return shown;
  const body = messageContent(item)?.body;
  return typeof body === 'string' ? trimReplyFromBody(body).trimEnd() : '';
};

type MessageImageAttachment = {
  body: string;
  filename?: string;
  mimeType: string;
  url: string;
  encInfo?: EncryptedAttachmentInfo;
};
type MediaContent = {
  msgtype?: string;
  body?: string;
  filename?: string;
  url?: string;
  file?: EncryptedAttachmentInfo & { url?: string };
  info?: { mimetype?: string };
};
const getMessageImageAttachment = (item: EventItem): MessageImageAttachment | undefined => {
  if (item.body.t !== 'message') return undefined;
  const content = messageContent(item) as MediaContent | undefined;
  if (!content || content.msgtype !== 'm.image') return undefined;

  const url = content.file?.url ?? content.url;
  if (typeof url !== 'string') return undefined;

  return {
    body: content.filename ?? content.body ?? 'Image',
    filename: typeof content.filename === 'string' ? content.filename : undefined,
    mimeType: content.info?.mimetype ?? FALLBACK_MIMETYPE,
    url,
    encInfo: content.file,
  };
};

// The mxc content-URI of an image/video/sticker attachment, used as the key
// for the local "Hide" state. Returns undefined for non-media or redacted
// events. Stickers carry no msgtype but are content-wise just images; keying
// by mxc means hiding one hides that sticker everywhere, including reposts.
const getMessageHidableMediaUrl = (item: EventItem): string | undefined => {
  const content = messageContent(item) as MediaContent | undefined;
  if (!content) return undefined;
  const isSticker = item.body.t === 'sticker';
  if (!isSticker && content.msgtype !== 'm.image' && content.msgtype !== 'm.video') {
    return undefined;
  }
  const url = content.file?.url ?? content.url;
  return typeof url === 'string' ? url : undefined;
};

type MessageItemProps = {
  item: EventItem;
  onClose?: () => void;
};
// Same resolution as the tile itself (state/mediaVisibility.ts): "Hide" only
// when nothing already hides the media, "Re-hide" after a spoiler / filter
// reveal, "Unhide" for a manual hide. Nothing is offered while a rule still
// hides the item — the tile's tap is the reveal.
export function MessageHideMediaItem({ item, onClose }: MessageItemProps) {
  const url = getMessageHidableMediaUrl(item);
  const content = messageContent(item) ?? {};
  const visibility = useMediaVisibility({
    hideKey: url ? hiddenMediaKey(url) : '',
    revealKey: url ? revealedMediaKey(url) : '',
    senderId: item.sender,
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
  });

  if (!url || !visibility.hideLabel) return null;

  const handleClick = () => {
    visibility.hide();
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={
        <Icon size="100" src={visibility.hideAction === 'unhide' ? Icons.Eye : Icons.EyeBlind} />
      }
      radii="300"
      onClick={handleClick}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        {visibility.hideLabel}
      </Text>
    </MenuItem>
  );
}

// Per-user media filter: every image/video/sticker/link-preview this sender
// posts renders blurred with a "Filtered" chip until revealed (session only).
// Softer than ignoring the user; meant for senders who post NSFW/disturbing
// media. Offered on every message from another user — the action is
// account-wide, not per-message, so it must not require finding a media
// message from them.
export function MessageHideUserMediaItem({ item, onClose }: MessageItemProps) {
  const key = hiddenUserMediaKey(item.sender);
  const filtered = useIsMediaHidden(key);
  const setMediaHidden = useSetMediaHidden();

  if (item.isOwn) return null;

  const handleToggle = () => {
    setMediaHidden({ type: filtered ? 'SHOW' : 'HIDE', key });
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.ShieldUser} />}
      radii="300"
      onClick={handleToggle}
      title={filtered ? UNHIDE_USER_MEDIA_TITLE : HIDE_USER_MEDIA_TITLE}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        {filtered ? 'Unhide media' : 'Hide media'}
      </Text>
    </MenuItem>
  );
}

export function MessageCopyTextItem({ item, onClose }: MessageItemProps) {
  const pushNotice = usePushNotice();
  if (!hasTextToCopy(item)) return null;

  const handleCopy = () => {
    copyToClipboard(textToCopy(item)).then((copied) => {
      if (!copied) pushNotice('Could not copy the text of the message.', 'error');
    });
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Message} />}
      radii="300"
      onClick={handleCopy}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Copy Text
      </Text>
    </MenuItem>
  );
}

// Touch only: the bubble has `user-select: none` so long-press reliably opens
// the menu rather than starting a native selection. This opens the body text in
// a selectable box (TextViewer) for snippet copying, hosted by
// MessageViewerRenderer outside the menu — same pattern as the reactions viewer.
export function MessageSelectTextItem({ item, onClose }: MessageItemProps) {
  const setViewer = useSetAtom(useMessageViewerAtom());
  if (!hasTextToCopy(item)) return null;

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Text} />}
      radii="300"
      onClick={() => {
        const text = textToCopy(item);
        onClose?.();
        // See MessageAllReactionItem: let the menu's history.back() settle
        // before opening, so the viewer isn't auto-dismissed.
        setTimeout(() => {
          setViewer({ kind: 'selectText', text });
        }, 100);
      }}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Select Text
      </Text>
    </MenuItem>
  );
}

export function MessageDownloadImageItem({ item, onClose }: MessageItemProps) {
  const media = useMediaClient();
  const startDownload = useMediaDownload();
  const imageAttachment = getMessageImageAttachment(item);

  if (!imageAttachment) return null;

  const handleDownload = () => {
    onClose?.();
    startDownload({
      src: media.mxcUrlToHttp(imageAttachment.url),
      encInfo: imageAttachment.encInfo,
      mimeType: imageAttachment.mimeType,
      filename: imageAttachment.filename,
      body: imageAttachment.body,
      stableId: mediaStableId(imageAttachment.encInfo, imageAttachment.url),
      nameUrl: imageAttachment.url,
      kind: 'image',
    });
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Download} />}
      radii="300"
      onClick={handleDownload}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Download Image
      </Text>
    </MenuItem>
  );
}

export const MessagePinItem = as<
  'button',
  {
    pinned: boolean;
    onToggle: () => void;
    onClose?: () => void;
  }
>(({ pinned, onToggle, onClose, ...props }, ref) => (
  <MenuItem
    size="300"
    after={<Icon size="100" src={Icons.Pin} />}
    radii="300"
    onClick={() => {
      onToggle();
      onClose?.();
    }}
    {...props}
    ref={ref}
  >
    <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
      {pinned ? 'Unpin Message' : 'Pin Message'}
    </Text>
  </MenuItem>
));

export const MessageDeleteItem = as<'button', ItemProps & { focus: Focus; showHidden: boolean }>(
  ({ roomId, focus, showHidden, item, onClose, ...props }, ref) => {
    const setViewer = useSetAtom(useMessageViewerAtom());

    // See MessageReadReceiptItem: close the menu, then open the confirmation after
    // the menu's history.back() popstate settles, so the drawer replaces the menu
    // instead of opening behind it (mobile) / stacking under it.
    return (
      <Button
        data-ui-menu-item
        variant="Critical"
        fill="None"
        size="300"
        after={<Icon size="100" src={Icons.Delete} />}
        radii="300"
        onClick={() => {
          onClose?.();
          setTimeout(() => {
            setViewer({ kind: 'delete', roomId, focus, showHidden, itemId: item.id });
          }, 100);
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Delete
        </Text>
      </Button>
    );
  }
);

export const MessageReportItem = as<'button', ItemProps>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const setViewer = useSetAtom(useMessageViewerAtom());

    return (
      <Button
        data-ui-menu-item
        variant="Critical"
        fill="None"
        size="300"
        after={<Icon size="100" src={Icons.Warning} />}
        radii="300"
        onClick={() => {
          const { eventId } = item;
          onClose?.();
          if (!eventId) return;
          setTimeout(() => setViewer({ kind: 'report', roomId, eventId }), 100);
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Report
        </Text>
      </Button>
    );
  }
);

/**
 * Sends a failed event again, or gives up on it. A menu that was open before
 * the event was sent still offers both: there is nothing left to do then.
 */
const useEchoActions = (roomId: string, focus: Focus, showHidden: boolean, item: EventItem) => {
  const command = useCommand();
  const itemId = item.id;
  const pushNotice = usePushNotice();
  const failed = failedState(item) !== undefined;
  const notSent = failed || unsentState(item) !== undefined;
  const resend = useCallback(() => {
    if (!failed) return;
    command('timeline.retry', { roomId, focus, showHidden, itemId }).catch((error) => {
      if (error instanceof BackendError && error.code === 'cancelled') return;
      console.error('[Message] Failed to resend event:', error);
      pushNotice('Failed to resend the message', 'error');
    });
  }, [failed, command, roomId, focus, showHidden, itemId, pushNotice]);
  const discard = useCallback(() => {
    if (!notSent) return;
    command('timeline.cancel', { roomId, focus, showHidden, itemId })
      .then(({ cancelled }) => {
        // The event was already on its way: it arrives, and the item turns
        // into the sent message, with its usual Delete.
        if (!cancelled) pushNotice('Too late to cancel: the message was already being sent');
      })
      .catch((error) => {
        if (error instanceof BackendError && error.code === 'cancelled') return;
        console.error('[Message] Failed to discard pending event:', error);
        pushNotice('Failed to cancel the message', 'error');
      });
  }, [notSent, command, roomId, focus, showHidden, itemId, pushNotice]);
  return { resend, discard };
};

type MessageKeyForwarderProps = {
  forwarder: UserRef;
};
// Keys received with an invite (encrypted history sharing) are only as trustworthy
// as the user who shared them, so the spec requires naming that user.
function MessageKeyForwarder({ forwarder }: MessageKeyForwarderProps) {
  const { userId } = forwarder;
  const name = memberName(forwarder, userId);
  const caveat = `${userId} shared the keys to this message when they invited you. Its authenticity can't be verified.`;

  return (
    <Box
      className={css.MessageKeyForwarder}
      alignItems="Center"
      gap="100"
      role="note"
      aria-label={`Keys shared by ${nameInWords(name)}. ${caveat}`}
      title={caveat}
    >
      <Icon size="50" src={Icons.ShieldUser} />
      <Text as="span" size="T200" priority="300" truncate>
        Keys shared by {name}
      </Text>
    </Box>
  );
}

type EchoProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
};

/** Whether the quiet time after a message was sent is over. */
const useIsLate = (since: number | undefined): boolean => {
  // A clock set back meanwhile must not keep a message quiet for longer.
  const [firstSeen] = useState(() => Date.now());
  const lateAt = since === undefined ? undefined : Math.min(since, firstSeen) + QUIET_FOR_MS;
  const [, setPassed] = useState(0);
  useEffect(() => {
    if (lateAt === undefined) return undefined;
    const left = lateAt - Date.now();
    if (left <= 0) return undefined;
    const timer = setTimeout(() => setPassed(lateAt), left);
    return () => clearTimeout(timer);
  }, [lateAt]);
  return lateAt !== undefined && Date.now() >= lateAt;
};

/**
 * What a message not sent yet says of its sending. While Dirac sends it by
 * itself: nothing, then "Sending…" once a try did not work, then also why,
 * {@link QUIET_FOR_MS} after the user sent it. Once Dirac gave up or needs
 * the user: that it failed, why, and what to do.
 */
export function MessageSendStatus({ roomId, focus, showHidden, item }: EchoProps) {
  const { resend, discard } = useEchoActions(roomId, focus, showHidden, item);
  const zone = useTimeZone();
  const unsent = unsentState(item);
  const failed = failedState(item);
  const held = useHeld(roomId, failed?.reason);
  const late = useIsLate(unsent?.since);
  const uploading = isUploading(item);
  // Said once, it stays until the message is sent: a state in between two
  // tries must not take the line away and bring it back.
  const [said, setSaid] = useState(false);
  const text = unsent && sendingText(unsent, { late, shown: said, uploading, zone });
  if (text !== undefined && !uploading && !said) setSaid(true);

  // An end not sent leaves the poll open: nothing is deleted.
  const edit = !isLocalEcho(item);
  const remove = item.body.t === 'pollEnd' || edit ? 'cancel' : 'delete';
  // A failure is announced when it happens, not when the message comes on
  // the screen again.
  const [knownFailure, setKnownFailure] = useState(!!failed);
  if (knownFailure && !failed) setKnownFailure(false);
  return (
    <>
      <Announced aria-live={knownFailure ? 'off' : 'polite'}>
        {failed && (
          <Box
            className={css.MessageFailedToSend}
            alignItems="Center"
            gap="200"
            wrap="Wrap"
            data-send-state="failed"
          >
            <Box alignItems="Center" gap="100">
              <Icon size="50" src={Icons.Warning} />
              <Text as="span" size="T200">
                {held?.text ?? failedText(failed.reason, remove, edit)}
              </Text>
            </Box>
            {held?.problem && (
              <Text as="span" size="T200" role="alert">
                {held.problem}
              </Text>
            )}
            <Box
              className={css.MessageFailedToSendActions}
              alignItems="Center"
              gap="400"
              shrink="No"
            >
              <button
                className={css.MessageFailedToSendAction}
                type="button"
                aria-busy={held?.busy || undefined}
                onClick={held?.sendAnyway ?? resend}
              >
                <Text as="span" size="T200">
                  {held ? 'Send Anyway' : 'Retry'}
                </Text>
              </button>
              <button className={css.MessageFailedToSendAction} type="button" onClick={discard}>
                <Text as="span" size="T200">
                  {remove === 'cancel' ? 'Cancel' : 'Delete'}
                </Text>
              </button>
            </Box>
          </Box>
        )}
      </Announced>
      {!failed && text !== undefined && (
        <Box
          className={css.MessageSending}
          alignItems="Center"
          gap="200"
          wrap="Wrap"
          data-send-state="sending"
        >
          <Text as="span" size="T200">
            {text}
          </Text>
          {/* An upload has its own way to cancel it, beside its bar. */}
          {late && !uploading && (
            <button className={css.MessageFailedToSendAction} type="button" onClick={discard}>
              <Text as="span" size="T200">
                Cancel
              </Text>
            </button>
          )}
        </Box>
      )}
    </>
  );
}

/**
 * Says that what the user did to this message was not sent, until dismissed.
 * What renders it is marked with `droppedPlace`.
 */
export function MessageDroppedSends({ item }: { item: EventItem }) {
  const account = useAccount();
  const own = useSignIn() ?? account;
  const [dropped, setDropped] = useAtom(droppedHereAtom);
  const here = dropped.filter((send) => send.eventId === item.eventId && send.signIn === own);
  if (here.length === 0) return null;
  const dismiss = () => setDropped((shown) => shown.filter((send) => !here.includes(send)));

  return (
    <Box
      className={css.MessageFailedToSend}
      alignItems="Center"
      gap="200"
      wrap="Wrap"
      role="status"
      data-dropped-sends
    >
      <Icon size="50" src={Icons.Warning} />
      <Text as="span" size="T200">
        {[...new Set(here.map((send) => droppedText(send, true)))].join(' ')}
      </Text>
      <button className={css.MessageFailedToSendAction} type="button" onClick={dismiss}>
        <Text as="span" size="T200">
          Dismiss
        </Text>
      </button>
    </Box>
  );
}

/** How far an attachment's upload is, with a way to give up on it. */
export function MessageUploading({ roomId, focus, showHidden, item }: EchoProps) {
  const { discard } = useEchoActions(roomId, focus, showHidden, item);
  const progress = item.sendState?.t === 'pending' ? item.sendState.progress : undefined;
  const total = progress?.total ?? 0;
  const done = progress && total > 0 && progress.current >= total;
  let label = 'Waiting to upload';
  if (done) label = 'Sending';
  else if (progress && total > 0) {
    label = `Uploading ${Math.floor((progress.current / total) * 100)}%`;
  }

  return (
    <Box
      className={css.MessageUploading}
      direction="Column"
      gap="100"
      data-upload-state={done ? 'sending' : 'uploading'}
    >
      <Text as="span" size="T200" priority="300">
        {label}
      </Text>
      <Box alignItems="Center" gap="200">
        <ProgressBar
          className={css.MessageUploadProgress}
          variant="Secondary"
          size="300"
          min={0}
          max={total > 0 ? total : 1}
          value={progress ? progress.current : 0}
        />
        <TooltipProvider
          tooltip={
            <Tooltip>
              <Text>Cancel upload</Text>
            </Tooltip>
          }
        >
          {(triggerRef) => (
            <IconButton
              ref={triggerRef}
              type="button"
              onClick={discard}
              aria-label="Cancel upload"
              variant="SurfaceVariant"
              fill="None"
              radii="Pill"
              size="300"
            >
              <Icon src={Icons.Cross} size="200" />
            </IconButton>
          )}
        </TooltipProvider>
      </Box>
    </Box>
  );
}

export const MessageResendItem = as<'button', EchoProps & { onClose?: () => void }>(
  ({ roomId, focus, showHidden, item, onClose, ...props }, ref) => {
    const { resend } = useEchoActions(roomId, focus, showHidden, item);

    return (
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.Send} />}
        radii="300"
        onClick={() => {
          onClose?.();
          resend();
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Resend
        </Text>
      </MenuItem>
    );
  }
);

/** Deletes a message that failed, or stops sending one that is not sent yet. */
export const MessageDiscardItem = as<'button', EchoProps & { onClose?: () => void }>(
  ({ roomId, focus, showHidden, item, onClose, ...props }, ref) => {
    const { discard } = useEchoActions(roomId, focus, showHidden, item);
    // An edit that failed is given up, not the message.
    const failed = isFailedToSend(item) && isLocalEcho(item);

    return (
      <Button
        data-ui-menu-item
        variant={failed ? 'Critical' : 'Secondary'}
        fill="None"
        size="300"
        after={<Icon size="100" src={failed ? Icons.Delete : Icons.Cross} />}
        radii="300"
        onClick={() => {
          // Discard synchronously right after closing the menu. The sibling
          // destructive items defer because they *open* something that must land
          // after the menu's history.back() popstate; this one opens nothing, and
          // deferring would leave the inline Retry live for another 100ms (tapping
          // it in that window makes the queued discard a silent no-op). The abrupt
          // unmount is safe — useModalHistoryClose's cleanup releases the token.
          onClose?.();
          discard();
        }}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          {failed ? 'Delete' : 'Cancel Sending'}
        </Text>
      </Button>
    );
  }
);

export type MessageProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  collapse: boolean;
  highlight: boolean;
  edit?: boolean;
  /** Whether an edit that opens with kept words may take the focus. */
  mayEditTakeFocus?: () => boolean;
  canDelete?: boolean;
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  pinned?: boolean;
  messageLayout: SettingValue<'messageLayout'>;
  messageSpacing: SettingValue<'messageSpacing'>;
  onUserClick: MouseEventHandler<HTMLButtonElement>;
  onUsernameClick: MouseEventHandler<HTMLButtonElement>;
  /** Picks the message to answer; `startThread` answers it in its thread. */
  onReply: (item: EventItem, startThread?: boolean) => void;
  /** A swipe to the left answers the message, when it can be answered at all. */
  /** Whether answering is possible here at all: the user may write. */
  offersReply?: boolean;
  onEdit?: (item?: EventItem) => void;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
  onPinToggle?: (eventId: string) => void;
  /** The message has something it no longer says to show: deleted text. */
  canToggleHiddenContent?: boolean;
  hiddenContentVisible?: boolean;
  onToggleHiddenContent?: (eventId: string) => void;
  reply?: ReactNode;
  reactions?: ReactNode;
  /** What a thread that starts at this message holds. */
  threadSummary?: ReactNode;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  /** The color of the sender's name and the icon of their power tag. */
  senderLook?: SenderLook;
  hour24Clock: boolean;
  dateFormatString: string;
  /** What it holds shows how its sending goes, and what was not sent for it (a group of pictures). */
  hideSendState?: boolean;
};
export const Message = as<'div', MessageProps>(
  (
    {
      className,
      roomId,
      focus,
      showHidden,
      item,
      collapse,
      highlight,
      edit,
      mayEditTakeFocus,
      canDelete,
      canSendReaction,
      canPinEvent,
      pinned,
      messageLayout,
      messageSpacing,
      onUserClick,
      onUsernameClick,
      onReply,
      offersReply,
      onReactionToggle,
      onEdit,
      onPinToggle,
      canToggleHiddenContent,
      hiddenContentVisible,
      onToggleHiddenContent,
      reply,
      reactions,
      threadSummary,
      hideReadReceipts,
      showDeveloperTools,
      senderLook,
      hour24Clock,
      dateFormatString,
      hideSendState,
      children,
      ...props
    },
    ref
  ) => {
    const mediaUrl = useMediaUrl();
    const senderId = item.sender;
    const redacted = item.body.t === 'redacted';

    // A local echo has no server id yet, so every id-addressed affordance
    // (reply, pin, permalink, receipt, redaction) has to wait until the event
    // lands.
    const localEcho = isLocalEcho(item);
    const failedToSend = isFailedToSend(item);
    const unsent = unsentState(item) !== undefined;
    // A deleted message shown in the timeline takes reactions like any other.
    const echoCanSendReaction = canSendReaction && !localEcho;
    // A message still on its way can be edited: the send queue applies it.
    const canEdit = canEditMessage(item) && !!onEdit;
    const canReply = !!offersReply && !localEcho && item.canReply && !!replyDraftOf(item);
    // A thread starts at a message that is not itself in one. As in v1.9.3,
    // "Reply in thread" picks the message as the one answered, in its thread;
    // the thread opens once the answer is sent.
    const canReplyInThread = canReply && !item.threadRoot;

    // On mobile, inline-on-timeline editing is cramped, fights the soft keyboard
    // and (because portal events bubble through this subtree) is swallowed by
    // the message's own touch handlers. Mobile instead edits in the main
    // composer (RoomInput), Discord-style. Desktop keeps the classic inline
    // editor in place of the body.
    const screenSize = useScreenSizeContext();
    const editInline =
      !!edit && !!onEdit && !(screenSize === ScreenSize.Mobile || mobileOrTablet());

    const autoRevealToolbar = useMediaQuery(css.MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY);
    // Latch the toolbar on the first CSS hover or keyboard focus.
    // MessageOptionsBase then stays mounted for the row's lifetime and
    // CSS alone (hover/keyboard-focus rules in
    // styles.css.ts, gated by the same media query as `autoRevealToolbar`)
    // drives showing/hiding it. That keeps the common pointerenter/leave
    // case from re-rendering this component on every hover.
    const [everInteracted, setEverInteracted] = useState(false);
    const touchAutoRevealBlockRef = useRef(false);
    const touchAutoRevealTimeoutRef = useRef<number>(undefined);
    const revealToolbar = useCallback(() => {
      if (autoRevealToolbar && !touchAutoRevealBlockRef.current) setEverInteracted(true);
    }, [autoRevealToolbar]);
    // Whether the pointer is on the message, for the toolbar's reactions
    // alone: kept out of this component's state, so that moving over rows
    // re-renders none of them.
    const pointerOn = useMemo(createFlag, []);
    const { hoverProps } = useHover({ onHoverChange: pointerOn.set });
    const { focusProps, isFocusVisible } = useFocusRing({ within: true });
    useEffect(() => {
      if (isFocusVisible) revealToolbar();
    }, [isFocusVisible, revealToolbar]);
    const [menuAnchor, setMenuAnchor] = useState<RectCords>();
    const [emojiBoardAnchor, setEmojiBoardAnchor] = useState<RectCords>();
    // What the menu offers does not change while it is open: a message sent
    // meanwhile must not put another item under the pointer.
    const offers = useHeldWhile(!!menuAnchor, {
      sent: !localEcho,
      resend: failedToSend && canResend(item),
      discard: unsent || failedToSend,
      react: !!echoCanSendReaction,
      reactions: item.reactions.length > 0,
      reply: canReply,
      replyInThread: canReplyInThread,
      edit: canEdit,
      hiddenContent: !!canToggleHiddenContent && !!onToggleHiddenContent && !!item.eventId,
      // A deleted message can only be taken off the pinned ones.
      pin: !!item.eventId && !!canPinEvent && !!onPinToggle && (!redacted || !!pinned),
      remove: !localEcho && !redacted && !!canDelete,
      report: !localEcho && !item.isOwn,
    });
    // Nothing of it is left to do with a message that was deleted.
    useEffect(() => {
      if (redacted) setMenuAnchor(undefined);
    }, [redacted]);

    useEffect(
      () => () => {
        if (touchAutoRevealTimeoutRef.current) {
          window.clearTimeout(touchAutoRevealTimeoutRef.current);
        }
      },
      []
    );

    const swipeReplyRef = useRef<SwipeReplyHandle>(null);
    const handleTouchStart: TouchEventHandler<HTMLDivElement> = useCallback((evt) => {
      swipeReplyRef.current?.onTouchStart(evt);
      touchAutoRevealBlockRef.current = true;

      if (touchAutoRevealTimeoutRef.current) {
        window.clearTimeout(touchAutoRevealTimeoutRef.current);
      }

      touchAutoRevealTimeoutRef.current = window.setTimeout(() => {
        touchAutoRevealBlockRef.current = false;
        touchAutoRevealTimeoutRef.current = undefined;
      }, 800);
    }, []);

    const handleDoubleClick: MouseEventHandler = useCallback(
      (evt) => {
        // Not from buttons, links, media, or a viewer opened from here.
        if (!doubleClickReplies(evt.currentTarget, evt.target as HTMLElement)) return;
        if (edit || !canReply) return;
        // Clear text selection caused by double-click
        window.getSelection()?.removeAllRanges();
        onReply(item);
      },
      [item, onReply, edit, canReply]
    );

    const member = useMember(roomId, senderId);
    const senderDisplayName = senderNameOf(member, item.senderProfile, senderId);
    const nameShared = senderNameShared(member, item.senderNameAmbiguous);
    // The member's picture can update before the profile on a timeline event;
    // until the member list is there, the picture it had when it last was.
    const lastPortrait = useLastKnownPortrait(roomId, senderId, member, item.ts);
    const senderAvatarMxc = namePictureUrl(member, item.senderProfile, lastPortrait);

    const usernameColor = useNameColor(senderLook, senderAvatarMxc, !collapse);
    const tagIcon = senderLook?.tagIcon;

    const headerJSX = !collapse && (
      <Box
        data-copy="skip"
        gap="300"
        direction={messageLayout === 'compact' ? 'RowReverse' : 'Row'}
        justifyContent="SpaceBetween"
        alignItems="Baseline"
        grow="Yes"
      >
        <Box className={nameShared ? css.SharedName : undefined} alignItems="Center" gap="200">
          <Username
            as="button"
            className={nameShared && messageLayout !== 'compact' ? css.NameBesideId : undefined}
            style={{ color: usernameColor }}
            data-copy="name"
            data-user-id={senderId}
            onContextMenu={onUserClick}
            onClick={onUsernameClick}
          >
            <Text as="span" size="T400" truncate>
              <UsernameBold>{senderDisplayName}</UsernameBold>
            </Text>
          </Username>
          {tagIcon && <PowerIcon size="100" iconSrc={tagIcon} name={senderLook?.tagName} />}
          {nameShared && messageLayout !== 'compact' && <IdBeside userId={senderId} />}
        </Box>
        <Box shrink="No" gap="100">
          {messageLayout === 'modern' && !nameShared && (
            <span className={css.MessageHoverSenderId}>
              <Text as="span" size="T200" priority="300">
                {senderId}
              </Text>
              <Text as="span" size="T200" priority="300">
                |
              </Text>
            </span>
          )}
          <Time
            ts={item.ts}
            compact={messageLayout === 'compact'}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </Box>
      </Box>
    );

    const avatarJSX = !collapse && messageLayout !== 'compact' && (
      <AvatarBase data-copy="skip">
        <Avatar
          className={css.MessageAvatar}
          as="button"
          size="300"
          data-user-id={senderId}
          onClick={onUserClick}
          // The name beside it is a button too, and mentions the sender.
          aria-label={`Profile of ${senderDisplayName}`}
        >
          <UserAvatar
            userId={senderId}
            src={mediaUrl(senderAvatarMxc, 48)}
            alt={senderDisplayName}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
      </AvatarBase>
    );

    const sendStatus = (unsent || failedToSend) && !hideSendState && (
      <MessageSendStatus roomId={roomId} focus={focus} showHidden={showHidden} item={item} />
    );
    // On a phone the compact layout leaves a message too narrow a column for
    // what is said here and its buttons: it takes the whole width below.
    const statusBelow = messageLayout === 'compact' && screenSize === ScreenSize.Mobile;
    const msgContentJSX = (
      <Box direction="Column" alignSelf="Start" style={{ maxWidth: '100%' }}>
        {reply}
        {/*
          Color only, and scoped to the body: folds `Text` inherits its color (its
          `priority` is opacity), so tinting here recolors the message content with
          no layout shift. `display: contents` keeps this wrapper out of the box
          tree entirely — the body stays a direct flex child of the column, exactly
          as when nothing failed — while color still inherits through it. The
          quoted reply and reactions sit outside it so a failed reply never paints
          the original message in the error tone.
        */}
        <div
          style={{
            display: 'contents',
            // An edit that failed leaves the message as it was sent.
            color: failedToSend && localEcho ? color.Critical.Main : undefined,
          }}
        >
          {editInline ? (
            <MessageEditor
              style={{
                maxWidth: '100%',
                width: '100vw',
              }}
              roomId={roomId}
              focus={focus}
              showHidden={showHidden}
              item={item}
              mayTakeFocus={mayEditTakeFocus}
              onCancel={() => onEdit?.()}
            />
          ) : (
            children
          )}
        </div>
        <div data-copy="skip" style={{ display: 'contents' }}>
          {!statusBelow && sendStatus}
          {item.keyForwarder && <MessageKeyForwarder forwarder={item.keyForwarder} />}
          {isUploading(item) && !hideSendState && (
            <MessageUploading roomId={roomId} focus={focus} showHidden={showHidden} item={item} />
          )}
          {reactions}
          {!hideSendState && <MessageDroppedSends item={item} />}
          {threadSummary}
        </div>
      </Box>
    );

    const handleContextMenu: MouseEventHandler<HTMLDivElement> = (evt) => {
      if (evt.altKey || !window.getSelection()?.isCollapsed || edit) return;
      if (isInteractivePressTarget(evt.target)) return;
      evt.preventDefault();
      setMenuAnchor({
        x: evt.clientX,
        y: evt.clientY,
        width: 0,
        height: 0,
      });
    };

    const menuOpenedByTouchRef = useRef(false);
    const menuRef = useRef<HTMLDivElement>(null);
    const longPressHandlers = useLongPress(
      useCallback(
        (point) => {
          if (edit) return;
          menuOpenedByTouchRef.current = true;
          setMenuAnchor({
            x: point.x,
            y: point.y,
            width: 0,
            height: 0,
          });
        },
        [edit]
      ),
      { identity: item.id, disabled: edit }
    );

    const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
      const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
      setMenuAnchor(target.getBoundingClientRect());
    };

    const closeMenu = () => {
      menuOpenedByTouchRef.current = false;
      setMenuAnchor(undefined);
    };

    const handleOpenEmojiBoard: MouseEventHandler<HTMLButtonElement> = (evt) => {
      const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
      setEmojiBoardAnchor(target.getBoundingClientRect());
    };
    const handleAddReactions: MouseEventHandler<HTMLButtonElement> = () => {
      const rect = menuAnchor;
      closeMenu();
      // open it with timeout because closeMenu
      // FocusTrap will return focus from emojiBoard

      setTimeout(() => {
        setEmojiBoardAnchor(rect);
      }, 100);
    };

    return (
      <MessageBase
        className={classNames(css.MessageBase, className, {
          [css.MessageToolbarPending]: !everInteracted,
        })}
        tabIndex={0}
        space={messageSpacing}
        collapse={collapse}
        highlight={highlight}
        // Marked by this device's notification settings, as the backend
        // matched the message against them.
        mention={!!item.matched?.kinds.length && !item.isOwn && !redacted}
        selected={!!menuAnchor || !!emojiBoardAnchor}
        {...(hideSendState ? undefined : droppedPlace(item.eventId, redacted))}
        {...props}
        {...hoverProps}
        {...focusProps}
        onAnimationStart={(event) => {
          props.onAnimationStart?.(event);
          if (
            event.target === event.currentTarget &&
            event.animationName === css.MessageToolbarHover
          ) {
            revealToolbar();
          }
        }}
        data-keyboard-focus={isFocusVisible}
        // The menu key asks for it on the row itself, which has the focus.
        onContextMenu={(evt) => {
          if (evt.target === evt.currentTarget) handleContextMenu(evt);
        }}
        onTouchStart={handleTouchStart}
        onDoubleClick={handleDoubleClick}
        ref={ref}
      >
        {/* As a double tap does, where a double tap does. */}
        <SwipeReply
          ref={swipeReplyRef}
          identity={item.id}
          disabled={!!edit || !canReply}
          onReply={() => onReply(item)}
        />
        {!edit && (everInteracted || !!menuAnchor || !!emojiBoardAnchor) && (
          <div
            data-copy="skip"
            className={classNames(css.MessageOptionsBase, {
              [css.MessageOptionsBaseActive]: !!menuAnchor || !!emojiBoardAnchor,
            })}
            hidden={menuOpenedByTouchRef.current}
          >
            <Menu className={css.MessageOptionsBar} variant="SurfaceVariant">
              <Box gap="100">
                {echoCanSendReaction && (
                  <ToolbarReactions
                    roomId={roomId}
                    pointerOn={pointerOn}
                    held={isFocusVisible || !!menuAnchor || !!emojiBoardAnchor}
                    onReaction={(key, shortcode) => onReactionToggle(item.id, key, shortcode)}
                  />
                )}
                {echoCanSendReaction && (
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
                        onEmojiSelect={(key) => {
                          onReactionToggle(item.id, key);
                          setEmojiBoardAnchor(undefined);
                        }}
                        onCustomEmojiSelect={(mxc, shortcode) => {
                          onReactionToggle(item.id, mxc, shortcode);
                          setEmojiBoardAnchor(undefined);
                        }}
                        requestClose={() => {
                          setEmojiBoardAnchor(undefined);
                        }}
                      />
                    }
                  >
                    <IconButton
                      onClick={handleOpenEmojiBoard}
                      variant="SurfaceVariant"
                      size="300"
                      radii="300"
                      aria-label="Add reaction"
                      aria-pressed={!!emojiBoardAnchor}
                    >
                      <Icon src={Icons.SmilePlus} size="100" />
                    </IconButton>
                  </PopOut>
                )}
                {canReply && (
                  <IconButton
                    onClick={() => onReply(item)}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    aria-label="Reply"
                  >
                    <Icon src={Icons.ReplyArrow} size="100" />
                  </IconButton>
                )}
                {canReplyInThread && (
                  <IconButton
                    onClick={() => onReply(item, true)}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    aria-label="Reply in thread"
                  >
                    <Icon src={Icons.ThreadPlus} size="100" />
                  </IconButton>
                )}
                {canEdit && (
                  <IconButton
                    onClick={() => onEdit?.(item)}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                    aria-label="Edit message"
                  >
                    <Icon src={Icons.Pencil} size="100" />
                  </IconButton>
                )}
                <PopOut
                  anchor={menuAnchor}
                  position="Bottom"
                  align={menuAnchor?.width === 0 ? 'Start' : 'End'}
                  offset={menuAnchor?.width === 0 ? 0 : undefined}
                  content={
                    <FocusTrap
                      focusTrapOptions={{
                        initialFocus: false,
                        returnFocusOnDeactivate: false,
                        onDeactivate: closeMenu,
                        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                        allowOutsideClick: drawerAwareAllowOutsideClick,
                        isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                        isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                        escapeDeactivates: stopPropagation,
                        // A local echo without a text body or media can leave no items
                        fallbackFocus: () => menuRef.current as HTMLDivElement,
                      }}
                    >
                      <Menu ref={menuRef} tabIndex={-1}>
                        {offers.discard && (
                          <>
                            <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                              {offers.resend && (
                                <MessageResendItem
                                  roomId={roomId}
                                  focus={focus}
                                  showHidden={showHidden}
                                  item={item}
                                  onClose={closeMenu}
                                />
                              )}
                              <MessageDiscardItem
                                roomId={roomId}
                                focus={focus}
                                showHidden={showHidden}
                                item={item}
                                onClose={closeMenu}
                              />
                            </Box>
                            <Line size="300" />
                          </>
                        )}
                        {offers.react && (
                          <MessageQuickReactions
                            roomId={roomId}
                            onReaction={(key, shortcode) => {
                              onReactionToggle(item.id, key, shortcode);
                              closeMenu();
                            }}
                          />
                        )}
                        <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                          {offers.react && (
                            <MenuItem
                              size="300"
                              after={<Icon size="100" src={Icons.SmilePlus} />}
                              radii="300"
                              onClick={handleAddReactions}
                            >
                              <Text
                                className={css.MessageMenuItemText}
                                as="span"
                                size="T300"
                                truncate
                              >
                                Add Reaction
                              </Text>
                            </MenuItem>
                          )}
                          {offers.reactions && (
                            <MessageAllReactionItem
                              roomId={roomId}
                              item={item}
                              onClose={closeMenu}
                            />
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
                              <Text
                                className={css.MessageMenuItemText}
                                as="span"
                                size="T300"
                                truncate
                              >
                                Reply
                              </Text>
                            </MenuItem>
                          )}
                          {offers.replyInThread && (
                            <MenuItem
                              size="300"
                              after={<Icon size="100" src={Icons.ThreadPlus} />}
                              radii="300"
                              onClick={() => {
                                onReply(item, true);
                                closeMenu();
                              }}
                            >
                              <Text
                                className={css.MessageMenuItemText}
                                as="span"
                                size="T300"
                                truncate
                              >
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
                                // Close the menu first, then enter edit mode once
                                // its history.back() popstate has settled, so the
                                // menu's back-nav can't immediately cancel the
                                // edit. Mirrors the reactions / read-receipts items.
                                closeMenu();
                                setTimeout(() => onEdit?.(item), 100);
                              }}
                            >
                              <Text
                                className={css.MessageMenuItemText}
                                as="span"
                                size="T300"
                                truncate
                              >
                                Edit Message
                              </Text>
                            </MenuItem>
                          )}
                          {offers.hiddenContent && (
                            <MenuItem
                              size="300"
                              after={
                                <Icon
                                  size="100"
                                  src={hiddenContentVisible ? Icons.EyeBlind : Icons.Eye}
                                />
                              }
                              radii="300"
                              onClick={() => {
                                if (item.eventId) onToggleHiddenContent?.(item.eventId);
                                closeMenu();
                              }}
                            >
                              <Text
                                className={css.MessageMenuItemText}
                                as="span"
                                size="T300"
                                truncate
                              >
                                {hiddenContentVisible
                                  ? 'Hide earlier content'
                                  : 'Show earlier content'}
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
                            <MessageSourceCodeItem
                              roomId={roomId}
                              item={item}
                              onClose={closeMenu}
                            />
                          )}
                          <MessageCopyTextItem item={item} onClose={closeMenu} />
                          <MessageEmojisItem roomId={roomId} item={item} onClose={closeMenu} />
                          <MessageStickerItem roomId={roomId} item={item} onClose={closeMenu} />
                          {(screenSize === ScreenSize.Mobile || mobileOrTablet()) && (
                            <MessageSelectTextItem item={item} onClose={closeMenu} />
                          )}
                          <MessageDownloadImageItem item={item} onClose={closeMenu} />
                          <MessageHideMediaItem item={item} onClose={closeMenu} />
                          <MessageHideUserMediaItem item={item} onClose={closeMenu} />
                          {offers.sent && (
                            <MessageCopyLinkItem roomId={roomId} item={item} onClose={closeMenu} />
                          )}
                          {offers.pin && (
                            <MessagePinItem
                              pinned={!!pinned}
                              onToggle={() => item.eventId && onPinToggle?.(item.eventId)}
                              onClose={closeMenu}
                            />
                          )}
                        </Box>
                        {(offers.remove || offers.report) && (
                          <>
                            <Line size="300" />
                            <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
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
                                <MessageReportItem
                                  roomId={roomId}
                                  item={item}
                                  onClose={closeMenu}
                                />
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
                    onClick={handleOpenMenu}
                    aria-label="Message options"
                    aria-pressed={!!menuAnchor}
                  >
                    <Icon src={Icons.VerticalDots} size="100" />
                  </IconButton>
                </PopOut>
              </Box>
            </Menu>
          </div>
        )}
        {messageLayout === 'compact' && (
          <CompactLayout
            before={
              nameShared && headerJSX ? (
                <Box direction="Column" grow="Yes" className={css.SharedName}>
                  <Box shrink="No">{headerJSX}</Box>
                  <Box data-copy="skip" justifyContent="End" className={css.SharedName}>
                    <IdBeside userId={senderId} />
                  </Box>
                </Box>
              ) : (
                headerJSX
              )
            }
            onContextMenu={handleContextMenu}
            {...longPressHandlers}
          >
            {msgContentJSX}
          </CompactLayout>
        )}
        {statusBelow && sendStatus && <div data-copy="skip">{sendStatus}</div>}
        {messageLayout !== 'compact' && (
          <ModernLayout before={avatarJSX} onContextMenu={handleContextMenu} {...longPressHandlers}>
            {headerJSX}
            {msgContentJSX}
          </ModernLayout>
        )}
      </MessageBase>
    );
  }
);

export type EventProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  highlight: boolean;
  canDelete?: boolean;
  messageSpacing: SettingValue<'messageSpacing'>;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
};
export const Event = as<'div', EventProps>(
  (
    {
      className,
      roomId,
      focus,
      showHidden,
      item,
      highlight,
      canDelete,
      messageSpacing,
      hideReadReceipts,
      showDeveloperTools,
      children,
      ...props
    },
    ref
  ) => {
    const [hover, setHover] = useState(false);
    const { hoverProps } = useHover({ onHoverChange: setHover });
    const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setHover });
    const [menuAnchor, setMenuAnchor] = useState<RectCords>();
    const { t } = item.body;
    const stateEvent = t === 'state' || t === 'membership' || t === 'profile';
    const redacted = t === 'redacted';
    const localEcho = isLocalEcho(item);

    const handleContextMenu: MouseEventHandler<HTMLDivElement> = (evt) => {
      if (evt.altKey || !window.getSelection()?.isCollapsed) return;
      if (isInteractivePressTarget(evt.target)) return;
      evt.preventDefault();
      setMenuAnchor({
        x: evt.clientX,
        y: evt.clientY,
        width: 0,
        height: 0,
      });
    };

    const menuOpenedByTouchRef = useRef(false);
    const longPressHandlers = useLongPress(
      useCallback((point) => {
        menuOpenedByTouchRef.current = true;
        setMenuAnchor({
          x: point.x,
          y: point.y,
          width: 0,
          height: 0,
        });
      }, []),
      { identity: item.id }
    );

    const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
      const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
      setMenuAnchor(target.getBoundingClientRect());
    };

    const closeMenu = () => {
      menuOpenedByTouchRef.current = false;
      setMenuAnchor(undefined);
    };

    return (
      <MessageBase
        className={classNames(css.MessageBase, className)}
        tabIndex={0}
        space={messageSpacing}
        autoCollapse
        highlight={highlight}
        selected={!!menuAnchor}
        {...props}
        {...hoverProps}
        {...focusWithinProps}
        // As with the menu key on a message.
        onContextMenu={(evt) => {
          if (evt.target === evt.currentTarget) handleContextMenu(evt);
        }}
        ref={ref}
      >
        {(hover || !!menuAnchor) && (
          <div
            data-copy="skip"
            className={css.MessageOptionsBase}
            hidden={menuOpenedByTouchRef.current}
          >
            <Menu className={css.MessageOptionsBar} variant="SurfaceVariant">
              <Box gap="100">
                <PopOut
                  anchor={menuAnchor}
                  position="Bottom"
                  align={menuAnchor?.width === 0 ? 'Start' : 'End'}
                  offset={menuAnchor?.width === 0 ? 0 : undefined}
                  content={
                    <FocusTrap
                      focusTrapOptions={{
                        initialFocus: false,
                        returnFocusOnDeactivate: false,
                        onDeactivate: closeMenu,
                        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                        allowOutsideClick: drawerAwareAllowOutsideClick,
                        isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                        isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <Menu>
                        <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                          {!localEcho && !hideReadReceipts && (
                            <MessageReadReceiptItem
                              roomId={roomId}
                              focus={focus}
                              item={item}
                              onClose={closeMenu}
                            />
                          )}
                          {showDeveloperTools && (
                            <MessageSourceCodeItem
                              roomId={roomId}
                              item={item}
                              onClose={closeMenu}
                            />
                          )}
                          <MessageCopyTextItem item={item} onClose={closeMenu} />
                          {!localEcho && (
                            <MessageCopyLinkItem roomId={roomId} item={item} onClose={closeMenu} />
                          )}
                        </Box>
                        {!localEcho && !stateEvent && ((!redacted && canDelete) || !item.isOwn) && (
                          <>
                            <Line size="300" />
                            <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                              {!redacted && canDelete && (
                                <MessageDeleteItem
                                  roomId={roomId}
                                  focus={focus}
                                  showHidden={showHidden}
                                  item={item}
                                  onClose={closeMenu}
                                />
                              )}
                              {!item.isOwn && (
                                <MessageReportItem
                                  roomId={roomId}
                                  item={item}
                                  onClose={closeMenu}
                                />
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
                    onClick={handleOpenMenu}
                    aria-label="Event options"
                    aria-pressed={!!menuAnchor}
                  >
                    <Icon src={Icons.VerticalDots} size="100" />
                  </IconButton>
                </PopOut>
              </Box>
            </Menu>
          </div>
        )}
        <div onContextMenu={handleContextMenu} {...longPressHandlers}>
          {children}
        </div>
      </MessageBase>
    );
  }
);
