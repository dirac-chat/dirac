import {
  Avatar,
  Box,
  Button,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Line,
  Menu,
  MenuItem,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  RectCords,
  Spinner,
  Text,
  as,
  color,
  config,
} from 'folds';
import React, {
  FormEventHandler,
  MouseEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import FocusTrap from 'focus-trap-react';
import { useHover, useFocusWithin } from 'react-aria';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { EventStatus, MatrixClient, MatrixEvent, MsgType, Room, Thread } from 'matrix-js-sdk';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import classNames from 'classnames';
import { RoomPinnedEventsEventContent } from 'matrix-js-sdk/lib/types';
import { useSetAtom } from 'jotai';
import {
  AvatarBase,
  BubbleLayout,
  CompactLayout,
  MessageBase,
  ModernLayout,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import {
  canEditEvent,
  getEventEdits,
  getLatestEdit,
  getMemberAvatarMxc,
  getMemberDisplayName,
  trimReplyFromBody,
} from '../../../utils/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../../utils/matrix';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { MessageLayout, MessageSpacing, settingsAtom } from '../../../state/settings';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useRecentEmoji } from '../../../hooks/useRecentEmoji';
import * as css from './styles.css';
import { PackMedia } from '../../../components/PackMedia';
import { messageViewerAtom } from './messageViewer';
import { TextViewer } from '../../../components/text-viewer';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { EmojiBoard } from '../../../components/emoji-board';
import { MessageEditor } from './MessageEditor';
import { UserAvatar } from '../../../components/user-avatar';
import { copyToClipboard } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoomEvent } from '../../../plugins/matrix-to';
import { getViaServers } from '../../../plugins/via-servers';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { useRoomPinnedEvents } from '../../../hooks/useRoomPinnedEvents';
import { useSetting } from '../../../state/hooks/settings';
import { IImageContent } from '../../../../types/matrix/common';
import {
  HIDE_USER_MEDIA_TITLE,
  UNHIDE_USER_MEDIA_TITLE,
  hiddenMediaKey,
  hiddenUserMediaKey,
} from '../../../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../../../state/hooks/hiddenMedia';
import { MemberPowerTag, MessageEvent, StateEvent } from '../../../../types/matrix/room';
import { PowerIcon } from '../../../components/power';
import colorMXID from '../../../../util/colorMXID';
import { getPowerTagIconSrc } from '../../../hooks/useMemberPowerTag';
import { PopOut } from '../../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { useLongPress } from '../../../hooks/useLongPress';
import { useModalHistoryClose } from '../../../hooks/useModalHistoryClose';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { mediaStableId } from '../../../utils/downloadName';
import { useMediaDownload } from '../../../hooks/useMediaDownload';

export type ReactionHandler = (keyOrMxc: string, shortcode: string) => void;

type MessageQuickReactionsProps = {
  roomId?: string;
  onReaction: ReactionHandler;
};
export const MessageQuickReactions = as<'div', MessageQuickReactionsProps>(
  ({ onReaction, roomId, ...props }, ref) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
    const recentEmojis = useRecentEmoji(mx, 4);

    if (recentEmojis.length === 0) return <span />;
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
          {recentEmojis.map((emoji) => {
            const isCustom = 'url' in emoji;
            const key = isCustom ? emoji.url : emoji.unicode;
            const customUrl = isCustom ? mxcUrlToHttp(mx, emoji.url, useAuthentication) : undefined;
            return (
              <IconButton
                key={key}
                className={css.MessageQuickReaction}
                size="300"
                variant="SurfaceVariant"
                radii="Pill"
                title={emoji.shortcode}
                aria-label={emoji.shortcode}
                onClick={() => onReaction(key, emoji.shortcode)}
              >
                {isCustom && customUrl ? (
                  <PackMedia
                    interactive={false}
                    roomId={roomId}
                    mxc={key}
                    size={32}
                    alt={emoji.shortcode}
                    style={{ width: '1em', height: '1em', objectFit: 'contain' }}
                  />
                ) : (
                  <Text size="T500">{!isCustom ? emoji.unicode : emoji.shortcode}</Text>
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

export const MessageAllReactionItem = as<
  'button',
  {
    room: Room;
    relations: Relations;
    onClose?: () => void;
  }
>(({ room, relations, onClose, ...props }, ref) => {
  const setViewer = useSetAtom(messageViewerAtom);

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
          setViewer({ kind: 'reactions', room, relations });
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
});

export const MessageReadReceiptItem = as<
  'button',
  {
    room: Room;
    thread?: Thread | null;
    eventId: string;
    onClose?: () => void;
  }
>(({ room, thread, eventId, onClose, ...props }, ref) => {
  const setViewer = useSetAtom(messageViewerAtom);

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
          setViewer({ kind: 'readReceipts', room, thread, eventId });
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
});

export const MessageSourceCodeItem = as<
  'button',
  {
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const [open, setOpen] = useState(false);

  const getContent = (evt: MatrixEvent) =>
    evt.isEncrypted()
      ? {
          [`<== DECRYPTED_EVENT ==>`]: evt.getEffectiveEvent(),
          [`<== ORIGINAL_EVENT ==>`]: evt.event,
        }
      : evt.event;

  const getText = (): string => {
    const evtId = mEvent.getId()!;
    const evtTimeline = room.getTimelineForEvent(evtId);
    const edits =
      evtTimeline &&
      getEventEdits(evtTimeline.getTimelineSet(), evtId, mEvent.getType())?.getRelations();

    if (!edits) return JSON.stringify(getContent(mEvent), null, 2);

    const content: Record<string, unknown> = {
      '<== MAIN_EVENT ==>': getContent(mEvent),
    };

    edits.forEach((editEvt, index) => {
      content[`<== REPLACEMENT_EVENT_${index + 1} ==>`] = getContent(editEvt);
    });

    return JSON.stringify(content, null, 2);
  };

  const handleClose = () => {
    setOpen(false);
    onClose?.();
  };
  useModalHistoryClose('message-source', handleClose, open);

  return (
    <>
      <Overlay open={open} backdrop={<OverlayBackdrop />}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: handleClose,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
            }}
          >
            <Modal variant="Surface" size="500">
              <TextViewer
                name="Source Code"
                langName="json"
                text={getText()}
                requestClose={handleClose}
              />
            </Modal>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
      <MenuItem
        size="300"
        after={<Icon size="100" src={Icons.BlockCode} />}
        radii="300"
        onClick={() => setOpen(true)}
        {...props}
        ref={ref}
        aria-pressed={open}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          View Source
        </Text>
      </MenuItem>
    </>
  );
});

export const MessageCopyLinkItem = as<
  'button',
  {
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const handleCopy = () => {
    const eventId = mEvent.getId();
    if (!eventId) return;
    const threadRootId = mEvent.threadRootId ?? (room.getThread(eventId) ? eventId : undefined);
    copyToClipboard(getMatrixToRoomEvent(room.roomId, eventId, getViaServers(room), threadRootId));
    onClose?.();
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
});

const getMessageTextForCopy = (room: Room, mEvent: MatrixEvent): string | undefined => {
  let content = mEvent.getContent<Record<string, unknown>>();
  const evtId = mEvent.getId();
  const evtTimeline = evtId ? room.getTimelineForEvent(evtId) : undefined;
  const edits =
    evtTimeline &&
    evtId &&
    getEventEdits(evtTimeline.getTimelineSet(), evtId, mEvent.getType())?.getRelations();

  if (edits) {
    const latestEdit = getLatestEdit(mEvent, edits);
    const editedContent = latestEdit?.getContent()?.['m.new_content'];
    if (editedContent && typeof editedContent === 'object') {
      content = editedContent as Record<string, unknown>;
    }
  }

  const { body } = content;
  if (typeof body !== 'string') return undefined;
  const text = trimReplyFromBody(body);
  return text.length > 0 ? text : undefined;
};

type MessageImageAttachment = {
  body: string;
  filename?: string;
  mimeType: string;
  url: string;
  encInfo?: EncryptedAttachmentInfo;
};
const getMessageImageAttachment = (mEvent: MatrixEvent): MessageImageAttachment | undefined => {
  if (mEvent.isRedacted()) return undefined;

  const content = mEvent.getContent<IImageContent>();
  if (content.msgtype !== MsgType.Image) return undefined;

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
const getMessageHidableMediaUrl = (mEvent: MatrixEvent): string | undefined => {
  if (mEvent.isRedacted()) return undefined;
  const content = mEvent.getContent<{
    msgtype?: string;
    url?: string;
    file?: { url?: string };
  }>();
  const isSticker = mEvent.getType() === MessageEvent.Sticker;
  if (!isSticker && content.msgtype !== MsgType.Image && content.msgtype !== MsgType.Video) {
    return undefined;
  }
  const url = content.file?.url ?? content.url;
  return typeof url === 'string' ? url : undefined;
};

type MessageHideMediaItemProps = {
  mEvent: MatrixEvent;
  onClose?: () => void;
};
export function MessageHideMediaItem({ mEvent, onClose }: MessageHideMediaItemProps) {
  const url = getMessageHidableMediaUrl(mEvent);
  const key = url ? hiddenMediaKey(url) : '';
  const hidden = useIsMediaHidden(key);
  const setMediaHidden = useSetMediaHidden();

  if (!url) return null;

  const handleToggle = () => {
    setMediaHidden({ type: hidden ? 'SHOW' : 'HIDE', key });
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={hidden ? Icons.Eye : Icons.EyeBlind} />}
      radii="300"
      onClick={handleToggle}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        {hidden ? 'Unhide' : 'Hide'}
      </Text>
    </MenuItem>
  );
}

type MessageHideUserMediaItemProps = {
  mEvent: MatrixEvent;
  onClose?: () => void;
};
// Per-user media filter: every image/video/sticker/link-preview this sender
// posts renders blurred with a "Filtered" chip until revealed (session only).
// Softer than ignoring the user; meant for senders who post NSFW/disturbing
// media. Offered on every message from another user — the action is
// account-wide, not per-message, so it must not require finding a media
// message from them.
export function MessageHideUserMediaItem({ mEvent, onClose }: MessageHideUserMediaItemProps) {
  const mx = useMatrixClient();
  const senderId = mEvent.getSender();
  const key = senderId ? hiddenUserMediaKey(senderId) : '';
  const filtered = useIsMediaHidden(key);
  const setMediaHidden = useSetMediaHidden();

  if (!senderId || senderId === mx.getUserId()) return null;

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
        {filtered ? "Unhide User's Media" : "Hide User's Media"}
      </Text>
    </MenuItem>
  );
}

type MessageCopyTextItemProps = {
  room: Room;
  mEvent: MatrixEvent;
  onClose?: () => void;
};
export function MessageCopyTextItem({ room, mEvent, onClose }: MessageCopyTextItemProps) {
  const text = getMessageTextForCopy(room, mEvent);
  if (!text) return null;

  const handleCopy = () => {
    copyToClipboard(text);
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

type MessageSelectTextItemProps = {
  room: Room;
  mEvent: MatrixEvent;
  onClose?: () => void;
};
// Touch only: the bubble has `user-select: none` so long-press reliably opens
// the menu rather than starting a native selection. This opens the body text in
// a selectable box (TextViewer) for snippet copying, hosted by
// MessageViewerRenderer outside the menu — same pattern as the reactions viewer.
export function MessageSelectTextItem({ room, mEvent, onClose }: MessageSelectTextItemProps) {
  const setViewer = useSetAtom(messageViewerAtom);
  const text = getMessageTextForCopy(room, mEvent);
  if (!text) return null;

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Text} />}
      radii="300"
      onClick={() => {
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

type MessageDownloadImageItemProps = {
  mEvent: MatrixEvent;
  onClose?: () => void;
};
export function MessageDownloadImageItem({ mEvent, onClose }: MessageDownloadImageItemProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const startDownload = useMediaDownload();
  const imageAttachment = getMessageImageAttachment(mEvent);

  if (!imageAttachment) return null;

  const handleDownload = () => {
    onClose?.();
    const mediaUrl = mxcUrlToHttp(mx, imageAttachment.url, useAuthentication);
    if (!mediaUrl) return;
    startDownload({
      src: mediaUrl,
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
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const mx = useMatrixClient();
  const pinnedEvents = useRoomPinnedEvents(room);
  const isPinned = pinnedEvents.includes(mEvent.getId() ?? '');

  const handlePin = () => {
    const eventId = mEvent.getId();
    const pinContent: RoomPinnedEventsEventContent = {
      pinned: Array.from(pinnedEvents).filter((id) => id !== eventId),
    };
    if (!isPinned && eventId) {
      pinContent.pinned.push(eventId);
    }
    mx.sendStateEvent(room.roomId, StateEvent.RoomPinnedEvents as any, pinContent);
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Pin} />}
      radii="300"
      onClick={handlePin}
      {...props}
      ref={ref}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        {isPinned ? 'Unpin Message' : 'Pin Message'}
      </Text>
    </MenuItem>
  );
});

export const MessageDeleteItem = as<
  'button',
  {
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const setViewer = useSetAtom(messageViewerAtom);

  // See MessageReadReceiptItem: close the menu, then open the confirmation after
  // the menu's history.back() popstate settles, so the drawer replaces the menu
  // instead of opening behind it (mobile) / stacking under it.
  return (
    <Button
      variant="Critical"
      fill="None"
      size="300"
      after={<Icon size="100" src={Icons.Delete} />}
      radii="300"
      onClick={() => {
        onClose?.();
        setTimeout(() => {
          setViewer({ kind: 'delete', room, mEvent });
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
});

export const MessageReportItem = as<
  'button',
  {
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const mx = useMatrixClient();
  const [open, setOpen] = useState(false);

  const [reportState, reportMessage] = useAsyncCallback(
    useCallback(
      (eventId: string, score: number, reason: string) =>
        mx.reportEvent(room.roomId, eventId, score, reason),
      [mx, room]
    )
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const eventId = mEvent.getId();
    if (
      !eventId ||
      reportState.status === AsyncStatus.Loading ||
      reportState.status === AsyncStatus.Success
    )
      return;
    const target = evt.target as HTMLFormElement | undefined;
    const reasonInput = target?.reasonInput as HTMLInputElement | undefined;
    const reason = reasonInput && reasonInput.value.trim();
    if (reasonInput) reasonInput.value = '';
    reportMessage(eventId, reason ? -100 : -50, reason || 'No reason provided');
  };

  const handleClose = () => {
    setOpen(false);
    onClose?.();
  };
  useModalHistoryClose('message-report', handleClose, open);

  return (
    <>
      <Overlay open={open} backdrop={<OverlayBackdrop />}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: handleClose,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
            }}
          >
            <Dialog variant="Surface">
              <Header
                style={{
                  padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
                  borderBottomWidth: config.borderWidth.B300,
                }}
                variant="Surface"
                size="500"
              >
                <Box grow="Yes">
                  <Text size="H4">Report Message</Text>
                </Box>
                <IconButton size="300" onClick={handleClose} radii="300">
                  <Icon src={Icons.Cross} />
                </IconButton>
              </Header>
              <Box
                as="form"
                onSubmit={handleSubmit}
                style={{ padding: config.space.S400 }}
                direction="Column"
                gap="400"
              >
                <Text priority="400">
                  Report this message to server, which may then notify the appropriate people to
                  take action.
                </Text>
                <Box direction="Column" gap="100">
                  <Text size="L400">Reason</Text>
                  <Input name="reasonInput" variant="Background" required />
                  {reportState.status === AsyncStatus.Error && (
                    <Text style={{ color: color.Critical.Main }} size="T300">
                      Failed to report message! Please try again.
                    </Text>
                  )}
                  {reportState.status === AsyncStatus.Success && (
                    <Text style={{ color: color.Success.Main }} size="T300">
                      Message has been reported to server.
                    </Text>
                  )}
                </Box>
                <Button
                  type="submit"
                  variant="Critical"
                  before={
                    reportState.status === AsyncStatus.Loading ? (
                      <Spinner fill="Solid" variant="Critical" size="200" />
                    ) : undefined
                  }
                  aria-disabled={
                    reportState.status === AsyncStatus.Loading ||
                    reportState.status === AsyncStatus.Success
                  }
                >
                  <Text size="B400">
                    {reportState.status === AsyncStatus.Loading ? 'Reporting...' : 'Report'}
                  </Text>
                </Button>
              </Box>
            </Dialog>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
      <Button
        variant="Critical"
        fill="None"
        size="300"
        after={<Icon size="100" src={Icons.Warning} />}
        radii="300"
        onClick={() => setOpen(true)}
        aria-pressed={open}
        {...props}
        ref={ref}
      >
        <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
          Report
        </Text>
      </Button>
    </>
  );
});

/**
 * True while an event is a local echo — it has no server-assigned id yet, so
 * anything that addresses it by id (reactions, replies, pins, receipts, permalinks)
 * is meaningless until it lands.
 *
 * `SENT` is deliberately excluded: after the HTTP 200 the SDK swaps in the real
 * event id but keeps `status === SENT` until the remote echo arrives via /sync.
 * Treating that window as a local echo would hide every affordance for as long
 * as sync lags — permanently if it stalls. The `~` id check is what actually
 * covers the pre-`SENT` window, and only pending ids start with `~`.
 */
export const isLocalEchoEvent = (mEvent: MatrixEvent): boolean =>
  (mEvent.status != null && mEvent.status !== EventStatus.SENT) ||
  (mEvent.getId()?.startsWith('~') ?? false);

export const isFailedToSendEvent = (mEvent: MatrixEvent): boolean =>
  mEvent.status === EventStatus.NOT_SENT;

const resendEvent = (mx: MatrixClient, room: Room, mEvent: MatrixEvent) => {
  try {
    // `resendEvent` throws synchronously when the status transition is invalid
    // (a double press makes it SENDING -> SENDING), before any promise exists.
    // Fire-and-forget otherwise: on repeat failure the SDK re-marks the echo
    // NOT_SENT and this row comes back, which is the whole failure UI.
    mx.resendEvent(mEvent, room).catch((error) => {
      console.error('[Message] Failed to resend event:', error);
    });
  } catch (error) {
    console.error('[Message] Failed to resend event:', error);
  }
};

const discardEvent = (mx: MatrixClient, mEvent: MatrixEvent) => {
  try {
    // Throws when the status moved under us (already sent, already cancelled).
    mx.cancelPendingEvent(mEvent);
  } catch (error) {
    console.error('[Message] Failed to discard pending event:', error);
  }
};

type MessageFailedToSendProps = {
  room: Room;
  mEvent: MatrixEvent;
};
function MessageFailedToSend({ room, mEvent }: MessageFailedToSendProps) {
  const mx = useMatrixClient();

  return (
    <Box className={css.MessageFailedToSend} alignItems="Center" gap="200">
      <Box alignItems="Center" gap="100" shrink="No">
        <Icon size="50" src={Icons.Warning} />
        <Text as="span" size="T200">
          Failed to send
        </Text>
      </Box>
      <Box className={css.MessageFailedToSendActions} alignItems="Center" gap="400" shrink="No">
        <button
          className={css.MessageFailedToSendAction}
          type="button"
          onClick={() => resendEvent(mx, room, mEvent)}
        >
          <Text as="span" size="T200">
            Retry
          </Text>
        </button>
        <button
          className={css.MessageFailedToSendAction}
          type="button"
          onClick={() => discardEvent(mx, mEvent)}
        >
          <Text as="span" size="T200">
            Delete
          </Text>
        </button>
      </Box>
    </Box>
  );
}

export const MessageResendItem = as<
  'button',
  {
    room: Room;
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ room, mEvent, onClose, ...props }, ref) => {
  const mx = useMatrixClient();

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Send} />}
      radii="300"
      onClick={() => {
        onClose?.();
        resendEvent(mx, room, mEvent);
      }}
      {...props}
      ref={ref}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Resend
      </Text>
    </MenuItem>
  );
});

export const MessageDiscardItem = as<
  'button',
  {
    mEvent: MatrixEvent;
    onClose?: () => void;
  }
>(({ mEvent, onClose, ...props }, ref) => {
  const mx = useMatrixClient();

  return (
    <Button
      variant="Critical"
      fill="None"
      size="300"
      after={<Icon size="100" src={Icons.Delete} />}
      radii="300"
      onClick={() => {
        // Discard synchronously right after closing the menu. The sibling
        // destructive items defer because they *open* something that must land
        // after the menu's history.back() popstate; this one opens nothing, and
        // deferring would leave the inline Retry live for another 100ms (tapping
        // it in that window makes the queued discard a silent no-op). The abrupt
        // unmount is safe — useModalHistoryClose's cleanup releases the token.
        onClose?.();
        discardEvent(mx, mEvent);
      }}
      {...props}
      ref={ref}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Delete
      </Text>
    </Button>
  );
});

export type MessageProps = {
  room: Room;
  thread?: Thread | null;
  mEvent: MatrixEvent;
  collapse: boolean;
  highlight: boolean;
  edit?: boolean;
  canDelete?: boolean;
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  imagePackRooms?: Room[];
  relations?: Relations;
  messageLayout: MessageLayout;
  messageSpacing: MessageSpacing;
  onUserClick: MouseEventHandler<HTMLButtonElement>;
  onUsernameClick: MouseEventHandler<HTMLButtonElement>;
  onReplyClick: (
    ev: Parameters<MouseEventHandler<HTMLButtonElement>>[0],
    startThread?: boolean
  ) => void;
  onEditId?: (eventId?: string) => void;
  canToggleHiddenContent?: boolean;
  hiddenContentVisible?: boolean;
  onToggleHiddenContent?: (eventId: string) => void;
  onReactionToggle: (targetEventId: string, key: string, shortcode?: string) => void;
  reply?: ReactNode;
  reactions?: ReactNode;
  threadSummary?: ReactNode;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  memberPowerTag?: MemberPowerTag;
  accessibleTagColors?: Map<string, string>;
  legacyUsernameColor?: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};
export const Message = as<'div', MessageProps>(
  (
    {
      className,
      room,
      thread,
      mEvent,
      collapse,
      highlight,
      edit,
      canDelete,
      canSendReaction,
      canPinEvent,
      imagePackRooms,
      relations,
      messageLayout,
      messageSpacing,
      onUserClick,
      onUsernameClick,
      onReplyClick,
      onReactionToggle,
      onEditId,
      canToggleHiddenContent,
      hiddenContentVisible,
      onToggleHiddenContent,
      reply,
      reactions,
      threadSummary,
      hideReadReceipts,
      showDeveloperTools,
      memberPowerTag,
      accessibleTagColors,
      legacyUsernameColor,
      hour24Clock,
      dateFormatString,
      children,
      ...props
    },
    ref
  ) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
    const recentEmojis = useRecentEmoji(mx, 3);
    const [roundAvatars] = useSetting(settingsAtom, 'roundAvatars');
    const avatarRadii = roundAvatars ? 'Pill' : '400';
    const senderId = mEvent.getSender() ?? '';

    // A local echo has no server id yet, so every id-addressed affordance
    // (reaction, reply, thread, pin, permalink, receipt, redaction, edit) is a
    // no-op or an outright error on it — hide them all until the event lands.
    const localEcho = isLocalEchoEvent(mEvent);
    const failedToSend = isFailedToSendEvent(mEvent);
    const echoCanSendReaction = canSendReaction && !localEcho;

    // On mobile, inline-on-timeline editing is cramped, fights the soft keyboard
    // and (because portal events bubble through this subtree) is swallowed by
    // the message's own touch handlers. Mobile instead edits in the main
    // composer (RoomInput), Discord-style. Desktop keeps the classic inline
    // editor in place of the body.
    const screenSize = useScreenSizeContext();
    const editInline =
      !!edit && !!onEditId && !(screenSize === ScreenSize.Mobile || mobileOrTablet());
    const myUserId = mx.getUserId();
    const isMentioned = (() => {
      if (!myUserId || senderId === myUserId) return false;
      const content = mEvent.getContent();
      if (content['m.mentions']?.user_ids?.includes(myUserId)) return true;
      const body = content.formatted_body || content.body || '';
      return body.includes(myUserId);
    })();

    const autoRevealToolbar = useMediaQuery(css.MESSAGE_TOOLBAR_AUTO_REVEAL_QUERY);
    // One-way latch: has the hover toolbar ever been revealed for this row?
    // Once true, MessageOptionsBase (below) stays mounted for the rest of
    // the row's lifetime and CSS alone (`:hover`/`:focus-within` in
    // styles.css.ts, gated by the same media query as `autoRevealToolbar`)
    // drives showing/hiding it. That keeps the common pointerenter/leave
    // case from re-rendering this component or re-mounting the reaction
    // bar's custom-emoji <img>s on every hover.
    const [everInteracted, setEverInteracted] = useState(false);
    const touchAutoRevealBlockRef = useRef(false);
    const touchAutoRevealTimeoutRef = useRef<number>();
    const handleAutoRevealChange = useCallback(
      (nextHover: boolean) => {
        if (touchAutoRevealBlockRef.current) return;
        if (nextHover && autoRevealToolbar) setEverInteracted(true);
      },
      [autoRevealToolbar]
    );
    const { hoverProps } = useHover({ onHoverChange: handleAutoRevealChange });
    const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: handleAutoRevealChange });
    const [menuAnchor, setMenuAnchor] = useState<RectCords>();
    const [emojiBoardAnchor, setEmojiBoardAnchor] = useState<RectCords>();

    useEffect(
      () => () => {
        if (touchAutoRevealTimeoutRef.current) {
          window.clearTimeout(touchAutoRevealTimeoutRef.current);
        }
      },
      []
    );

    const handleTouchStart = useCallback(() => {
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
        // Don't trigger reply when double-clicking buttons, links, or interactive elements
        const target = evt.target as HTMLElement;
        if (target.closest('button, a, [role="button"]')) return;
        const eventId = mEvent.getId();
        if (!eventId || edit || isLocalEchoEvent(mEvent)) return;
        // Clear text selection caused by double-click
        window.getSelection()?.removeAllRanges();
        // Trigger reply by setting data-event-id on currentTarget temporarily
        const el = evt.currentTarget as HTMLElement;
        el.setAttribute('data-event-id', eventId);
        onReplyClick(evt as any);
        el.removeAttribute('data-event-id');
      },
      [mEvent, onReplyClick, edit]
    );

    const senderDisplayName =
      getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
    const senderAvatarMxc = getMemberAvatarMxc(room, senderId);

    const tagColor = memberPowerTag?.color
      ? accessibleTagColors?.get(memberPowerTag.color)
      : undefined;
    const tagIconSrc = memberPowerTag?.icon
      ? getPowerTagIconSrc(mx, useAuthentication, memberPowerTag.icon)
      : undefined;

    const usernameColor = legacyUsernameColor ? colorMXID(senderId) : tagColor;

    const headerJSX = !collapse && (
      <Box
        gap="300"
        direction={messageLayout === MessageLayout.Compact ? 'RowReverse' : 'Row'}
        justifyContent="SpaceBetween"
        alignItems="Baseline"
        grow="Yes"
      >
        <Box alignItems="Center" gap="200">
          <Username
            as="button"
            style={{ color: usernameColor }}
            data-user-id={senderId}
            onContextMenu={onUserClick}
            onClick={onUsernameClick}
          >
            <Text
              as="span"
              size={messageLayout === MessageLayout.Bubble ? 'T300' : 'T400'}
              truncate
            >
              <UsernameBold>{senderDisplayName}</UsernameBold>
            </Text>
          </Username>
          {tagIconSrc && <PowerIcon size="100" iconSrc={tagIconSrc} />}
        </Box>
        <Box shrink="No" gap="100">
          {messageLayout === MessageLayout.Modern && (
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
            ts={mEvent.getTs()}
            compact={messageLayout === MessageLayout.Compact}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </Box>
      </Box>
    );

    const avatarJSX = !collapse && messageLayout !== MessageLayout.Compact && (
      <AvatarBase
        className={messageLayout === MessageLayout.Bubble ? css.BubbleAvatarBase : undefined}
      >
        <Avatar
          className={css.MessageAvatar}
          as="button"
          size="300"
          radii={avatarRadii}
          data-user-id={senderId}
          onClick={onUserClick}
        >
          <UserAvatar
            userId={senderId}
            src={
              senderAvatarMxc
                ? mxcUrlToHttp(mx, senderAvatarMxc, useAuthentication, 48, 48, 'crop') ?? undefined
                : undefined
            }
            alt={senderDisplayName}
            renderFallback={() => <Icon size="200" src={Icons.User} filled />}
          />
        </Avatar>
      </AvatarBase>
    );

    const msgContentJSX = (
      <Box direction="Column" alignSelf="Start" style={{ maxWidth: '100%' }}>
        {reply}
        {/*
          Color only, and scoped to the body: folds `Text` inherits its color (its
          `priority` is opacity), so tinting here recolors the message content with
          no layout shift. `display: contents` keeps this wrapper out of the box
          tree entirely — the body stays a direct flex child of the column, exactly
          as when nothing failed — while colour still inherits through it. The
          quoted reply, reactions and thread summary sit outside it so a failed
          reply never paints the original message in the error tone.
        */}
        <div style={{ display: 'contents', color: failedToSend ? color.Critical.Main : undefined }}>
          {editInline ? (
            <MessageEditor
              style={{
                maxWidth: '100%',
                width: '100vw',
              }}
              roomId={room.roomId}
              room={room}
              mEvent={mEvent}
              imagePackRooms={imagePackRooms}
              onCancel={() => onEditId?.()}
            />
          ) : (
            children
          )}
        </div>
        {failedToSend && <MessageFailedToSend room={room} mEvent={mEvent} />}
        {reactions}
        {threadSummary}
      </Box>
    );

    const handleContextMenu: MouseEventHandler<HTMLDivElement> = (evt) => {
      if (evt.altKey || !window.getSelection()?.isCollapsed || edit) return;
      const tag = (evt.target as any).tagName;
      if (typeof tag === 'string' && tag.toLowerCase() === 'a') return;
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
      )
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

    const isThreadedMessage = mEvent.threadRootId !== undefined;

    return (
      <MessageBase
        className={classNames(css.MessageBase, className, {
          [css.MessageBaseBubbleCollapsed]: messageLayout === MessageLayout.Bubble && collapse,
        })}
        tabIndex={0}
        space={messageSpacing}
        collapse={collapse}
        highlight={highlight}
        mention={isMentioned}
        selected={!!menuAnchor || !!emojiBoardAnchor}
        {...props}
        {...hoverProps}
        {...focusWithinProps}
        onTouchStart={handleTouchStart}
        onDoubleClick={handleDoubleClick}
        ref={ref}
      >
        {!edit && (everInteracted || !!menuAnchor || !!emojiBoardAnchor) && (
          <div
            className={classNames(css.MessageOptionsBase, {
              [css.MessageOptionsBaseActive]: !!menuAnchor || !!emojiBoardAnchor,
            })}
            hidden={menuOpenedByTouchRef.current}
          >
            <Menu className={css.MessageOptionsBar} variant="SurfaceVariant">
              <Box gap="100">
                {echoCanSendReaction &&
                  recentEmojis.map((emoji) => {
                    const isCustom = 'url' in emoji;
                    const key = isCustom ? emoji.url : emoji.unicode;
                    const customUrl = isCustom
                      ? mxcUrlToHttp(mx, emoji.url, useAuthentication)
                      : undefined;
                    return (
                      <IconButton
                        key={key}
                        className={css.MessageInlineReaction}
                        variant="SurfaceVariant"
                        size="300"
                        radii="300"
                        title={emoji.shortcode}
                        aria-label={`React with ${emoji.shortcode}`}
                        onClick={() => onReactionToggle(mEvent.getId()!, key, emoji.shortcode)}
                      >
                        {isCustom && customUrl ? (
                          <PackMedia
                            interactive={false}
                            roomId={room.roomId}
                            mxc={key}
                            size={32}
                            alt={emoji.shortcode}
                            loading="lazy"
                            style={{ width: '1em', height: '1em', objectFit: 'contain' }}
                          />
                        ) : (
                          <Text size="T300">{!isCustom ? emoji.unicode : emoji.shortcode}</Text>
                        )}
                      </IconButton>
                    );
                  })}
                {echoCanSendReaction && (
                  <PopOut
                    position="Bottom"
                    align={emojiBoardAnchor?.width === 0 ? 'Start' : 'End'}
                    offset={emojiBoardAnchor?.width === 0 ? 0 : undefined}
                    anchor={emojiBoardAnchor}
                    content={
                      <EmojiBoard
                        imagePackRooms={imagePackRooms ?? []}
                        returnFocusOnDeactivate={false}
                        allowTextCustomEmoji
                        onEmojiSelect={(key) => {
                          onReactionToggle(mEvent.getId()!, key);
                          setEmojiBoardAnchor(undefined);
                        }}
                        onCustomEmojiSelect={(mxc, shortcode) => {
                          onReactionToggle(mEvent.getId()!, mxc, shortcode);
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
                      aria-pressed={!!emojiBoardAnchor}
                    >
                      <Icon src={Icons.SmilePlus} size="100" />
                    </IconButton>
                  </PopOut>
                )}
                {!localEcho && (
                  <IconButton
                    onClick={onReplyClick}
                    data-event-id={mEvent.getId()}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                  >
                    <Icon src={Icons.ReplyArrow} size="100" />
                  </IconButton>
                )}
                {!localEcho && !isThreadedMessage && (
                  <IconButton
                    onClick={(ev) => onReplyClick(ev, true)}
                    data-event-id={mEvent.getId()}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
                  >
                    <Icon src={Icons.ThreadPlus} size="100" />
                  </IconButton>
                )}
                {!localEcho && canEditEvent(mx, mEvent) && onEditId && (
                  <IconButton
                    onClick={() => onEditId(mEvent.getId())}
                    variant="SurfaceVariant"
                    size="300"
                    radii="300"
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
                        onDeactivate: () => setMenuAnchor(undefined),
                        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                        allowOutsideClick: drawerAwareAllowOutsideClick,
                        isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                        isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <Menu>
                        {failedToSend && (
                          <>
                            <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                              <MessageResendItem room={room} mEvent={mEvent} onClose={closeMenu} />
                              <MessageDiscardItem mEvent={mEvent} onClose={closeMenu} />
                            </Box>
                            <Line size="300" />
                          </>
                        )}
                        {echoCanSendReaction && (
                          <MessageQuickReactions
                            roomId={room.roomId}
                            onReaction={(key, shortcode) => {
                              onReactionToggle(mEvent.getId()!, key, shortcode);
                              closeMenu();
                            }}
                          />
                        )}
                        <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                          {echoCanSendReaction && (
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
                          {relations && (
                            <MessageAllReactionItem
                              room={room}
                              relations={relations}
                              onClose={closeMenu}
                            />
                          )}
                          {!localEcho && (
                            <MenuItem
                              size="300"
                              after={<Icon size="100" src={Icons.ReplyArrow} />}
                              radii="300"
                              data-event-id={mEvent.getId()}
                              onClick={(evt: any) => {
                                onReplyClick(evt);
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
                          {!localEcho && !isThreadedMessage && (
                            <MenuItem
                              size="300"
                              after={<Icon src={Icons.ThreadPlus} size="100" />}
                              radii="300"
                              data-event-id={mEvent.getId()}
                              onClick={(evt: any) => {
                                onReplyClick(evt, true);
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
                          {!localEcho && canEditEvent(mx, mEvent) && onEditId && (
                            <MenuItem
                              size="300"
                              after={<Icon size="100" src={Icons.Pencil} />}
                              radii="300"
                              data-event-id={mEvent.getId()}
                              onClick={() => {
                                // Close the menu first, then enter edit mode once
                                // its history.back() popstate has settled, so the
                                // menu's back-nav can't immediately cancel the
                                // edit. Mirrors the reactions / read-receipts items.
                                const editId = mEvent.getId();
                                closeMenu();
                                setTimeout(() => onEditId(editId), 100);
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
                          {canToggleHiddenContent && onToggleHiddenContent && (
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
                                const eventId = mEvent.getId();
                                if (!eventId) return;
                                onToggleHiddenContent(eventId);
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
                                  ? 'Hide Hidden Content'
                                  : 'Show Hidden Content'}
                              </Text>
                            </MenuItem>
                          )}
                          {!localEcho && !hideReadReceipts && (
                            <MessageReadReceiptItem
                              room={room}
                              thread={thread}
                              eventId={mEvent.getId() ?? ''}
                              onClose={closeMenu}
                            />
                          )}
                          {showDeveloperTools && (
                            <MessageSourceCodeItem
                              room={room}
                              mEvent={mEvent}
                              onClose={closeMenu}
                            />
                          )}
                          <MessageCopyTextItem room={room} mEvent={mEvent} onClose={closeMenu} />
                          {(screenSize === ScreenSize.Mobile || mobileOrTablet()) && (
                            <MessageSelectTextItem
                              room={room}
                              mEvent={mEvent}
                              onClose={closeMenu}
                            />
                          )}
                          <MessageDownloadImageItem mEvent={mEvent} onClose={closeMenu} />
                          <MessageHideMediaItem mEvent={mEvent} onClose={closeMenu} />
                          <MessageHideUserMediaItem mEvent={mEvent} onClose={closeMenu} />
                          {!localEcho && (
                            <MessageCopyLinkItem room={room} mEvent={mEvent} onClose={closeMenu} />
                          )}
                          {!localEcho && canPinEvent && (
                            <MessagePinItem room={room} mEvent={mEvent} onClose={closeMenu} />
                          )}
                        </Box>
                        {!localEcho &&
                          ((!mEvent.isRedacted() && canDelete) ||
                            mEvent.getSender() !== mx.getUserId()) && (
                            <>
                              <Line size="300" />
                              <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                                {!mEvent.isRedacted() && canDelete && (
                                  <MessageDeleteItem
                                    room={room}
                                    mEvent={mEvent}
                                    onClose={closeMenu}
                                  />
                                )}
                                {mEvent.getSender() !== mx.getUserId() && (
                                  <MessageReportItem
                                    room={room}
                                    mEvent={mEvent}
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
                    aria-pressed={!!menuAnchor}
                  >
                    <Icon src={Icons.VerticalDots} size="100" />
                  </IconButton>
                </PopOut>
              </Box>
            </Menu>
          </div>
        )}
        {messageLayout === MessageLayout.Compact && (
          <CompactLayout
            before={headerJSX}
            onContextMenu={handleContextMenu}
            {...longPressHandlers}
          >
            {msgContentJSX}
          </CompactLayout>
        )}
        {messageLayout === MessageLayout.Bubble && (
          <BubbleLayout
            before={avatarJSX}
            header={headerJSX}
            onContextMenu={handleContextMenu}
            {...longPressHandlers}
          >
            {msgContentJSX}
          </BubbleLayout>
        )}
        {messageLayout !== MessageLayout.Compact && messageLayout !== MessageLayout.Bubble && (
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
  room: Room;
  thread?: Thread | null;
  mEvent: MatrixEvent;
  highlight: boolean;
  canDelete?: boolean;
  messageSpacing: MessageSpacing;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
};
export const Event = as<'div', EventProps>(
  (
    {
      className,
      room,
      thread,
      mEvent,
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
    const mx = useMatrixClient();
    const [hover, setHover] = useState(false);
    const { hoverProps } = useHover({ onHoverChange: setHover });
    const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setHover });
    const [menuAnchor, setMenuAnchor] = useState<RectCords>();
    const stateEvent = typeof mEvent.getStateKey() === 'string';

    const handleContextMenu: MouseEventHandler<HTMLDivElement> = (evt) => {
      if (evt.altKey || !window.getSelection()?.isCollapsed) return;
      const tag = (evt.target as any).tagName;
      if (typeof tag === 'string' && tag.toLowerCase() === 'a') return;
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
      }, [])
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
        ref={ref}
      >
        {(hover || !!menuAnchor) && (
          <div className={css.MessageOptionsBase} hidden={menuOpenedByTouchRef.current}>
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
                        onDeactivate: () => setMenuAnchor(undefined),
                        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                        allowOutsideClick: drawerAwareAllowOutsideClick,
                        isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                        isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <Menu {...props} ref={ref}>
                        <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                          {!hideReadReceipts && (
                            <MessageReadReceiptItem
                              room={room}
                              thread={thread}
                              eventId={mEvent.getId() ?? ''}
                              onClose={closeMenu}
                            />
                          )}
                          {showDeveloperTools && (
                            <MessageSourceCodeItem
                              room={room}
                              mEvent={mEvent}
                              onClose={closeMenu}
                            />
                          )}
                          <MessageCopyTextItem room={room} mEvent={mEvent} onClose={closeMenu} />
                          <MessageCopyLinkItem room={room} mEvent={mEvent} onClose={closeMenu} />
                        </Box>
                        {((!mEvent.isRedacted() && canDelete && !stateEvent) ||
                          (mEvent.getSender() !== mx.getUserId() && !stateEvent)) && (
                          <>
                            <Line size="300" />
                            <Box direction="Column" gap="100" className={css.MessageMenuGroup}>
                              {!mEvent.isRedacted() && canDelete && (
                                <MessageDeleteItem
                                  room={room}
                                  mEvent={mEvent}
                                  onClose={closeMenu}
                                />
                              )}
                              {mEvent.getSender() !== mx.getUserId() && (
                                <MessageReportItem
                                  room={room}
                                  mEvent={mEvent}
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
