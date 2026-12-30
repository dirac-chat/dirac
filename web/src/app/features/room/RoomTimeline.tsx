import React, {
  MouseEventHandler,
  ReactNode,
  Ref,
  RefObject,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import classNames from 'classnames';
import { ReactEditor } from 'slate-react';
import { Editor } from 'slate';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  Badge,
  Box,
  Chip,
  ContainerColor,
  Icon,
  Icons,
  Line,
  Scroll,
  Text,
  as,
  color,
  config,
  toRem,
} from 'folds';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { onPageCover } from '../../utils/pageCover';
import {
  DefaultPlaceholder,
  CompactPlaceholder,
  EmbeddedReply,
  MessageBase,
  MessageUnsupportedContent,
  Time,
  RedactedContent,
  MSticker,
  ImageContent,
  EventContent,
  EventDeveloperInfo,
  EventPreviewList,
  ShownEventsContext,
  UtdContent,
  ImageThumbnailPreference,
} from '../../components/message';
import { getEventDisplayBody, plainBodyOf } from '../../utils/room';
import { useSetting, useTimeZone, type SettingValue } from '../../state/preferences';
import { useConnectionState } from '../../state/hooks/connectionState';
import { isConnected } from '../../state/connectionState';
import { onceStaying } from '../../state/leftRoom';
import { onUpdateReload, takeCarriedPosition } from '../../state/updateCarry';
import { Reactions, Message, Event } from './message';
import { MessageViewerRenderer } from './message/MessageViewerRenderer';
import { isMacWebKit, mobileOrTablet, onTouchWebKit } from '../../utils/user-agent';
import { overlayOpen, takesRelativeMoves } from '../../utils/dom';
import { replyDraftOf } from './message/replyDraft';
import { useEditNewestOnUp } from './editNewestOnUp';
import { makeStateEventParser, humanizeEventType, StateEventLike } from './stateEventParser';
import { indefiniteArticle } from '../../utils/article';
import { parseMembership, parseProfileChange } from './memberEventParser';
import * as css from './RoomTimeline.css';
import { markAsReadFailure, roomSetKey } from '../../utils/markRoomsRead';
import { ReadFailuresContext } from './NoticeToasts';
import { timeDayMonYear, today, yesterday } from '../../utils/time';
import { diagnostics } from '../../utils/diagnostics';
import { onUserReturn, userAtWindow } from '../../utils/userAtWindow';
import { createMentionElement, moveCursor } from '../../components/editor';
import { isEditorLocked } from '../../components/editor/lock';
import {
  draftKey,
  type IEditDraft,
  roomIdToEditDraftsAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from '../../state/room/roomInputDrafts';
import {
  CHANGED_MEANWHILE,
  changesMessage,
  focusOpenEdit,
  messageBoxOpened,
  forgetEdit,
  messageOfEdit,
  renameEdit,
  wordsToMessageBox,
  writtenSinceOpened,
} from './message/keptEdit';
import { canEditMessage, editedTextOf } from './message/messageEdit';
import { IImageContent } from '../../../types/matrix/common';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { useOpenPersonCard } from '../../state/personCard';
import { useDocumentFocusChange } from '../../hooks/useDocumentFocusChange';
import { RenderMessageContent } from '../../components/RenderMessageContent';
import { Image } from '../../components/media';
import { ImageViewer } from '../../components/image-viewer';
import { TimelineEventErrorBoundary } from '../../components/error-boundary';
import { ItemRange, useVirtualPaginator } from '../../hooks/useVirtualPaginator';
import { markScrolling } from './markScrolling';
import { timelineJump, watchTimelineScrollInput } from './timelineJump';
import { RowPlace, TimelinePlace } from './timelinePlace';
import {
  coverProbes,
  rowEndInView,
  SeenRead,
  SeenReads,
  TimedRead,
  withRead,
} from './timelineRead';
import { getPowerLevelTag } from '../../hooks/usePowerLevelTags';
import { SenderLook, usePowerTags, useSenderLook } from '../../hooks/usePowerTags';
import {
  EventItem,
  Focus,
  RoomDetails,
  RoomSummary,
  ThreadSummary,
  TimelineItem,
  UserRef,
} from '../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSignIn,
  useStreamError,
  useStreamList,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import { LoadFailure, loadFailure, loadWaiting, MOST_TIMER_MS } from './timelineLoadRetry';
import { OwnPermissions, levelsOf, mayDeleteOthers } from '../../hooks/useRoomDetails';
import { EncUrlPreviewPrompt } from './EncUrlPreviewPrompt';
import { useLinkPreviews } from '../../state/hooks/encUrlPreview';
import {
  nameWithId,
  senderNameOf,
  senderNameShared,
  useMemberLookup,
} from '../../hooks/useMembers';
import { useRooms } from '../../hooks/useRooms';
import { useEdgeReached } from './useEdgeReached';
import { usePageAwaited } from './pageAwaited';
import { useMessageParsing } from './useMessageParsing';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import {
  DividerBoundary,
  ImageRole,
  RoomVisit,
  TimelineRow,
  buildRows,
  dividerAfter,
  dividerAtMarker,
  dividerKey,
  openingDivider,
  owedDivider,
  isKeyOf,
  sameDivider,
  groupImages,
  isShown,
  reachedStart,
  readMarkerIndex,
  rowForEvent,
  sentContent,
} from './timelineRows';
import { OwnReads, onlyOwnSince } from './ownReads';
import { PollView } from './message/PollView';
import { RoomIntro } from '../../components/room-intro';
import { usePushNotice } from '../../hooks/useNotice';
import { NoticeStatus } from '../../state/notices';
import { failureText } from '../../utils/failureText';
import { wasCancelled } from '../../utils/quietRetry';
import { cacheMessage, getCachedMessage } from '../../plugins/message-cache';
import { useTimelineImageViewer } from './timelineImageViewer';
import { CompactedImageGroup } from './message/CompactedImageGroup';
import { MediaShownForProvider } from '../../hooks/useMediaShownFor';
import { nameInWords } from '../../utils/nameInWords';

const messageBoxHasFocus = (): boolean =>
  document.activeElement?.getAttribute('data-editable-name') === 'RoomInput';

/** Whether the error says that a message is not there, or not for the user. */
const isGone = (error: BackendError): boolean =>
  ['not_found', 'bad_request'].includes(error.code) ||
  ['M_NOT_FOUND', 'M_FORBIDDEN'].includes(error.errcode ?? '');
/** What the user reads when the message a link or a quote leads to cannot be shown. */
const unreachableText = (error: BackendError): string =>
  isGone(error)
    ? 'The message could not be found.'
    : failureText('The message could not be shown', error);

const TimelineFloat = as<'div', css.TimelineFloatVariants>(
  ({ position, className, ...props }, ref) => (
    <Box
      className={classNames(css.TimelineFloat({ position }), className)}
      justifyContent="Center"
      alignItems="Center"
      gap="200"
      {...props}
      ref={ref}
    />
  )
);

const TimelineDivider = as<'div', { variant?: ContainerColor | 'Inherit' }>(
  ({ variant, children, ...props }, ref) => (
    <Box gap="100" justifyContent="Center" alignItems="Center" {...props} ref={ref}>
      <Line style={{ flexGrow: 1 }} variant={variant} size="300" />
      {children}
      <Line style={{ flexGrow: 1 }} variant={variant} size="300" />
    </Box>
  )
);

/**
 * How many rows are mounted at the newest message, as when a room opens, and
 * after Jump to Latest: v1.9.3's window there.
 */
const LATEST_ROWS = 80;
/**
 * How many rows a room opening at its newest message mounts first. While
 * they do not fill the view, twice as many are mounted before it is drawn;
 * the rest of `LATEST_ROWS` join above them once the room has shown and the
 * page is idle. So a room with much history loaded (one opened again) shows
 * as soon as one with little.
 */
const OPENING_ROWS = 12;
/**
 * How many rows the window grows by at an edge as the view nears it, and how
 * many events a load asks for. Rows more than two screens past the other
 * edge leave the window (`useVirtualPaginator`), so that it stays near a
 * hundred rows at any depth, as in v1.9.3.
 */
const PAGE_ROWS = 80;
/** How many rows around a row the window is moved to, to show that row. */
const AROUND_ROWS = 40;
/**
 * How many rows a window the user moved may grow to by taking the rows that
 * arrive after its end, while that end is the newest loaded row; past that
 * its ends hold, and newer rows join only as the view nears them.
 */
const PAUSED_ROWS = LATEST_ROWS + PAGE_ROWS;
/** How close to the top, in pixels, loading older events starts. */
const LOAD_MORE_DISTANCE = 600;
// Let opening history settle before allowing the automatic read receipt.
const UNREAD_LOOK_DELAY = 800;
/**
 * How long a room that opens waits, at most, for a sync on its way to count
 * its unread messages, when the count it has is only provisional: opening a
 * room stays immediate. Past it the room shows, and its "New Messages" line
 * is added once counted, without moving what is on screen.
 */
const OPENING_COUNT_WAIT_MS = 300;
/** How long a room on screen waits for its count before it is read without. */
const COUNT_WAIT_MS = 3000;
/** How long messages after a linked one are waited for that the room is known to have. */
const NEWER_WAIT_MS = 10_000;
/** How long a room is on screen before it is read. */
const OPENING_READ_MS = 600;
const TIMELINE_CONTENT = '[data-item-id], [data-room-intro]';
/** How far down in its row what a message says begins; an event has no such place. */
const wordsIn = (row: Element) => {
  const said = row.querySelector('[data-message-body]')?.getBoundingClientRect().top;
  return said === undefined ? undefined : said - row.getBoundingClientRect().top;
};
/** How long a thread's seek, at the thread's start, waits for the thread's
 * root before it shows the event in the room anyway. */
const SEEK_SETTLE_MS = 3000;
/** How long the place of the newest message is good for the live timeline that takes over. */
const HANDED_PLACE_MS = 10_000;
/** How far from the bottom, in pixels, still counts as being at the bottom. */
const BOTTOM_SLACK = 48;
/** How soon a covered timeline is looked at again, at first and at most. */
const COVERED_LOOK_MS = 600;
const COVERED_LOOK_MAX_MS = 5000;
/** How long after the user's own scroll input a scroll counts as theirs. */
const SCROLL_INPUT_MS = 800;
/** How long after the rows got shorter Firefox can move the view by that again. */
const TAKEN_UP_MS = 200;
/**
 * How long the message a jump went to stays highlighted: one run of its
 * animation, as in v1.9.3.
 */
const JUMP_HIGHLIGHT_MS = 2000;

type ThreadSummaryChipProps = {
  eventId: string;
  summary: ThreadSummary;
  nameOf: (userId: string, profile?: UserRef) => string;
  onOpen: (eventId: string) => void;
};
/**
 * Names the gap row before an event, or the one after it. There is one of the
 * latter at most: below a thread's newest reply.
 */
const GAP_AFTER = 'after:';
const gapIdOf = (eventId: string, after: boolean): string =>
  after ? `${GAP_AFTER}${eventId}` : eventId;

type TimelineGapProps = {
  gapId: string;
  failed: boolean;
  loading: boolean;
  space: SettingValue<'messageSpacing'>;
  observer: React.RefObject<IntersectionObserver | undefined>;
  onLoad: (gapId: string) => void;
};
/**
 * Messages missing between two rows, or below a thread's last one: the room
 * was away for longer than a sync reaches while it was open, and kept the rows
 * it showed. The gap loads as it nears the view (`observer`); a load that
 * failed says so and waits for a click. It keeps one height in every state, so
 * that nothing around it moves.
 */
function TimelineGap({ gapId, failed, loading, space, observer, onLoad }: TimelineGapProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    const watcher = observer.current;
    if (!element || !watcher) return undefined;
    watcher.observe(element);
    return () => watcher.unobserve(element);
  }, [observer, gapId]);
  return (
    <div ref={ref} data-timeline-gap={gapId}>
      <MessageBase space={space}>
        <TimelineDivider variant="Surface">
          <Chip
            variant="SurfaceVariant"
            radii="Pill"
            outlined
            disabled={!failed || loading}
            onClick={() => onLoad(gapId)}
          >
            <Text size="L400">
              {failed && !loading
                ? 'Could not load the missing messages. Try again'
                : 'Loading missing messages…'}
            </Text>
          </Chip>
        </TimelineDivider>
      </MessageBase>
    </div>
  );
}

/** Below a message that started a thread: how much was said, and the latest. */
function ThreadSummaryChip({ eventId, summary, nameOf, onOpen }: ThreadSummaryChipProps) {
  const latest = summary.latest.t === 'ready' ? summary.latest.event : undefined;
  const content =
    latest && 'content' in latest.body
      ? (latest.body.content as Record<string, unknown> | null)
      : undefined;
  const preview =
    latest && content && 'eventType' in latest.body
      ? getEventDisplayBody(latest.body.eventType, content)
      : undefined;
  return (
    <Chip
      style={{ marginTop: config.space.S200, maxWidth: '100%' }}
      variant="SurfaceVariant"
      radii="300"
      before={<Icon size="50" src={Icons.Thread} />}
      onClick={() => onOpen(eventId)}
      data-thread-root={eventId}
    >
      <Text size="B300" style={{ flexShrink: 0 }}>
        {summary.count === 1 ? '1 reply' : `${summary.count} replies`}
      </Text>
      {latest && preview && (
        <Text size="T200" priority="300" truncate>
          {`${nameInWords(nameOf(latest.sender, latest.senderProfile))}: ${preview}`}
        </Text>
      )}
    </Chip>
  );
}

/** How close to the bottom, in pixels, loading newer events starts. */
const LOAD_NEWER_DISTANCE = 600;

type TimelineRowContext = {
  /** The account the timeline is shown to: the texts it kept are its own. */
  account: string;
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  messageSpacing: SettingValue<'messageSpacing'>;
  messageLayout: SettingValue<'messageLayout'>;
  canRedact: boolean;
  canDeleteOwn: boolean;
  canSendReaction: boolean;
  canPinEvent: boolean;
  pinned: ReadonlySet<string>;
  hideActivity: boolean;
  showDeveloperTools: boolean;
  mediaAutoLoad: boolean;
  showUrlPreview: boolean;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  /** The color of a sender's name and the icon of their power tag. */
  senderLook: (userId: string) => SenderLook;
  hour24Clock: boolean;
  dateFormatString: string;
  nameOf: (userId: string, profile?: UserRef) => string;
  /** Whether the ID belongs beside the name (`senderNameShared`). */
  nameShared: (userId: string, profile: boolean) => boolean;
  /** A name where nothing can stand beside it (`nameWithId`). */
  sayName: (userId: string, profile?: UserRef) => string;
  parseState: (event: StateEventLike) => ReturnType<ReturnType<typeof makeStateEventParser>>;
  onUserClick: MouseEventHandler<HTMLButtonElement>;
  onUsernameClick: MouseEventHandler<HTMLButtonElement>;
  onReply: (item: EventItem, startThread?: boolean) => void;
  /** Answering has somewhere to go: the composer is there, and not busy with an edit. */
  offersReply: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
  onEdit: (item?: EventItem) => void;
  /** Whether an edit that opens with kept words may take the focus. */
  mayEditTakeFocus: () => boolean;
  onPinToggle: (eventId: string) => void;
  onOpenThread?: (eventId: string) => void;
  onOpenReply: MouseEventHandler;
  /** Shows or hides what a message no longer says: the text it had before it was deleted. */
  onToggleHiddenContent: (eventId: string) => void;
  /** Opens the timeline's image viewer on a picture. */
  onImageViewerRequest: (eventId: string, alt: string) => void;
  /** The size of pictures in the timeline, when they show as thumbnails. */
  thumbnailPreference?: ImageThumbnailPreference;
  /** Groups of pictures lay out in rows instead of one strip. */
  wrapImageGroups: boolean;
};

type TimelineRowProps = {
  item: EventItem;
  /** For the end of a poll: the poll it ended. */
  poll?: EventItem;
  /** For a group of pictures: its pictures, this one first. */
  images?: EventItem[];
  /** For a group of pictures: the one to mark. */
  highlightId?: string;
  collapse: boolean;
  highlight: boolean;
  edit: boolean;
  /** What the message no longer says is shown. */
  hiddenContentVisible: boolean;
  ctx: TimelineRowContext;
};

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The text this device kept for the account of a deleted message, by its event. */
const keptOf = (account: string, item: EventItem) =>
  item.body.t === 'redacted' && item.eventId ? getCachedMessage(account, item.eventId) : undefined;

/**
 * What an edited message said before, oldest first: the texts that differ
 * from what it says now, each once.
 */
const previousBodies = (item: EventItem): string[] => {
  if (item.body.t !== 'message' || item.body.eventType !== 'm.room.message') return [];
  const current = asObject(item.body.content).body;
  if (typeof current !== 'string') return [];
  const bodies: string[] = [];
  item.previousContents.forEach((content) => {
    const { body } = asObject(content);
    if (typeof body !== 'string' || body === current) return;
    const shown = plainBodyOf(asObject(content)) ?? body;
    if (!bodies.includes(shown)) bodies.push(shown);
  });
  return bodies;
};

/**
 * Keeps the text of a message this device showed, as it was sent before any
 * edit, so that it can be shown again after the message is deleted.
 */
const keepText = (account: string, item: EventItem) => {
  const sent = sentContent(item);
  if (sent === undefined || !item.eventId) return;
  const content = asObject(sent);
  cacheMessage(
    account,
    item.eventId,
    plainBodyOf(content) ?? '',
    item.sender,
    item.ts,
    typeof content.msgtype === 'string' ? content.msgtype : undefined
  );
};

/** How the earlier texts of an edited message are shown above it. */
const EARLIER_TEXT: React.CSSProperties = {
  color: 'var(--color-text-300, gray)',
  textDecoration: 'line-through',
  opacity: 0.6,
  marginBottom: '2px',
};

/** The body of a message-like row. */
const renderMessageBody = (
  item: EventItem,
  senderName: string,
  ctx: TimelineRowContext,
  hiddenContentVisible: boolean,
  poll?: EventItem
) => {
  const { body } = item;
  if (body.t === 'redacted') {
    const kept = hiddenContentVisible ? keptOf(ctx.account, item) : undefined;
    return (
      <RedactedContent reason={body.reason} cachedBody={kept?.body} cachedMsgtype={kept?.msgtype} />
    );
  }
  if (body.t === 'utd') {
    return (
      <Text>
        <UtdContent cause={body.cause} />
      </Text>
    );
  }
  if (body.t === 'sticker') {
    return (
      <MSticker
        content={asObject(body.content) as IImageContent}
        renderImageContent={(props) => (
          <ImageContent
            {...props}
            autoPlay={ctx.mediaAutoLoad}
            senderId={item.sender}
            onImageViewerRequest={
              item.eventId
                ? (alt) => ctx.onImageViewerRequest(item.eventId as string, alt)
                : undefined
            }
            thumbnailPreference={ctx.thumbnailPreference}
            showDeveloperTools={ctx.showDeveloperTools}
            renderImage={(p) => <Image {...p} />}
            renderViewer={(p) => <ImageViewer {...p} />}
          />
        )}
      />
    );
  }
  if (body.t === 'message') {
    const content = asObject(body.content);
    const getContent = <T,>() => content as T;
    const earlier = hiddenContentVisible ? previousBodies(item) : [];
    return (
      <>
        {earlier.map((text) => (
          <Text key={text} size="T300" style={EARLIER_TEXT}>
            {text}
          </Text>
        ))}
        <RenderMessageContent
          roomId={ctx.roomId}
          displayName={senderName}
          nameShared={ctx.nameShared(item.sender, item.senderNameAmbiguous)}
          senderId={item.sender}
          msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
          ts={item.ts}
          edited={item.edited}
          getContent={getContent}
          mediaAutoLoad={ctx.mediaAutoLoad}
          urlPreview={ctx.showUrlPreview}
          htmlReactParserOptions={ctx.htmlReactParserOptions}
          linkifyOpts={ctx.linkifyOpts}
          onImageViewerRequest={
            item.eventId
              ? (alt) => ctx.onImageViewerRequest(item.eventId as string, alt)
              : undefined
          }
          imageThumbnailPreference={ctx.thumbnailPreference}
          showDeveloperTools={ctx.showDeveloperTools}
        />
      </>
    );
  }
  if (body.t === 'poll') {
    return (
      <PollView
        roomId={ctx.roomId}
        focus={ctx.focus}
        showHidden={ctx.showHidden}
        eventId={item.eventId}
        poll={body.poll}
        content={asObject(body.content)}
        isOwn={item.isOwn}
        // Whoever made the poll closes it, and so may whoever could remove it.
        canEnd={item.isOwn || ctx.canRedact}
        nameOf={ctx.sayName}
      />
    );
  }
  if (body.t === 'pollEnd' && poll?.body.t === 'poll') {
    // Where the poll was ended, its final results.
    return (
      <PollView
        roomId={ctx.roomId}
        focus={ctx.focus}
        showHidden={ctx.showHidden}
        eventId={poll.eventId}
        poll={poll.body.poll}
        canEnd={false}
        nameOf={ctx.sayName}
        closedCard
      />
    );
  }
  if (body.t === 'pollEnd') {
    // An end of ours that failed to send, and is not the end that counts, or
    // one still being sent of a poll that shows open.
    return (
      <Text size="T400" priority="300">
        {getEventDisplayBody(body.eventType, asObject(body.content) ?? {}) ?? 'Poll ended'}
      </Text>
    );
  }
  return (
    <Text>
      <MessageUnsupportedContent />
    </Text>
  );
};

/** The backend's failed-to-parse row keeps the type; its raw JSON may still carry a state key. */
function FailedEventDeveloperInfo({
  roomId,
  eventId,
  eventType,
  showId,
}: {
  roomId: string;
  eventId?: string;
  eventType: string;
  showId: boolean;
}) {
  const command = useCommand();
  const [key, setKey] = useState<{ eventId: string; stateKey: string }>();
  useEffect(() => {
    if (!eventId) return undefined;
    let active = true;
    command('event.raw', { roomId, eventId })
      .then((event) => {
        if (active && typeof event?.state_key === 'string') {
          setKey({ eventId, stateKey: event.state_key });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [command, eventId, roomId]);

  return (
    <EventDeveloperInfo
      eventId={showId ? eventId : undefined}
      eventType={eventType}
      stateKey={key?.eventId === eventId ? key?.stateKey : undefined}
    />
  );
}

/** What a row that is not a message says: an icon, a sentence, maybe details. */
const describeEvent = (
  item: EventItem,
  calledSender: string,
  ctx: TimelineRowContext
): {
  icon: typeof Icons.User;
  body: ReactNode;
  details?: ReactNode;
  type: string;
  stateKey?: string;
  rawType?: boolean;
} | null => {
  const { body } = item;
  const senderShared = ctx.nameShared(item.sender, item.senderNameAmbiguous);
  const senderName = nameWithId(calledSender, item.sender, senderShared);
  if (body.t === 'membership') {
    return {
      ...parseMembership(body, senderName, ctx.nameShared(body.userId, false)),
      type: 'm.room.member',
      stateKey: body.userId,
    };
  }
  if (body.t === 'profile') {
    return {
      ...parseProfileChange(body, senderName, senderShared),
      type: 'm.room.member',
      stateKey: body.userId,
    };
  }
  if (body.t === 'state') {
    const parsed = ctx.parseState({
      type: body.eventType,
      stateKey: body.stateKey,
      sender: item.sender,
      content: asObject(body.content),
      prevContent: asObject(body.prevContent),
    });
    if (parsed?.hide) return null;
    if (parsed) return { ...parsed, type: body.eventType, stateKey: body.stateKey };
    return {
      icon: Icons.Code,
      body: (
        <>
          <b>{senderName}</b>
          {' updated '}
          <b>{humanizeEventType(body.eventType)}</b>
        </>
      ),
      type: body.eventType,
      stateKey: body.stateKey,
      rawType: true,
    };
  }
  if (body.t === 'callInvite' || body.t === 'rtcNotification') {
    return {
      icon: Icons.Phone,
      body: (
        <>
          <b>{senderName}</b>
          {' started a call'}
        </>
      ),
      type: body.t === 'callInvite' ? 'm.call.invite' : 'm.rtc.notification',
    };
  }
  const type = body.t === 'other' || body.t === 'failedToParse' ? body.eventType : body.t;
  const typeName = humanizeEventType(type);
  return {
    icon: Icons.Code,
    body: (
      <>
        <b>{senderName}</b>
        {` sent ${indefiniteArticle(typeName)} `}
        <b>{typeName}</b>
        {' event'}
      </>
    ),
    type,
    rawType: true,
  };
};

const MESSAGE_KINDS = new Set(['message', 'sticker', 'poll', 'pollEnd', 'utd', 'redacted']);

/**
 * One row of the timeline. Memoized: an item keeps its identity until the
 * backend changes it, so a row renders again only when its own event did,
 * or when what surrounds it (collapse, highlight, edit) changed.
 */
function TimelineRowInner({
  item,
  poll,
  images,
  highlightId,
  collapse,
  highlight,
  edit,
  hiddenContentVisible,
  ctx,
}: TimelineRowProps) {
  const senderName = ctx.nameOf(item.sender, item.senderProfile);
  const canDelete = ctx.canRedact || (ctx.canDeleteOwn && item.isOwn);

  if (images) {
    // Consecutive pictures of one sender: one message, each picture with
    // its own reactions and menu.
    return (
      <Message
        data-item-id={item.id}
        data-message-id={item.eventId}
        roomId={ctx.roomId}
        focus={ctx.focus}
        showHidden={ctx.showHidden}
        item={item}
        messageSpacing={ctx.messageSpacing}
        messageLayout={ctx.messageLayout}
        collapse={collapse}
        highlight={false}
        edit={false}
        canDelete={canDelete}
        canSendReaction={ctx.canSendReaction}
        canPinEvent={ctx.canPinEvent}
        pinned={!!item.eventId && ctx.pinned.has(item.eventId)}
        onUserClick={ctx.onUserClick}
        onUsernameClick={ctx.onUsernameClick}
        onReply={ctx.onReply}
        offersReply={ctx.offersReply}
        onReactionToggle={ctx.onReactionToggle}
        onEdit={ctx.onEdit}
        onPinToggle={ctx.onPinToggle}
        hideReadReceipts={ctx.hideActivity}
        showDeveloperTools={ctx.showDeveloperTools}
        senderLook={ctx.senderLook(item.sender)}
        hour24Clock={ctx.hour24Clock}
        dateFormatString={ctx.dateFormatString}
        hideSendState
      >
        <CompactedImageGroup
          items={images}
          wrap={ctx.wrapImageGroups}
          highlightedId={highlightId}
          roomId={ctx.roomId}
          focus={ctx.focus}
          showHidden={ctx.showHidden}
          canSendReaction={ctx.canSendReaction}
          canPinEvent={ctx.canPinEvent}
          hideReadReceipts={ctx.hideActivity}
          showDeveloperTools={ctx.showDeveloperTools}
          isPinned={(eventId) => ctx.pinned.has(eventId)}
          canDelete={(image) => ctx.canRedact || (ctx.canDeleteOwn && image.isOwn)}
          onReply={ctx.onReply}
          offersReply={ctx.offersReply}
          onReactionToggle={ctx.onReactionToggle}
          onEdit={ctx.onEdit}
          onPinToggle={ctx.onPinToggle}
          onImageViewerRequest={ctx.onImageViewerRequest}
          thumbnailPreference={ctx.thumbnailPreference}
          mediaAutoLoad={ctx.mediaAutoLoad}
        />
      </Message>
    );
  }

  if (MESSAGE_KINDS.has(item.body.t)) {
    const showReply = !!item.inReplyTo;
    keepText(ctx.account, item);
    const kept = keptOf(ctx.account, item);
    const canToggleHiddenContent =
      !!(kept?.body || kept?.msgtype) || previousBodies(item).length > 0;
    return (
      <Message
        data-item-id={item.id}
        data-message-id={item.eventId}
        roomId={ctx.roomId}
        focus={ctx.focus}
        showHidden={ctx.showHidden}
        item={item}
        messageSpacing={ctx.messageSpacing}
        messageLayout={ctx.messageLayout}
        collapse={collapse}
        highlight={highlight}
        edit={item.body.t === 'message' ? edit : undefined}
        canDelete={canDelete}
        canSendReaction={ctx.canSendReaction}
        canPinEvent={ctx.canPinEvent}
        pinned={!!item.eventId && ctx.pinned.has(item.eventId)}
        onUserClick={ctx.onUserClick}
        onUsernameClick={ctx.onUsernameClick}
        onReply={ctx.onReply}
        offersReply={ctx.offersReply}
        onReactionToggle={ctx.onReactionToggle}
        onEdit={item.body.t === 'message' ? ctx.onEdit : undefined}
        mayEditTakeFocus={ctx.mayEditTakeFocus}
        onPinToggle={ctx.onPinToggle}
        canToggleHiddenContent={canToggleHiddenContent}
        hiddenContentVisible={hiddenContentVisible}
        onToggleHiddenContent={ctx.onToggleHiddenContent}
        threadSummary={
          ctx.onOpenThread &&
          item.threadSummary &&
          item.eventId && (
            <ThreadSummaryChip
              eventId={item.eventId}
              summary={item.threadSummary}
              nameOf={ctx.sayName}
              onOpen={ctx.onOpenThread}
            />
          )
        }
        reply={
          showReply &&
          item.inReplyTo && (
            <EmbeddedReply
              roomId={ctx.roomId}
              reply={item.inReplyTo}
              onClick={ctx.onOpenReply}
              senderLook={ctx.senderLook}
            />
          )
        }
        reactions={
          item.reactions.length > 0 && (
            <Reactions
              style={{ marginTop: config.space.S200 }}
              roomId={ctx.roomId}
              item={item}
              canSendReaction={ctx.canSendReaction}
              onReactionToggle={ctx.onReactionToggle}
            />
          )
        }
        hideReadReceipts={ctx.hideActivity}
        showDeveloperTools={ctx.showDeveloperTools}
        senderLook={ctx.senderLook(item.sender)}
        hour24Clock={ctx.hour24Clock}
        dateFormatString={ctx.dateFormatString}
      >
        <MediaShownForProvider roomId={ctx.roomId} eventId={item.eventId ?? undefined}>
          {renderMessageBody(item, senderName, ctx, hiddenContentVisible, poll)}
        </MediaShownForProvider>
      </Message>
    );
  }

  const described = describeEvent(item, senderName, ctx);
  // Shows nothing; the mark tells the read check that the row was rendered
  // (it is seen with the row before it), not that it is still to come.
  if (!described) return <span data-empty-row={item.id} hidden />;

  return (
    <Event
      data-item-id={item.id}
      data-message-id={item.eventId}
      roomId={ctx.roomId}
      focus={ctx.focus}
      showHidden={ctx.showHidden}
      item={item}
      highlight={highlight}
      messageSpacing={ctx.messageSpacing}
      canDelete={canDelete}
      hideReadReceipts={ctx.hideActivity}
      showDeveloperTools={ctx.showDeveloperTools}
    >
      <EventContent
        messageLayout={ctx.messageLayout}
        time={
          <Time
            data-copy="skip"
            ts={item.ts}
            compact={ctx.messageLayout === 'compact'}
            hour24Clock={ctx.hour24Clock}
            dateFormatString={ctx.dateFormatString}
          />
        }
        iconSrc={described.icon}
        content={
          <Box grow="Yes" direction="Column">
            <Text size="T300" priority="300">
              {described.body}
            </Text>
            {described.details &&
              (typeof described.details === 'string' ? (
                <Text size="T200" priority="400">
                  {described.details}
                </Text>
              ) : (
                described.details
              ))}
            {item.body.t === 'failedToParse' ? (
              <FailedEventDeveloperInfo
                roomId={ctx.roomId}
                eventId={item.eventId}
                eventType={described.type}
                showId={ctx.showDeveloperTools}
              />
            ) : (
              (ctx.showDeveloperTools || described.rawType) && (
                <EventDeveloperInfo
                  eventId={ctx.showDeveloperTools ? item.eventId : undefined}
                  eventType={described.type}
                  stateKey={described.stateKey}
                />
              )
            )}
          </Box>
        }
      />
    </Event>
  );
}
const sameImages = (a?: EventItem[], b?: EventItem[]): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((image, index) => image === b[index]));

const TimelineRowView = memo(
  TimelineRowInner,
  (prev, next) =>
    prev.item === next.item &&
    prev.poll === next.poll &&
    sameImages(prev.images, next.images) &&
    prev.highlightId === next.highlightId &&
    prev.collapse === next.collapse &&
    prev.highlight === next.highlight &&
    prev.edit === next.edit &&
    prev.hiddenContentVisible === next.hiddenContentVisible &&
    prev.ctx === next.ctx
);

// The place reading stopped that the user was already offered, by sign-in
// and room: it
// is not offered again when the room's timeline is built anew.
const dismissedUnread = new Map<string, string>();

export type RoomTimelineHandle = {
  restoreAfterResize: () => void;
  /**
   * The user sent a message to what this timeline shows: the view goes to
   * the newest messages, as Jump to Latest takes it there.
   */
  showSent: () => void;
  /** Opens the edit that was left open and waits, wherever its message is. */
  continueEdit: () => void;
};

export type TimelineLiveHandoff = {
  highlight?: { eventId: string; until: number };
  /**
   * Where the newest message ended, from the top of the view, if room was left
   * below it: it stays there, and with it the message a link led to.
   */
  newest?: { eventId: string; bottom: number; until: number };
};

type RoomTimelineProps = {
  ref?: Ref<RoomTimelineHandle>;
  room: RoomSummary;
  details: RoomDetails;
  permissions: OwnPermissions;
  direct: boolean;
  /**
   * Which timeline of the room: the live one, or the events around one
   * event that the live one has not loaded.
   */
  focus: Focus;
  showHidden: boolean;
  /** The visit of the room this timeline is part of. */
  visit: RoomVisit;
  /** The event the address of the page names. */
  eventId?: string;
  /**
   * Asks for the timeline around an event that is not among the loaded
   * ones, or, without an event, for the live timeline again.
   */
  onJump: (eventId?: string, follow?: TimelineLiveHandoff) => void;
  /** Told as soon as the event that the address names is here, before it is painted. */
  onLinkedRead?: (item: EventItem) => void;
  liveHandoff?: TimelineLiveHandoff;
  /** Opens the thread that starts at an event. */
  onOpenThread: (eventId: string) => void;
  roomInputRef: RefObject<HTMLElement | null>;
  editor: Editor;
  /** The `id` of the item being edited. */
  editId?: string;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  /** The message being edited, as it is now. */
  onEditedItem: (item: EventItem) => void;
  /** An edit left open waits to be gone on with in the view of this draft key, or none does. */
  onEditWaits: (draftId: string | undefined) => void;
  onHold: (scroll: HTMLElement) => void;
  onReady: () => void;
  onPainted: () => void;
  onClosed: () => void;
};

export function RoomTimeline({
  ref,
  room,
  details,
  permissions,
  direct,
  focus,
  showHidden,
  visit,
  eventId,
  onJump,
  onLinkedRead,
  liveHandoff,
  onOpenThread,
  roomInputRef,
  editor,
  editId,
  onEdit,
  onEditedItem,
  onEditWaits,
  onHold,
  onReady,
  onPainted,
  onClosed,
}: RoomTimelineProps) {
  const { roomId } = room;
  const openPersonCard = useOpenPersonCard();
  const account = useAccount();
  const command = useCommand();
  const rooms = useRooms();
  const memberOf = useMemberLookup(roomId);
  const pushNotice = usePushNotice();

  const hideActivity = !useSetting('activity')[0];
  const [isMarkdown] = useSetting('markdown');
  const [messageLayout] = useSetting('messageLayout');
  const [messageSpacing] = useSetting('messageSpacing');
  const hideMembershipEvents = !useSetting('showMembership')[0];
  const hideNickAvatarEvents = !useSetting('showProfileChanges')[0];
  const mediaAutoLoad = useRoomMediaAutoLoad(roomId);
  const showUrlPreview = useLinkPreviews(room);
  const [showRedactedContent] = useSetting('showDeleted');
  const [showDeveloperTools] = useSetting('developerTools');
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const timeZone = useTimeZone();

  // A reply picked here goes to the draft of this timeline: the room's main
  // timeline, or this thread, of the sign-in shown.
  const signIn = useSignIn();
  const viewDraftKey = draftKey(
    account,
    roomId,
    focus.t === 'thread' ? focus.rootId : undefined,
    signIn
  );
  // The same room of two accounts has an offer of its own in each.
  const dismissKey = `${account}\n${signIn ?? ''}\n${roomId}`;
  const setReplyDraft = useSetAtom(roomIdToReplyDraftAtomFamily(viewDraftKey));

  const canRedact = mayDeleteOthers(permissions);
  const canDeleteOwn = permissions.event('m.room.redaction');
  const canSendReaction = permissions.event('m.reaction');
  const canMessage = permissions.event('m.room.message');
  const canPinEvent = permissions.stateEvent('m.room.pinned_events');
  // Names in the color of their power tag; in a direct chat, and with the
  // legacy setting, in a color of each user's own.
  const senderLook = useSenderLook(roomId, details, direct);
  const powerTags = usePowerTags(roomId, levelsOf(details));

  // ---- what the room holds

  // The live timeline and a thread end at their newest message. Around an
  // event the newest messages are not on screen: the view does not follow
  // the room, and nothing in it counts as read.
  const live = focus.t !== 'event';
  const inThread = focus.t === 'thread';
  const focusedEventId = focus.t === 'event' ? focus.eventId : undefined;
  const params = useMemo(() => ({ roomId, focus, showHidden }), [roomId, focus, showHidden]);
  const items = useStreamList('timeline', params, account);
  const status = useStreamStatus('timeline', params, account);
  // A timeline around an event says it reached the start only by what
  // loading older events answers: it has no item for the start.
  const olderSide = useEdgeReached(params, items, 1);
  const { ask: askOldest, isAnswered: isOldestKnown } = olderSide;
  const atRoomStart = reachedStart(items);
  const atStart = atRoomStart || olderSide.answered;
  // The same once the last older messages are here too. A room has the item
  // then, and a thread its root, which comes with its oldest replies.
  const rootId = focus.t === 'thread' ? focus.rootId : undefined;
  const startShown =
    atRoomStart ||
    olderSide.joined ||
    (olderSide.answered &&
      !!rootId &&
      items.some((item) => item.kind === 'event' && item.eventId === rootId));

  const [pictureRows] = useSetting('pictureRows');
  const compactImages = pictureRows !== 'separate';
  const wrapImageGroups = pictureRows === 'wrapped';
  const ignoredUserList = useIgnoredUsers();
  const ignoredUsers = useMemo(() => new Set(ignoredUserList), [ignoredUserList]);
  // How each picture was shown when the rows were last built: one shown on
  // its own does not join a group that loads above it.
  const imageRolesRef = useRef<ReadonlyMap<string, ImageRole>>(new Map());
  // The "New Messages" line of the room's timeline is taken once in each
  // visit, from where the read marker is when the room first shows (as
  // v1.9.3 took it): the marker then moves with every message read, the
  // line does not. A visit that opens read has no line, and messages that
  // come while the user is looking get none.
  const mainTimeline = focus.t === 'live';
  const [visitDivider, setVisitDivider] = useState<DividerBoundary | null | undefined>(
    () => visit.divider
  );
  const opensUnread = room.unread.dot || room.unread.messages > 0 || room.unread.markedUnread;
  const { fullyReadEventId: openingReadId } = details;
  const markerPending = mainTimeline && details.fullyReadPending === true;
  const markerPendingRef = useRef(markerPending);
  markerPendingRef.current = markerPending;
  // The line is decided on the room's count. A count still provisional (the
  // room's record from the last run, or what the SDK counted before) can say
  // nothing where there is something: while a sync is on its way to count
  // it, the line waits for that. Offline, or with the sync failing, the
  // count this device has is the one there is.
  const countSettled = !room.unread.provisional;
  const syncCounting = isConnected(useConnectionState());
  // Whether a sync of this run has been answered: such a stream sends its first
  // value then (`null` for no such event). The sync's state cannot say so: it
  // is running before the first answer, and for a while through refusals.
  const synced =
    useStreamValue('accountData', { type: 'm.direct', afterSync: true }, account) !== undefined;
  // The count holds back the line and the first read of the room only once,
  // and for `COUNT_WAIT_MS` at most from there: it turns provisional again
  // whenever the homeserver counts something this device does not know of, and
  // can stay so, and a room in front of the user is read all the same. Before
  // that the count is the last run's, and nothing is read on its say.
  const [counted, setCounted] = useState(countSettled);
  useEffect(() => {
    if (countSettled) setCounted(true);
  }, [countSettled]);
  const countKnown = countSettled || counted || !syncCounting;
  const opening = useMemo((): DividerBoundary | null | undefined => {
    if (!mainTimeline || visitDivider !== undefined || status !== 'ready') return undefined;
    if (!countKnown) return undefined;
    return openingDivider(items, opensUnread, openingReadId, markerPending);
  }, [
    mainTimeline,
    visitDivider,
    status,
    items,
    opensUnread,
    openingReadId,
    countKnown,
    markerPending,
  ]);
  // Once taken, the visit's line holds, `null` (no line) as well. Until then
  // there is none.
  const visitOrOpening = visitDivider !== undefined ? visitDivider : opening;
  const rowDivider = mainTimeline ? visitOrOpening ?? null : undefined;
  // While a sync is about to count the room, the room is not placed or shown
  // (the previous view stays), for `OPENING_COUNT_WAIT_MS` at most.
  const deciding =
    mainTimeline &&
    status === 'ready' &&
    visitDivider === undefined &&
    opening === undefined &&
    !countKnown;
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    if (!deciding || waitedOut) return undefined;
    const timer = window.setTimeout(() => setWaitedOut(true), OPENING_COUNT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [deciding, waitedOut]);
  const holdOpening = deciding && !waitedOut;
  useLayoutEffect(() => {
    if (visitDivider !== undefined || opening === undefined) return;
    // eslint-disable-next-line no-param-reassign
    visit.divider = opening;
    if (!countSettled) {
      const events = items.filter((entry) => entry.kind === 'event');
      const newest = events[events.length - 1];
      // eslint-disable-next-line no-param-reassign
      visit.provisionalOpening = {
        untilId: newest && dividerKey(newest),
        readId: openingReadId,
      };
    }
    setVisitDivider(opening);
  }, [visit, visitDivider, opening, countSettled, items, openingReadId]);
  // Opened without a line on a count still provisional (offline, say): once
  // the count is made, after a reconnect too, and says the room had unread
  // messages, the line goes above the first of them, without moving what is
  // on screen. Not above messages that came while the user looked.
  useLayoutEffect(() => {
    const owed = visit.provisionalOpening;
    if (!mainTimeline || !owed || !countSettled || visitDivider === undefined) return;
    // eslint-disable-next-line no-param-reassign
    visit.provisionalOpening = undefined;
    if (visitDivider !== null) return;
    const line = owedDivider(items, opensUnread, owed.readId ?? openingReadId, owed.untilId);
    if (!line) return;
    // eslint-disable-next-line no-param-reassign
    visit.divider = line;
    setVisitDivider(line);
  }, [visit, mainTimeline, countSettled, visitDivider, items, opensUnread, openingReadId]);
  // The read marker further back comes with older messages: the line stays
  // where it showed then.
  useLayoutEffect(() => {
    if (!visitDivider || visitDivider.beforeId !== undefined) return;
    const atMarker = visitDivider.readId
      ? dividerAfter(items, visitDivider.readId)
      : dividerAtMarker(items);
    if (!atMarker) return;
    const index = (key?: string) => items.findIndex((entry) => isKeyOf(entry, key));
    const until = index(visitDivider.untilId);
    if (until < 0 || index(atMarker.beforeId) > until) return;
    const next = { beforeId: atMarker.beforeId, untilId: visitDivider.untilId };
    // eslint-disable-next-line no-param-reassign
    visit.divider = next;
    setVisitDivider(next);
  }, [visit, visitDivider, items]);
  const grouped = useMemo(() => {
    const built = buildRows(items, {
      showHidden,
      hideMembershipEvents,
      hideNickAvatarEvents,
      keptDeleted: (deletedId) => getCachedMessage(account, deletedId) !== undefined,
      divider: rowDivider,
      timeZone,
    });
    if (!compactImages) return { rows: built, roles: new Map<string, ImageRole>() };
    return groupImages(built, {
      editId,
      inThread,
      previousRoles: imageRolesRef.current,
      ignoredUsers,
      timeZone,
    });
  }, [
    items,
    showHidden,
    hideMembershipEvents,
    hideNickAvatarEvents,
    compactImages,
    editId,
    inThread,
    ignoredUsers,
    account,
    rowDivider,
    timeZone,
  ]);
  useEffect(() => {
    imageRolesRef.current = grouped.roles;
  }, [grouped]);
  const allRows = grouped.rows;

  // What messages no longer say is hidden, or with "Show Redacted Content"
  // shown, except on the messages the user turned it around for.
  const [hiddenContentToggled, setHiddenContentToggled] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  useEffect(() => {
    setHiddenContentToggled(new Set());
  }, [showRedactedContent]);
  const handleHiddenContentToggle = useCallback((toggledId: string) => {
    setHiddenContentToggled((current) => {
      const next = new Set(current);
      if (next.has(toggledId)) next.delete(toggledId);
      else next.add(toggledId);
      return next;
    });
  }, []);
  const isHiddenContentVisible = (toggledId: string | undefined) =>
    !!toggledId && showRedactedContent !== hiddenContentToggled.has(toggledId);

  // Only a window of the loaded rows is mounted, around what is on screen,
  // as in v1.9.3: the newest rows when the room opens and while the view
  // follows the room, and as the user scrolls, rows join at the edge the view
  // nears and leave at the other (`useVirtualPaginator`). A window the user
  // moved is kept by the rows at its ends, so that rows loaded or removed
  // elsewhere do not move it. Rows arriving after its end join it while that
  // end is the newest loaded row, up to `PAUSED_ROWS`; past that its ends
  // hold and newer rows join only as the view nears that edge, as in v1.9.3.
  // Around an event, the window is what was loaded around it once placed.
  // Following: the view stays at the newest message as the room grows.
  const [following, setFollowing] = useState(live);
  const followingRef = useRef(live);
  type RowWindow = { params: typeof params; first: string; last: string; toEnd: boolean };
  const [rowWindow, setRowWindow] = useState<RowWindow>();
  // While following, the rows the window took above the newest ones because
  // the view reached its older edge (a view taller than they are).
  const [followBack, setFollowBack] = useState<{ params: typeof params; rows: number }>();
  // Rows at the newest message: the opening ones until the room has shown,
  // and all of them at once when the line above the unread messages is among
  // them, which the room opens at.
  const [openedFor, setOpenedFor] = useState<typeof params>();
  const [openingFill, setOpeningFill] = useState<{ params: typeof params; rows: number }>();
  const unreadLineNear = useMemo(() => {
    for (let index = allRows.length - 1; index >= allRows.length - LATEST_ROWS; index -= 1) {
      if (index < 0) return false;
      if (allRows[index].newDivider) return true;
    }
    return false;
  }, [allRows]);
  const openingRows = openingFill?.params === params ? openingFill.rows : OPENING_ROWS;
  const latestRows = openedFor === params || unreadLineNear ? LATEST_ROWS : openingRows;
  const hasRows = allRows.length > 0;
  useEffect(() => {
    if (openedFor === params || !hasRows) return undefined;
    let idle: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // After the frame that shows the room, once the page is idle.
    const frame = requestAnimationFrame(() => {
      const open = () => setOpenedFor(params);
      if (typeof requestIdleCallback === 'function')
        idle = requestIdleCallback(open, { timeout: 500 });
      else timer = setTimeout(open, 50);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (idle !== undefined) cancelIdleCallback(idle);
      clearTimeout(timer);
    };
  }, [openedFor, params, hasRows]);
  const allRowsRef = useRef(allRows);
  allRowsRef.current = allRows;
  const rangeRef = useRef<ItemRange>({ start: 0, end: 0 });
  const range = useMemo<ItemRange>(() => {
    const count = allRows.length;
    const indexOf = (id: string) => allRows.findIndex((row) => row.item.id === id);
    const own = rowWindow?.params === params ? rowWindow : undefined;
    let next: ItemRange;
    if (live && following) {
      const back = followBack?.params === params ? followBack.rows : 0;
      next = { start: Math.max(0, count - latestRows - back), end: count };
      // The message being edited stays mounted while the view follows.
      const edited = editId
        ? allRows.findIndex(
            (row) => row.item.id === editId || !!row.images?.some((image) => image.id === editId)
          )
        : -1;
      if (edited >= 0 && edited < next.start) next = { start: edited, end: count };
    } else if (!own) {
      next = { start: live ? Math.max(0, count - latestRows) : 0, end: count };
    } else {
      const first = indexOf(own.first);
      const last = indexOf(own.last);
      const previous = rangeRef.current;
      const start = first >= 0 ? first : Math.min(previous.start, count);
      let end = last >= 0 ? last + 1 : Math.min(previous.end, count);
      if (own.toEnd) end = Math.min(count, Math.max(end, start + PAUSED_ROWS));
      next = { start: Math.min(start, end), end };
    }
    return next;
  }, [allRows, rowWindow, followBack, params, live, following, editId, latestRows]);
  rangeRef.current = range;
  const rows = useMemo(
    () =>
      range.start > 0 || range.end < allRows.length
        ? allRows.slice(range.start, range.end)
        : allRows,
    [allRows, range]
  );
  const setRange = useCallback(
    (next: ItemRange) => {
      const all = allRowsRef.current;
      const start = Math.max(0, Math.min(next.start, all.length));
      const end = Math.max(start, Math.min(next.end, all.length));
      if (end === start) return;
      if (live && followingRef.current) {
        // Following, the window stays the newest rows; it grows back only.
        // The view reached the older edge of the opening rows: all of them.
        setOpenedFor(params);
        const back = all.length - LATEST_ROWS - start;
        if (back <= 0) return;
        setFollowBack((current) =>
          current?.params === params && current.rows >= back ? current : { params, rows: back }
        );
        return;
      }
      const wanted: RowWindow = {
        params,
        first: all[start].item.id,
        last: all[end - 1].item.id,
        toEnd: end === all.length,
      };
      // The same window again changes nothing.
      setRowWindow((current) =>
        current &&
        current.params === wanted.params &&
        current.first === wanted.first &&
        current.last === wanted.last &&
        current.toEnd === wanted.toEnd
          ? current
          : wanted
      );
    },
    [params, live]
  );
  /**
   * Moves the window to the rows around one, so that it is mounted. The view
   * no longer follows the newest message then: it goes to that row.
   */
  const showRowsAround = useCallback(
    (index: number) => {
      followingRef.current = false;
      setFollowing(false);
      setRange({ start: index - AROUND_ROWS, end: index + AROUND_ROWS + 1 });
    },
    [setRange]
  );
  const itemsRef = useRef<ReadonlyArray<TimelineItem>>(items);
  itemsRef.current = items;

  // One image viewer for the timeline, stepping through all its pictures.
  const imageViewer = useTimelineImageViewer(items, room.roomId);
  const [timelineImageThumbnails] = useSetting('pictureThumbnails');
  const thumbnailPreference = useMemo<ImageThumbnailPreference | undefined>(() => {
    if (!timelineImageThumbnails) return undefined;
    const dpr = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    return {
      width: Math.round(300 * dpr),
      height: Math.round(400 * dpr),
      resizeMethod: 'scale',
    };
  }, [timelineImageThumbnails]);
  // The events loaded here, for the previews of the messages a pin names.
  const shownEvents = useMemo(() => {
    const events = new Map<string, EventItem>();
    items.forEach((item) => {
      if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
    });
    return events;
  }, [items]);

  // ---- names and links inside messages

  const nameOf = useCallback(
    (userId: string, profile?: UserRef) => senderNameOf(memberOf(userId), profile, userId),
    [memberOf]
  );
  const nameShared = useCallback(
    (userId: string, profile: boolean) => senderNameShared(memberOf(userId), profile),
    [memberOf]
  );
  const sayName = useCallback(
    (userId: string, profile?: UserRef) =>
      nameWithId(nameOf(userId, profile), userId, nameShared(userId, false)),
    [nameOf, nameShared]
  );
  const { linkifyOpts, htmlReactParserOptions } = useMessageParsing(roomId, memberOf);

  // ---- scrolling

  const scrollRef = useRef<HTMLDivElement>(null);
  const [place] = useState(() => new TimelinePlace(onTouchWebKit(), isMacWebKit()));
  // Opening rows that do not fill the view: twice as many, before it is drawn.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !live || !following || latestRows >= LATEST_ROWS) return;
    if (rows.length < latestRows) return;
    const older = scroll.querySelector<HTMLElement>('[data-older-placeholders]');
    place.release();
    if (scroll.scrollHeight - (older?.offsetHeight ?? 0) > scroll.clientHeight) return;
    setOpeningFill({ params, rows: Math.min(LATEST_ROWS, latestRows * 2) });
  }, [rows, latestRows, live, following, params, place]);
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!scrollRef.current || !contentRef.current) return undefined;
    return place.attach(scrollRef.current, contentRef.current);
  }, [place]);
  // The row at the top of the view and where it sits, kept so the view can be
  // put back after rows were added above it or changed their height.
  // The scroll position tells whether anybody has scrolled since.
  const anchorRef = useRef<{ id: string; scrollTop: number } & RowPlace>(undefined);
  const positionedRef = useRef(false);
  // The same, for what waits for the view to be placed: a room held back
  // while its count is decided (`holdOpening`) is placed later than it
  // rendered, and what asked for older events meanwhile was not heard.
  const [positioned, setPositioned] = useState(false);
  const placedLinkRef = useRef<string>(undefined);
  const eventAnchorRef = useRef<
    {
      id: string;
      scrollTop: number;
      /** `wordsIn` it, which stay where they are; without it the row's upper edge does. */
      words?: number;
      /** The view's height as the live timeline took over with room below. */
      viewThen?: number;
      /** Messages that came since lie below the view: they are still to be seen. */
      passed?: boolean;
    } & RowPlace
  >(undefined);
  // The message a jump went to, highlighted for a moment. Each jump is a new
  // value, so that its highlight lasts its own full time.
  const [highlight, setHighlight] = useState<{ id: string; until: number }>();
  const highlightId = highlight?.id;
  useEffect(() => {
    if (!highlight) return undefined;
    const timer = window.setTimeout(
      () => setHighlight((shown) => (shown === highlight ? undefined : shown)),
      Math.max(0, highlight.until - performance.now())
    );
    return () => window.clearTimeout(timer);
  }, [highlight]);
  type ManualJump = { route?: string; jump: ReturnType<typeof timelineJump> };
  const [reveal, setReveal] = useState<ManualJump>();
  const [manualSeek, setManualSeek] = useState<ManualJump>();
  const routeJump = useMemo(
    () => timelineJump(focusedEventId ?? eventId),
    [focusedEventId, eventId]
  );
  const revealJump = reveal?.route === eventId ? reveal?.jump : undefined;
  const linkedJump = revealJump ?? routeJump;
  const linkedId = linkedJump.target();
  const linkedRow = useMemo(
    () => (linkedId ? rowForEvent(items, allRows, linkedId) : undefined),
    [items, allRows, linkedId]
  );

  useLayoutEffect(() => {
    placedLinkRef.current = undefined;
    eventAnchorRef.current = undefined;
    setReveal(undefined);
    setManualSeek(undefined);
    setHighlight(undefined);
  }, [eventId]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    return watchTimelineScrollInput(scroll, () => {
      eventAnchorRef.current = undefined;
      if (!contentRef.current?.querySelector('[data-item-id]')) return;
      routeJump.cancel();
      revealJump?.cancel();
      manualSeek?.jump.cancel();
      setReveal(undefined);
      setManualSeek(undefined);
    });
  }, [routeJump, revealJump, manualSeek]);

  // A scroll or a resize may bring the newest row into view: the room is read
  // then (`tryMarkAsRead`, set below), once the view has settled.
  const markReadCheckRef = useRef<() => void>(() => undefined);
  const markReadTimerRef = useRef<number>(undefined);
  const scheduleMarkRead = useCallback(() => {
    window.clearTimeout(markReadTimerRef.current);
    markReadTimerRef.current = window.setTimeout(() => markReadCheckRef.current(), 600);
  }, []);
  useLayoutEffect(() => () => window.clearTimeout(markReadTimerRef.current), []);

  const setFollowingState = useCallback(
    (value: boolean) => {
      const was = followingRef.current;
      followingRef.current = value;
      setFollowing(value);
      // Back at the newest message, the window is the newest rows again;
      // leaving it, the window stays on the rows it has, so that messages
      // arriving do not move or grow it under the user.
      if (value && !was) {
        setRowWindow(undefined);
        setFollowBack(undefined);
      }
      if (!value && was) setRange(rangeRef.current);
    },
    [setRange]
  );

  // Where the view was last put at, or found at, the bottom, and its height then.
  const pinnedRef = useRef<{ top: number; height: number; view: number }>(undefined);
  // By how much the rows got shorter, and when, as the view followed the end.
  const shorterRef = useRef<{ by: number; at: number }>(undefined);
  const notePinned = useCallback((scroll: HTMLElement) => {
    const by = pinnedRef.current ? pinnedRef.current.height - scroll.scrollHeight : 0;
    if (by > 0) shorterRef.current = { by, at: performance.now() };
    pinnedRef.current = {
      top: scroll.scrollTop,
      height: scroll.scrollHeight,
      view: scroll.clientHeight,
    };
  }, []);
  const pinToBottom = useCallback(
    (scroll: HTMLElement, keepsScroll = false) => {
      place.toEnd(keepsScroll);
      notePinned(scroll);
    },
    [notePinned, place]
  );

  // The address that named an event names the room alone again (the room's
  // own link, Jump to Latest): the live timeline is at its newest message,
  // as v1.9.3 built it anew there.
  const previousEventIdRef = useRef(eventId);
  useLayoutEffect(() => {
    const previous = previousEventIdRef.current;
    previousEventIdRef.current = eventId;
    if (!previous || eventId || !live || inThread) return;
    eventAnchorRef.current = undefined;
    setFollowingState(true);
    const scroll = scrollRef.current;
    if (scroll) pinToBottom(scroll);
  }, [eventId, live, inThread, setFollowingState, pinToBottom]);

  const recordAnchor = useCallback(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!scroll || !content) return;
    if (place.late && anchorRef.current) {
      const kept = content.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(anchorRef.current.id)}"]`
      );
      if (kept) {
        anchorRef.current.laid = place.of(kept).laid;
        return;
      }
    }
    const { top } = scroll.getBoundingClientRect();
    const elements = content.querySelectorAll<HTMLElement>('[data-item-id]');
    // The rows are in order, so the first one that reaches into the view is
    // found by halving.
    let low = 0;
    let high = elements.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (elements[middle].getBoundingClientRect().bottom > top) {
        found = middle;
        high = middle - 1;
      } else {
        low = middle + 1;
      }
    }
    if (found < 0) {
      anchorRef.current = undefined;
      return;
    }
    const element = elements[found];
    const id = element.getAttribute('data-item-id');
    anchorRef.current = id ? { id, scrollTop: scroll.scrollTop, ...place.of(element) } : undefined;
  }, [place]);

  const newerToComeRef = useRef(false);
  const restorePosition = useCallback(
    (resized = false) => {
      const scroll = scrollRef.current;
      const content = contentRef.current;
      if (!scroll || !content) return;
      if (followingRef.current) {
        // Counted from the bottom the view stays there by itself, and a finger
        // that begins to move it is not to be held up.
        // Nor is a turn of the wheel up, which the browser can have begun before
        // it tells the page.
        const wheeledDown =
          wheeledDownRef.current && performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS;
        if (!(place.fromBottom && place.moving)) pinToBottom(scroll, !wheeledDown && !place.unsure);
        return;
      }
      const eventAnchor = eventAnchorRef.current;
      const anchor = eventAnchor ?? anchorRef.current;
      if (!anchor) return;
      const element = content.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(anchor.id)}"]`
      );
      if (!element) return;
      if (eventAnchor) {
        // The message before it may be its sender's as well, and take the name
        // and picture over: its words stay where they are.
        const words = wordsIn(element);
        if (eventAnchor.words !== undefined && words !== undefined) {
          eventAnchor.top += eventAnchor.words - words;
          eventAnchor.laid += eventAnchor.words - words;
          eventAnchor.words = words;
        }
      }
      // A resize can make the original offset fall below the viewport.
      const desiredTop = eventAnchor
        ? Math.min(anchor.top, Math.max(0, scroll.clientHeight - element.offsetHeight))
        : anchor.top;
      const shift = place.movedSince(anchor, element) + anchor.top - desiredTop;
      if (Math.abs(shift) >= 1) place.moveBack(shift);
      if (!eventAnchor) place.trimRoom();
      if (eventAnchor) {
        // What stands around it came or went, or is still to come. A view that got
        // taller at the end of the rows shows more of those above instead. The live
        // timeline makes no room below its newest row, it only takes it over.
        if (!place.unsure && !place.moving) {
          let below = Infinity;
          if (!newerToComeRef.current && live && place.roomBelow === 0) below = 0;
          else if (!newerToComeRef.current && resized) below = place.roomBelow;
          place.putAt(element, desiredTop, Infinity, below);
          // Messages that come as the view gets shorter are below the one held.
          const heldEnd = scroll.clientHeight - desiredTop - element.offsetHeight;
          const end = eventAnchor.passed ? place.aboveEnd() : Math.min(place.aboveEnd(), heldEnd);
          if (
            eventAnchor.viewThen !== undefined &&
            scroll.clientHeight < eventAnchor.viewThen &&
            place.roomBelow === 0 &&
            !newerToComeRef.current &&
            end < BOTTOM_SLACK
          ) {
            // The view got shorter, as a phone's keyboard opened, and has the newest
            // message at its end: it follows the room from here.
            eventAnchorRef.current = undefined;
            setFollowingState(true);
            pinToBottom(scroll);
            return;
          }
          const { top } = place.of(element);
          if (resized && top - desiredTop >= 1) eventAnchor.top = top;
        }
        eventAnchor.passed = place.aboveEnd() >= BOTTOM_SLACK;
        eventAnchor.scrollTop = scroll.scrollTop;
        const now = place.of(element);
        eventAnchor.laid = now.laid + anchor.top - desiredTop;
        eventAnchor.up = now.up;
      }
    },
    [live, pinToBottom, place, setFollowingState]
  );

  // Older events, once the window is within a page of the oldest loaded row:
  // a request for more, so that they are there before the view needs them.
  // What arrives joins the window as the view nears it.
  const [loadingBack, setLoadingBack] = useState(false);
  const loadingBackRef = useRef(false);
  const atStartRef = useRef(atStart);
  atStartRef.current = atStart;

  // When the user last scrolled the timeline themselves (wheel, touch, its
  // scrollbar, keys pressed in it: what can move it), and where the view
  // last was at the bottom.
  const scrollInputAtRef = useRef(-Infinity);
  /** Whether that was a wheel turned down. */
  const wheeledDownRef = useRef(false);

  // A load that failed is not asked again by itself before its wait
  // (`loadFailure`) is over: what asks for more (the view not
  // filled, the end of the window near) asks again as soon as the last
  // request ends, and would otherwise ask the homeserver without pause
  // while it refuses. The user scrolling, new rows, or the connection coming
  // back end the wait. What is shown stays; older events that failed say so
  // above it (`backFailedFor`).
  const backFailureRef = useRef<LoadFailure<typeof params>>(undefined);
  const forwardFailureRef = useRef<LoadFailure<typeof params>>(undefined);
  const [backFailedFor, setBackFailedFor] = useState<typeof params>();
  // Bumped when a wait is over, so that what asks for more asks again.
  const [loadRetry, setLoadRetry] = useState(0);
  const retryTimersRef = useRef<{ back?: number; forward?: number }>({});
  useEffect(
    () => () => {
      window.clearTimeout(retryTimersRef.current.back);
      window.clearTimeout(retryTimersRef.current.forward);
    },
    []
  );
  const loadWaits = useCallback(
    (failure: LoadFailure<typeof params> | undefined) =>
      loadWaiting(
        failure,
        params,
        allRowsRef.current.length,
        scrollInputAtRef.current,
        performance.now()
      ),
    [params]
  );
  const failed = useCallback(
    (direction: 'back' | 'forward', error: unknown) => {
      const failureRef = direction === 'back' ? backFailureRef : forwardFailureRef;
      const last = failureRef.current?.params === params ? failureRef.current : undefined;
      const failure = loadFailure(
        params,
        error,
        last,
        allRowsRef.current.length,
        performance.now()
      );
      failureRef.current = failure;
      const timers = retryTimersRef.current;
      window.clearTimeout(timers[direction]);
      timers[direction] = window.setTimeout(
        () => setLoadRetry((count) => count + 1),
        Math.min(failure.until - failure.at, MOST_TIMER_MS)
      );
    },
    [params]
  );

  // Once a page was answered nothing is asked for by itself on that side until
  // its messages are here: until then the rows from before would be counted.
  const lookAgain = useCallback(() => setLoadRetry((count) => count + 1), []);
  const olderPage = usePageAwaited(params, items, 1, lookAgain);
  const { ask: askOlderPage, isAwaited: isOlderAwaited } = olderPage;
  const newerPage = usePageAwaited(params, items, -1, lookAgain);
  const { ask: askNewerPage, isAwaited: isNewerAwaited } = newerPage;

  // A seek for an event further back (`force`) loads older events wherever
  // the window is.
  const loadOlder = useCallback(
    (force?: boolean) => {
      if (!force && rangeRef.current.start > PAGE_ROWS) return;
      if (!force && isOlderAwaited(scrollInputAtRef.current)) return;
      if (atStartRef.current || isOldestKnown() || loadingBackRef.current) return;
      if (loadWaits(backFailureRef.current)) return;
      loadingBackRef.current = true;
      setLoadingBack(true);
      const noteStart = askOldest();
      const noteAnswer = askOlderPage();
      command('timeline.paginate', { ...params, dir: 'back', count: PAGE_ROWS })
        .then(({ reachedEnd }) => {
          backFailureRef.current = undefined;
          setBackFailedFor(undefined);
          noteAnswer();
          if (reachedEnd) noteStart();
        })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to load older events:', error);
          failed('back', error);
          setBackFailedFor(params);
        })
        .finally(() => {
          loadingBackRef.current = false;
          setLoadingBack(false);
        });
    },
    [command, params, loadWaits, failed, askOldest, isOldestKnown, askOlderPage, isOlderAwaited]
  );
  // The user asks for them again (`backFailedFor`): no wait.
  const retryOlder = useCallback(() => {
    backFailureRef.current = undefined;
    loadOlder(true);
  }, [loadOlder]);

  // Messages missing between two rows (`gapBefore`), or below the last one of
  // a thread (`gapAfter`), after a sync that left a gap the open room kept its
  // rows around. A gap loads as it nears the
  // view, as older messages do at the top, so no click is needed: what comes
  // in joins between the rows around it, above the row after the gap, and the
  // view keeps its place by the anchor row (`restorePosition`). While some are
  // still missing the gap moves up to the first of them, and loads again if
  // it is still near. A failed load waits for a click on the gap.
  const gapLoadingRef = useRef(new Set<string>());
  const gapFailedRef = useRef(new Set<string>());
  const [gapLoading, setGapLoading] = useState<ReadonlySet<string>>(() => new Set());
  const [gapFailed, setGapFailed] = useState<ReadonlySet<string>>(() => new Set());
  const gapObserverRef = useRef<IntersectionObserver>(undefined);
  const fillGap = useCallback(
    (gapId: string, retry?: boolean) => {
      if (gapLoadingRef.current.has(gapId)) return;
      if (!retry && gapFailedRef.current.has(gapId)) return;
      gapLoadingRef.current.add(gapId);
      setGapLoading(new Set(gapLoadingRef.current));
      if (gapFailedRef.current.delete(gapId)) setGapFailed(new Set(gapFailedRef.current));
      const after = gapId.startsWith(GAP_AFTER);
      command('timeline.fillGap', {
        ...params,
        eventId: after ? gapId.slice(GAP_AFTER.length) : gapId,
        after,
        count: PAGE_ROWS,
      })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to load missing messages:', error);
          gapFailedRef.current.add(gapId);
          setGapFailed(new Set(gapFailedRef.current));
        })
        .finally(() => {
          gapLoadingRef.current.delete(gapId);
          setGapLoading(new Set(gapLoadingRef.current));
          // Still before the same row (the homeserver sent nothing new):
          // asked again while it is near the view.
          const watcher = gapObserverRef.current;
          const element = contentRef.current?.querySelector<HTMLElement>(
            `[data-timeline-gap="${CSS.escape(gapId)}"]`
          );
          if (watcher && element && !gapFailedRef.current.has(gapId)) {
            watcher.unobserve(element);
            watcher.observe(element);
          }
        });
    },
    [command, params]
  );
  const fillGapRef = useRef(fillGap);
  fillGapRef.current = fillGap;
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return undefined;
    const watcher = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const gapId = (entry.target as HTMLElement).dataset.timelineGap;
          if (entry.isIntersecting && gapId) fillGapRef.current(gapId);
        });
      },
      { root, rootMargin: `${LOAD_MORE_DISTANCE}px 0px` }
    );
    gapObserverRef.current = watcher;
    root
      .querySelectorAll<HTMLElement>('[data-timeline-gap]')
      .forEach((element) => watcher.observe(element));
    return () => {
      watcher.disconnect();
      gapObserverRef.current = undefined;
    };
  }, []);
  const retryGap = useCallback((gapId: string) => fillGap(gapId, true), [fillGap]);

  // Newer events, which only a timeline around an event lacks.
  // Where the room is known to have a newer one than are here, they are waited
  // for longer: without them this would be the end of the room, where the live
  // timeline takes over, and the message of the address would be left for it.
  const { latest } = room;
  const newerKnown = useMemo(() => {
    if (live || !latest || latest.local) return false;
    return !items.some(
      (item) => item.kind === 'event' && (item.eventId === latest.eventId || item.ts > latest.ts)
    );
  }, [live, latest, items]);
  const newerSide = useEdgeReached(params, items, -1, newerKnown ? NEWER_WAIT_MS : undefined);
  const { ask: askNewest, isAnswered: isNewestKnown } = newerSide;
  const atEnd = live || newerSide.joined;
  // Whether more rows stand above and below the mounted ones.
  const olderToCome = range.start > 0 || !startShown;
  const newerToCome = range.end < allRows.length || !atEnd;
  newerToComeRef.current = newerToCome;
  const loadingForwardRef = useRef<typeof params>(undefined);

  const loadNewer = useCallback(() => {
    if (rangeRef.current.end < allRowsRef.current.length - PAGE_ROWS) return;
    if (live || isNewestKnown() || loadingForwardRef.current === params) return;
    if (loadWaits(forwardFailureRef.current)) return;
    if (isNewerAwaited(scrollInputAtRef.current)) return;
    loadingForwardRef.current = params;
    const noteEnd = askNewest();
    const noteAnswer = askNewerPage();
    command('timeline.paginate', { ...params, dir: 'forward', count: PAGE_ROWS })
      .then(({ reachedEnd }) => {
        forwardFailureRef.current = undefined;
        noteAnswer();
        if (reachedEnd && loadingForwardRef.current === params) noteEnd();
      })
      .catch((error) => {
        console.error('[RoomTimeline] Failed to load newer events:', error);
        failed('forward', error);
      })
      .finally(() => {
        if (loadingForwardRef.current === params) loadingForwardRef.current = undefined;
      });
  }, [
    live,
    command,
    params,
    loadWaits,
    failed,
    askNewest,
    isNewestKnown,
    askNewerPage,
    isNewerAwaited,
  ]);

  const checkLoadOlder = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || !positionedRef.current || place.late) return;
    if (place.belowStart() < LOAD_MORE_DISTANCE) loadOlder();
    if (place.aboveEnd() < LOAD_NEWER_DISTANCE) loadNewer();
  }, [loadOlder, loadNewer, place]);

  const checkLoadOlderRef = useRef(checkLoadOlder);
  checkLoadOlderRef.current = checkLoadOlder;
  // The connection back after a load failed: no more waiting.
  useEffect(() => {
    if (!syncCounting) return;
    const back = backFailureRef.current;
    const forward = forwardFailureRef.current;
    if (!back && !forward) return;
    if (back) back.until = 0;
    if (forward) forward.until = 0;
    setLoadRetry((count) => count + 1);
  }, [syncCounting]);
  // The opening's line, when it could not be placed yet (`lineOwed` below).
  const lineOwedRef = useRef<{ at: number; waitingForMarker: boolean }>(undefined);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    return watchTimelineScrollInput(scroll, (event) => {
      scrollInputAtRef.current = performance.now();
      wheeledDownRef.current = event.type === 'wheel' && (event as WheelEvent).deltaY > 0;
      // At the very top or bottom a scroll moves nothing, and nothing else
      // asks again for what failed to load, or for the page after one that has
      // brought nothing yet.
      const waits =
        backFailureRef.current ||
        forwardFailureRef.current ||
        isOlderAwaited(-Infinity) ||
        isNewerAwaited(-Infinity);
      if (waits) checkLoadOlderRef.current();
    });
  }, [place, isOlderAwaited, isNewerAwaited]);

  useEffect(() => {
    const scroll = scrollRef.current;
    return scroll ? markScrolling(scroll) : undefined;
  }, [place]);

  // The newest row, and the one that was it before what came last. Of several
  // that come one after the other, the one before them all.
  const newestRowRef = useRef<{ id?: string; before?: string; at: number }>({ at: -Infinity });
  useLayoutEffect(() => {
    const id = allRows[allRows.length - 1]?.item.id;
    const newest = newestRowRef.current;
    if (id === newest.id) return;
    const at = performance.now();
    const before = at - newest.at <= SCROLL_INPUT_MS ? newest.before ?? newest.id : newest.id;
    newestRowRef.current = { id, before, at };
  }, [allRows]);

  /**
   * Whether a wheel turned down brought the view to the end as it was then: a
   * browser that scrolls smoothly goes there, and stops, though a message came
   * below it on the way.
   */
  const atFormerEnd = useCallback(
    (scroll: HTMLElement) => {
      const { id, before, at } = newestRowRef.current;
      if (!id || !before || place.fromBottom || !wheeledDownRef.current) return false;
      if (scrollInputAtRef.current > at) return false;
      if (performance.now() - scrollInputAtRef.current > SCROLL_INPUT_MS) return false;
      if (rangeRef.current.end !== allRowsRef.current.length) return false;
      const bottomOf = (rowId: string) =>
        scroll.querySelector(`[data-item-id="${CSS.escape(rowId)}"]`)?.getBoundingClientRect()
          .bottom;
      const now = bottomOf(id);
      const then = bottomOf(before);
      if (now === undefined || then === undefined) return false;
      return Math.abs(place.aboveEnd() - (now - then)) <= 2;
    },
    [place]
  );

  const atMountedEnd = useCallback(
    (scroll: HTMLElement, slack: number) =>
      atEnd &&
      scroll.clientHeight > 0 &&
      rangeRef.current.end === allRowsRef.current.length &&
      !place.late &&
      !(live && place.roomBelow > 0) &&
      place.aboveEnd() < slack,
    [atEnd, live, place]
  );

  const newestPlace = useCallback((scroll: HTMLElement): TimelineLiveHandoff['newest'] => {
    const item = allRowsRef.current[allRowsRef.current.length - 1]?.item;
    if (!item?.eventId) return undefined;
    const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
    if (!row) return undefined;
    return {
      eventId: item.eventId,
      bottom: row.getBoundingClientRect().bottom - scroll.getBoundingClientRect().top,
      until: performance.now() + HANDED_PLACE_MS,
    };
  }, []);
  // The live timeline takes the place of this one, so a message being
  // edited here would close with what was typed: it joins once the edit ends.
  const joinLiveAtEnd = useCallback(
    (scroll: HTMLElement) => {
      if (live || editId || !atMountedEnd(scroll, 2)) return false;
      // A link to a reply in a thread shows the reply where it was sent; the
      // live timeline keeps thread replies in their thread, so it would take
      // the reply away while it is on screen.
      const linked = itemsRef.current.find(
        (item) => item.kind === 'event' && item.eventId === focusedEventId
      );
      if (linked?.kind === 'event' && linked.threadRoot) {
        const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(linked.id)}"]`);
        const box = row?.getBoundingClientRect();
        const view = scroll.getBoundingClientRect();
        if (box && box.bottom > view.top && box.top < view.bottom) return false;
      }
      const highlighted = itemsRef.current.find(
        (item) => item.id === highlight?.id && item.kind === 'event'
      );
      onJump(undefined, {
        highlight:
          highlight && highlighted?.kind === 'event' && highlighted.eventId
            ? { eventId: highlighted.eventId, until: highlight.until }
            : undefined,
        newest: eventAnchorRef.current && place.roomBelow > 0 ? newestPlace(scroll) : undefined,
      });
      return true;
    },
    [live, editId, atMountedEnd, onJump, highlight, focusedEventId, newestPlace, place]
  );
  const editingRef = useRef(!!editId);
  useEffect(() => {
    const ended = editingRef.current && !editId;
    editingRef.current = !!editId;
    const scroll = scrollRef.current;
    if (ended && scroll && positionedRef.current) joinLiveAtEnd(scroll);
  }, [editId, joinLiveAtEnd]);

  const handleScroll = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || !positionedRef.current || place.late) return;
    // Rows that got shorter end before where the view was, and the browser itself
    // moved it to that end. WebKit tells this before the new size, with which the
    // held message goes back to its place (`restoreAfterResize`), if it is still there.
    const held = eventAnchorRef.current;
    const end = scroll.scrollHeight - scroll.clientHeight;
    const cutShort =
      !!held &&
      Math.abs(held.scrollTop) > end + 1 &&
      Math.abs(scroll.scrollTop) >= end - 1 &&
      performance.now() - scrollInputAtRef.current > SCROLL_INPUT_MS &&
      !!scroll.querySelector(`[data-item-id="${CSS.escape(held.id)}"]`);
    if (cutShort) return;
    // The page put the view here itself, or the browser cut it off at the end of
    // rows that got shorter. The rows can be laid out for yet another size by now,
    // which is told only after this (`restoreAfterResize`): the view goes back to
    // its place before a new one is noted, or that would be lost. Not once anything
    // has scrolled: the user, or an edit that is brought into view as it opens.
    const noted = anchorRef.current?.scrollTop;
    const notScrolled =
      noted !== undefined &&
      (Math.abs(scroll.scrollTop - noted) < 1 ||
        (Math.abs(noted) > end + 1 && Math.abs(scroll.scrollTop) >= end - 1));
    if (notScrolled && !held && !followingRef.current) restorePosition(true);
    place.trimRoom();
    if (joinLiveAtEnd(scroll)) return;
    if (eventAnchorRef.current?.scrollTop === scroll.scrollTop) {
      checkLoadOlder();
      return;
    }
    eventAnchorRef.current = undefined;
    if (live) {
      const pinned = pinnedRef.current;
      // Moved up from the bottom by the user, if only a little (to read a
      // line the bottom cuts off): the view stops following, and follows
      // again only once scrolled back to the very bottom.
      const isUp =
        performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS &&
        !!pinned &&
        scroll.scrollTop < pinned.top - 1;
      // Not by the user: as the wheel is turned down while the rows get
      // shorter, Firefox moves the view up by that once more.
      const shorter = shorterRef.current;
      const takenUp =
        isUp &&
        !place.fromBottom &&
        !!shorter &&
        wheeledDownRef.current &&
        followingRef.current &&
        performance.now() - shorter.at <= TAKEN_UP_MS &&
        Math.abs(pinned.top - scroll.scrollTop - shorter.by) <= 1 &&
        rangeRef.current.end === allRowsRef.current.length &&
        !atMountedEnd(scroll, 2);
      if (takenUp) shorterRef.current = undefined;
      const movedUp = isUp && !takenUp;
      // The bottom of the mounted rows is the newest message only when the
      // window reaches the newest loaded row.
      const atBottom =
        atMountedEnd(scroll, 2) ||
        (followingRef.current && !movedUp && atMountedEnd(scroll, BOTTOM_SLACK));
      // Off the bottom only because rows below grew (a preview, a decrypted
      // message) or the view changed its height (a phone's keyboard) since
      // the view was last at the bottom, before this scroll's event came. The
      // view stays at the bottom; it leaves it only when the user scrolls or
      // a jump moves it up.
      const scrolled = performance.now() - scrollInputAtRef.current <= SCROLL_INPUT_MS;
      const keptPlace = !!pinned && scroll.scrollTop >= pinned.top;
      const resized = !!pinned && scroll.clientHeight !== pinned.view;
      const grew = !!pinned && scroll.scrollHeight > pinned.height;
      const pushedOff =
        !atBottom &&
        followingRef.current &&
        rangeRef.current.end === allRowsRef.current.length &&
        (scrolled ? keptPlace && resized : resized || (keptPlace && grew));
      if (pushedOff || takenUp) {
        pinToBottom(scroll);
      } else if (!atBottom && !followingRef.current && atFormerEnd(scroll)) {
        setFollowingState(true);
        pinToBottom(scroll);
      } else if (atBottom !== followingRef.current) {
        setFollowingState(atBottom);
        // The height noted before is from when the view last followed.
        pinnedRef.current = undefined;
      }
      if (atBottom) notePinned(scroll);
    }
    recordAnchor();
    checkLoadOlder();
    scheduleMarkRead();
  }, [
    restorePosition,
    live,
    joinLiveAtEnd,
    atFormerEnd,
    atMountedEnd,
    recordAnchor,
    checkLoadOlder,
    setFollowingState,
    scheduleMarkRead,
    pinToBottom,
    notePinned,
    place,
  ]);

  /** The view keeps this row where it is now, until the user scrolls. */
  const holdAt = useCallback(
    (
      scroll: HTMLElement,
      element: HTMLElement,
      id: string,
      more: { words?: number; viewThen?: number }
    ) => {
      eventAnchorRef.current = {
        id,
        ...place.of(element),
        scrollTop: scroll.scrollTop,
        words: wordsIn(element),
        ...more,
      };
    },
    [place]
  );
  /**
   * Puts the newest message where the timeline this one takes over from had it.
   * Its end is what stays: whether it has its sender's name above it depends on
   * the message before it, which can be still to come.
   */
  const placeNewest = useCallback(
    (scroll: HTMLElement) => {
      const newest = liveHandoff?.newest;
      if (!newest || newest.until <= performance.now()) return false;
      const found = rowForEvent(itemsRef.current, allRowsRef.current, newest.eventId);
      const id = found?.exact ? found.row.item.id : undefined;
      const element =
        id && contentRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
      if (!element) return false;
      setFollowingState(false);
      place.putAt(element, newest.bottom - element.offsetHeight, Infinity, Infinity);
      holdAt(scroll, element, id, { viewThen: scroll.clientHeight });
      return true;
    },
    [liveHandoff, place, holdAt, setFollowingState]
  );

  // Keep the address pending until its row has a viewport to scroll in.
  const placeLinked = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || status !== 'ready' || !linkedId || linkedJump.target() !== linkedId)
      return false;
    if (!revealJump && placedLinkRef.current === linkedId) return false;
    if (!linkedRow) return false;

    const { row } = linkedRow;
    let { exact } = linkedRow;
    // A picture in a group is found in it.
    let { id } = row.images?.find((image) => image.eventId === linkedId) ?? row.item;
    const elementOf = (itemId: string) =>
      contentRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`);
    let element = elementOf(id);
    if (!element) {
      const index = allRows.indexOf(row);
      const { start, end } = rangeRef.current;
      if (index < start || index >= end) {
        showRowsAround(index);
        return true;
      }
      // Mounted, but its row shows nothing (a state event the parser hides):
      // the view goes to the nearest row that shows.
      for (let distance = 1; !element && distance < end - start; distance += 1) {
        const near = [allRows[index - distance], allRows[index + distance]].find(
          (candidate, side) =>
            candidate &&
            (side === 0 ? index - distance >= start : index + distance < end) &&
            !!elementOf(candidate.item.id)
        );
        if (near) {
          id = near.item.id;
          element = elementOf(id);
          exact = false;
        }
      }
      if (!element) return true;
    }
    const viewport = scroll.getBoundingClientRect();
    if (viewport.height === 0) return true;

    const box = element.getBoundingClientRect();
    // Where an update's reload found the user reading: the same place, unmarked.
    const carried = exact ? takeCarriedPosition(account, roomId, linkedId) : undefined;
    if (carried) exact = false;
    let top = exact ? Math.max(0, (viewport.height - box.height) / 2) : 0;
    let words = wordsIn(element);
    // Partly above the view, as the user left it, or within it. Its words go to
    // where they were, with its sender's name above them or not.
    if (carried) {
      top = carried.top;
      // An older version did not say: its place is of the row among the others.
      if (carried.words === undefined) words = undefined;
      else if (words !== undefined) top += carried.words - words;
      top = Math.min(Math.max(-box.height, top), viewport.height - 1);
    }
    place.halt();
    // The message can come before those around it: it goes to its place all the
    // same, and stays there as they come.
    const more = (side: boolean) => (side ? Infinity : 0);
    place.putAt(element, top, more(olderToCome), more(newerToCome));
    holdAt(scroll, element, id, { words });
    positionedRef.current = true;
    setPositioned(true);
    const atBottom = live && atMountedEnd(scroll, 2);
    setFollowingState(atBottom);
    if (atBottom) {
      eventAnchorRef.current = undefined;
      pinToBottom(scroll);
    }
    setHighlight(exact ? { id, until: performance.now() + JUMP_HIGHLIGHT_MS } : undefined);
    if (revealJump) setReveal(undefined);
    else placedLinkRef.current = linkedId;
    recordAnchor();
    return true;
  }, [
    status,
    linkedId,
    linkedJump,
    linkedRow,
    olderToCome,
    newerToCome,
    allRows,
    live,
    atMountedEnd,
    pinToBottom,
    revealJump,
    holdAt,
    recordAnchor,
    setFollowingState,
    showRowsAround,
    account,
    roomId,
    place,
  ]);

  // The window's edges: a placeholder above and below the mounted rows while
  // there is more there, loaded or not. One coming into view grows the window
  // that way and drops what is far past the other edge; at the end of what
  // is loaded, it asks for more. The view keeps its place by the anchor row
  // (`restorePosition`).
  const getScrollElement = useCallback(() => scrollRef.current, []);
  const getItemElement = useCallback((index: number) => {
    const row = allRowsRef.current[index];
    if (!row) return undefined;
    return (
      contentRef.current?.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(row.item.id)}"]`
      ) ?? undefined
    );
  }, []);
  // A window the user moved loads ahead as it nears the end of what is loaded
  // (the one a room opens with waits for the user to scroll, as before).
  const movedWindow = rowWindow?.params === params && !(live && following);
  useEffect(() => {
    if (!movedWindow || status !== 'ready' || !positionedRef.current) return;
    if (range.start <= PAGE_ROWS) loadOlder();
    if (allRows.length - range.end <= PAGE_ROWS) loadNewer();
  }, [movedWindow, status, range, allRows.length, loadOlder, loadNewer]);

  // Around an event, once it is placed, the window is what was loaded around
  // it: pages loaded later join only as the view nears them, and leave again.
  useEffect(() => {
    if (live || status !== 'ready' || !positionedRef.current) return;
    if (rowWindow?.params === params || allRows.length === 0) return;
    setRange({ start: 0, end: allRows.length });
  }, [live, status, rowWindow, params, allRows.length, setRange]);

  const { observeBackAnchor, observeFrontAnchor, check } = useVirtualPaginator({
    count: allRows.length,
    limit: PAGE_ROWS,
    range,
    onRangeChange: setRange,
    getScrollElement,
    getItemElement,
    onEnd: useCallback(
      (back: boolean) => {
        if (!positionedRef.current) return;
        if (back) loadOlder();
        else loadNewer();
      },
      [loadOlder, loadNewer]
    ),
    // Beside the place kept here, where that is not exact (WebKit on Linux).
    restoresScroll: !place.fromBottom && !takesRelativeMoves(),
    isLate: useCallback(() => place.late, [place]),
    isUnsure: useCallback(() => place.unsure, [place]),
  });
  useEffect(() => {
    place.onKnown = () => {
      handleScroll();
      check();
    };
  }, [place, handleScroll, check]);

  useInsertionEffect(() => {
    place.rowsBelow = allRows.length - range.end;
    place.brace();
  }, [place, rows, allRows.length, range.end]);

  const [painted, setPainted] = useState(false);
  useEffect(() => {
    // Without a connection nothing counts the room: the wait starts with it.
    if (!painted || counted || !synced || !syncCounting) return undefined;
    const timer = window.setTimeout(() => setCounted(true), COUNT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [painted, counted, synced, syncCounting]);
  const paintedRef = useRef(false);
  const paintFrameRef = useRef<number>(undefined);
  const onPaintedRef = useRef(onPainted);
  useLayoutEffect(() => {
    onPaintedRef.current = onPainted;
  }, [onPainted]);
  const exposePositionedTimeline = useCallback(() => {
    const scroll = scrollRef.current;
    // A ready snapshot can still contain only loading placeholders.
    if (!scroll?.querySelector(TIMELINE_CONTENT)) return;
    onReady();
    if (paintedRef.current || paintFrameRef.current !== undefined) return;
    const isExposed = () => {
      if (scroll.hasAttribute('data-timeline-loading')) return false;
      const rect = scroll.getBoundingClientRect();
      // The room may still be sliding in from behind mobile navigation.
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !scroll.contains(hit)) return false;
      return Array.from(scroll.querySelectorAll(TIMELINE_CONTENT)).some((element) => {
        const row = element.getBoundingClientRect();
        return row.height > 0 && row.bottom > rect.top && row.top < rect.bottom;
      });
    };
    // Two consecutive animation frames with the positioned timeline exposed
    // ensure its first visible paint happened before releasing read actions.
    let wasExposed = false;
    const afterPaint = () => {
      const exposed = isExposed();
      if (!wasExposed || !exposed) {
        wasExposed = exposed;
        paintFrameRef.current = requestAnimationFrame(afterPaint);
        return;
      }
      paintFrameRef.current = undefined;
      paintedRef.current = true;
      setPainted(true);
      onPaintedRef.current();
    };
    paintFrameRef.current = requestAnimationFrame(afterPaint);
  }, [onReady]);

  // What stands above and below the rows comes and goes without them, as an
  // answer that there is nothing older can come before the last messages.
  const showPlaceholders = status !== 'ready' || olderToCome;
  const showNewerPlaceholder = status === 'ready' && newerToCome;
  const showOlderFailed = showPlaceholders && status === 'ready' && backFailedFor === params;

  // After every change to what is rendered, put the view back where it was: at
  // once, as a click can come before the next frame and goes to what is there.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || status !== 'ready') return;
    if (placeLinked()) {
      if (positionedRef.current) exposePositionedTimeline();
      return;
    }
    if (!positionedRef.current && holdOpening) return;
    if (!positionedRef.current) {
      positionedRef.current = true;
      setPositioned(true);
      const divider = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
      if (!placeNewest(scroll)) pinToBottom(scroll);
      const carried = liveHandoff?.highlight;
      if (carried && carried.until > performance.now()) {
        const item = items.find(
          (entry) => entry.kind === 'event' && entry.eventId === carried.eventId
        );
        if (item) setHighlight({ id: item.id, until: carried.until });
      }
      if (divider && !liveHandoff) {
        // Open on the first unread message when it is above the view.
        const top = divider.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        if (top < 0) {
          scroll.scrollTop += top - 8;
          setFollowingState(false);
        }
      }
      // The line is owed while the read marker's message is not loaded yet
      // (a homeserver that gives little history at first): it opens there
      // once that comes, below.
      lineOwedRef.current =
        !divider &&
        !liveHandoff &&
        (markerPending || (!!visit.divider && visit.divider.beforeId === undefined))
          ? { at: performance.now(), waitingForMarker: markerPending }
          : undefined;
      recordAnchor();
    } else {
      restorePosition();
      if (joinLiveAtEnd(scroll)) return;
      recordAnchor();
    }
    exposePositionedTimeline();
  }, [
    items,
    pinToBottom,
    rows,
    status,
    placeLinked,
    restorePosition,
    recordAnchor,
    setFollowingState,
    exposePositionedTimeline,
    holdOpening,
    markerPending,
    joinLiveAtEnd,
    live,
    liveHandoff,
    placeNewest,
    visit,
    showPlaceholders,
    showNewerPlaceholder,
    showOlderFailed,
  ]);

  useLayoutEffect(() => {
    place.release();
    place.settle();
  }, [place, rows, allRows.length, range.end]);

  // The handoff captures only the already positioned viewport. Keyed
  // teardown cancels this room's listeners, timers and pending UI actions.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    return () => {
      if (paintFrameRef.current !== undefined) cancelAnimationFrame(paintFrameRef.current);
      paintFrameRef.current = undefined;
      if (scroll && paintedRef.current) onHold(scroll);
      paintedRef.current = false;
      onClosed();
    };
  }, [onClosed, onHold]);

  const restoreAfterResize = useCallback(() => {
    if (placeLinked() || !positionedRef.current) return;
    restorePosition(true);
    const scroll = scrollRef.current;
    if (scroll && joinLiveAtEnd(scroll)) return;
    recordAnchor();
    scheduleMarkRead();
  }, [placeLinked, restorePosition, joinLiveAtEnd, recordAnchor, scheduleMarkRead]);

  // Images, previews and the composer change heights without a render here.
  useEffect(() => {
    const content = contentRef.current;
    const scroll = scrollRef.current;
    if (!content || !scroll || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(restoreAfterResize);
    observer.observe(content);
    observer.observe(scroll);
    const input = roomInputRef.current;
    if (input) observer.observe(input);
    // Nothing is observed while the app is in the background, where a phone
    // opens and closes the keyboard: the view is back at the bottom before
    // the scroll that this caused is told.
    const onVisibility = () => {
      if (followingRef.current) restoreAfterResize();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [restoreAfterResize, roomInputRef]);

  // A room that does not fill the view, or was opened near its top, loads
  // more without waiting for a scroll: also once it is placed, which can be
  // after its rows came (`holdOpening`). And once the messages of a page are
  // here, though none of them may show.
  const oldestEvent = olderPage.edge;
  const newestEvent = live ? undefined : newerPage.edge;
  useEffect(() => {
    if (status !== 'ready') return;
    if (rows.length === 0) {
      // Nothing to show yet, as in a thread nobody has opened before, or
      // around an event among others that show nothing: what there is has
      // to be asked for, on both sides of the event.
      loadOlder();
      loadNewer();
      return;
    }
    checkLoadOlder();
  }, [
    status,
    rows.length,
    loadingBack,
    positioned,
    loadRetry,
    oldestEvent,
    newestEvent,
    checkLoadOlder,
    loadOlder,
    loadNewer,
  ]);

  const handleJumpToLatest = useCallback(() => {
    if (!live) {
      onJump(undefined);
      return;
    }
    const scroll = scrollRef.current;
    eventAnchorRef.current = undefined;
    // A "New Messages" line still to be placed no longer moves the view.
    lineOwedRef.current = undefined;
    setFollowingState(true);
    setHighlight(undefined);
    place.halt();
    if (scroll) pinToBottom(scroll);
    // The event the address named has been left behind: also when this live
    // timeline took over from one around it (`liveHandoff`), which kept the
    // address while it was only scrolled to the newest messages.
    if (eventId || liveHandoff) onJump(undefined);
  }, [live, onJump, setFollowingState, pinToBottom, eventId, liveHandoff, place]);

  // ---- reading

  const latestEventId = useMemo(() => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index];
      if (entry.kind === 'event' && entry.eventId) return entry.eventId;
    }
    return undefined;
  }, [items]);
  // v1.9.3's `roomHaveUnread`: the room shows as unread, or, muted, still
  // holds unread messages (a muted room is read as any other).
  const hasUnread = room.unread.dot || room.unread.messages > 0 || room.unread.markedUnread;
  const markedRef = useRef<string>(undefined);
  const hasUnreadRef = useRef(hasUnread);
  hasUnreadRef.current = hasUnread;
  const { provisional } = room.unread;
  // Until the room's count was known once, what it opens with is not decided,
  // and the room is not read (`counted`).
  const countedRef = useRef(counted);
  countedRef.current = counted;

  // Where reading stopped, when the room opens with unread messages and that
  // place is more than a screen above what is shown: the user is offered to
  // go there, and the room is not marked as read behind their back.
  const [unreadTarget, setUnreadTarget] = useState<string>();
  const unreadTargetRef = useRef<string>(undefined);
  unreadTargetRef.current = unreadTarget;
  // Whether it has been decided to make the offer or not. Until then the
  // room is not marked as read either.
  const [unreadLooked, setUnreadLooked] = useState(false);
  const unreadLookedRef = useRef(false);
  // The opening's line, placed once the history it goes in came: the room
  // opens on it as if it had been there, unless the user has scrolled since
  // or the room already settled what it offers. When placement itself
  // was pending, open at the settled line even if it is far above the
  // receipt. For older history loaded later, keep the usual distance limit.
  useLayoutEffect(() => {
    const owed = lineOwedRef.current;
    const scroll = scrollRef.current;
    if (!owed || !scroll || !visitDivider?.beforeId) return;
    if (scrollInputAtRef.current > owed.at || unreadLookedRef.current) {
      lineOwedRef.current = undefined;
      return;
    }
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (!line) return;
    lineOwedRef.current = undefined;
    const view = scroll.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    const top = box.top - view.top;
    if (top < 0 && (owed.waitingForMarker || box.bottom > view.top - view.height)) {
      scroll.scrollTop += top - 8;
      setFollowingState(false);
      recordAnchor();
    }
  }, [visitDivider, rows, setFollowingState, recordAnchor]);

  const { fullyReadEventId } = details;
  const fullyReadEventIdRef = useRef(fullyReadEventId);
  fullyReadEventIdRef.current = fullyReadEventId;
  // `lookAtNewest`, set below.
  const newestSeenRef = useRef<() => boolean>(() => false);
  /** Whether the row of an event is on screen, or less than a screen above. */
  const rowNear = useCallback((targetId: string): boolean => {
    const scroll = scrollRef.current;
    const item = itemsRef.current.find(
      (entry) => entry.kind === 'event' && entry.eventId === targetId
    );
    if (!scroll || !item) return false;
    const element = contentRef.current?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(item.id)}"]`
    );
    if (!element) return false;
    const view = scroll.getBoundingClientRect();
    return element.getBoundingClientRect().bottom > view.top - view.height;
  }, []);
  useEffect(() => {
    if (
      !painted ||
      focus.t !== 'live' ||
      status !== 'ready' ||
      !counted ||
      markerPending ||
      unreadLookedRef.current
    )
      return undefined;
    // The first snapshot can leave the marker just outside the loaded page.
    // Wait for the opening history changes to settle before looking for it.
    const timer = window.setTimeout(() => {
      unreadLookedRef.current = true;
      setUnreadLooked(true);
      if (!hasUnreadRef.current || !fullyReadEventId) return;
      if (dismissedUnread.get(dismissKey) === fullyReadEventId) return;
      // A room that shows its newest message, in a focused window, is read
      // (as in v1.9.3): there is nothing to offer then.
      if (newestSeenRef.current()) return;
      if (!rowNear(fullyReadEventId)) setUnreadTarget(fullyReadEventId);
    }, UNREAD_LOOK_DELAY);
    return () => window.clearTimeout(timer);
  }, [
    painted,
    focus,
    status,
    items.length,
    loadingBack,
    markerPending,
    fullyReadEventId,
    dismissKey,
    rowNear,
    counted,
  ]);
  const dismissUnreadTarget = useCallback(() => {
    if (!paintedRef.current) return;
    if (unreadTargetRef.current) dismissedUnread.set(dismissKey, unreadTargetRef.current);
    setUnreadTarget(undefined);
  }, [dismissKey]);
  // Scrolling up to the place by hand ends the offer as well.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !unreadTarget) return undefined;
    const onScroll = () => {
      if (rowNear(unreadTarget)) dismissUnreadTarget();
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => scroll.removeEventListener('scroll', onScroll);
  }, [unreadTarget, rowNear, dismissUnreadTarget]);

  // The read marker is above an event of the timeline.
  const markerBehindRef = useRef(false);
  markerBehindRef.current = useMemo(() => {
    const marker = readMarkerIndex(items);
    return marker >= 0 && items.slice(marker + 1).some((entry) => entry.kind === 'event');
  }, [items]);

  const latestEventIdRef = useRef(latestEventId);
  latestEventIdRef.current = latestEventId;

  // Messages from others that come while the user is not looking (the window
  // is in the background, or the view is away from the newest message) get
  // the line above the first of them, as in v1.9.3: when the visit has none,
  // or, in the background, when the room was read since it was taken.
  // Messages that come while the user looks at the room get no line.
  const newestItemRef = useRef<string>(undefined);
  useEffect(() => {
    if (!mainTimeline || visitDivider === undefined) return;
    let newest: TimelineItem | undefined;
    for (let index = items.length - 1; !newest && index >= 0; index -= 1) {
      if (items[index].kind === 'event') newest = items[index];
    }
    const before = newestItemRef.current;
    newestItemRef.current = newest?.id;
    if (!newest || before === undefined || before === newest.id) return;
    const inUse = document.visibilityState === 'visible' && document.hasFocus();
    if (inUse && followingRef.current) return;
    if (visitDivider !== null && (inUse || !visit.readSinceDivider)) return;
    const from = items.findIndex((entry) => entry.kind === 'event' && entry.id === before);
    // The newest item before is gone: the timeline was replaced, not added to.
    if (from < 0) return;
    const options = { showHidden, hideMembershipEvents, hideNickAvatarEvents };
    const first = items
      .slice(from + 1)
      .find(
        (entry) =>
          entry.kind === 'event' &&
          !entry.isOwn &&
          entry.body.t !== 'pollEnd' &&
          isShown(entry, options)
      );
    if (!first) return;
    const next = { beforeId: dividerKey(first) };
    // eslint-disable-next-line no-param-reassign
    visit.divider = next;
    // eslint-disable-next-line no-param-reassign
    visit.readSinceDivider = false;
    setVisitDivider(next);
  }, [
    mainTimeline,
    visitDivider,
    visit,
    items,
    showHidden,
    hideMembershipEvents,
    hideNickAvatarEvents,
  ]);
  /**
   * Whether the user sees the room's newest message now: the live timeline
   * is at its bottom, its newest row that shows anything is in view to its
   * end, nothing is over that row (a dialog, the image viewer, a sheet, the
   * phone's room list, the previous room's frame, a loading state), and the
   * window has focus and somebody at it. `covered` means only something over it is missing.
   */
  // What the last look missed, for the diagnostics.
  const unseenWhyRef = useRef('');
  const lookAtNewest = useCallback((): 'seen' | 'covered' | 'unseen' => {
    const unseen = (why: string) => {
      unseenWhyRef.current = why;
      return 'unseen' as const;
    };
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const all = allRowsRef.current;
    if (!scroll || !content || all.length === 0) return unseen('empty');
    if (rangeRef.current.end !== all.length) return unseen('scrolled');
    if (place.aboveEnd() >= BOTTOM_SLACK) {
      return unseen('scrolled');
    }
    // The newest row that shows anything: a row can render nothing (a call
    // membership refresh with hidden events shown, a change of pins that
    // changes nothing), and is then seen with the row before it.
    let element: HTMLElement | null = null;
    for (let index = all.length - 1; !element && index >= rangeRef.current.start; index -= 1) {
      const id = CSS.escape(all[index].item.id);
      element = content.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
      // Not rendered yet: what it shows is still to come.
      if (!element && !content.querySelector(`[data-empty-row="${id}"]`)) {
        return unseen('not-rendered');
      }
    }
    if (!element) return unseen('not-rendered');
    const view = scroll.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!rowEndInView(box, view.top, view.bottom)) return unseen('out-of-view');
    if (scroll.hasAttribute('data-timeline-loading')) return 'covered';
    const shown = coverProbes(box, view).some(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && (scroll.contains(hit) || !!hit.closest('[data-timeline-float]'));
    });
    if (!shown) return 'covered';
    if (!document.hasFocus() || document.visibilityState !== 'visible') return unseen('no-focus');
    // A window left in focus with nobody at it reads nothing: the user's
    // other devices go on telling of what comes.
    if (!userAtWindow()) return unseen('away');
    return 'seen';
  }, [place]);
  newestSeenRef.current = () => lookAtNewest() === 'seen';

  // Whether this view of the room is still up.
  const viewUpRef = useRef(true);

  // For the diagnostics: what the newest row is, and the room's count.
  const unreadRef = useRef(room.unread);
  unreadRef.current = room.unread;
  const newestKind = useCallback(() => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && entry.eventId) return entry.body.t;
    }
    return undefined;
  }, []);
  // An unread room whose newest message is not read is noted once for each
  // message and reason.
  const heldNoteRef = useRef<string>(undefined);
  const noteHeld = useCallback(
    (why: string) => {
      const newest = latestEventIdRef.current;
      if (!hasUnreadRef.current || markedRef.current === newest) return;
      const note = `${newest} ${why}`;
      if (heldNoteRef.current === note) return;
      heldNoteRef.current = note;
      diagnostics.readHeld(params.roomId, why, newestKind());
    },
    [params, newestKind]
  );

  // Reads up to a message that was seen. It counts as read, and the offer
  // goes, only once the read went through.
  const sendReadRef = useRef<(read: TimedRead) => Promise<unknown> | undefined>(undefined);
  sendReadRef.current = (read) => {
    // A retry or queued read can outlive the snapshot that scheduled it.
    if (markerPendingRef.current) return undefined;
    const answer = command(
      'timeline.markRead',
      withRead({ ...params, private: hideActivity }, read)
    );
    diagnostics.read('seen', params.roomId, newestKind(), () => unreadRef.current, answer);
    return answer;
  };
  const readDoneRef = useRef<(read: SeenRead, last: boolean) => void>(undefined);
  readDoneRef.current = (read, last) => {
    markedRef.current = read.eventId;
    // eslint-disable-next-line no-param-reassign
    if (!inThread && read.eventId === latestEventIdRef.current) visit.readSinceDivider = true;
    if (read.offered && unreadTargetRef.current) setUnreadTarget(undefined);
    // A newer message came while this read was on its way.
    if (last && viewUpRef.current && latestEventIdRef.current !== read.eventId) {
      markReadCheckRef.current();
    }
  };
  const [seenReads] = useState(
    () =>
      new SeenReads(
        (read) => sendReadRef.current?.(read),
        (read, last) => readDoneRef.current?.(read, last)
      )
  );
  useLayoutEffect(() => {
    viewUpRef.current = true;
    seenReads.setOpen(true);
    return () => {
      viewUpRef.current = false;
      seenReads.setOpen(false);
    };
  }, [seenReads]);
  const ownReadsRef = useRef<OwnReads>(undefined);
  ownReadsRef.current ??= new OwnReads((own, at) =>
    seenReads.see({ eventId: own, offered: false }, at)
  );
  // Leaving the room, or the app, the user's own messages are read too.
  useEffect(() => {
    const ownReads = ownReadsRef.current;
    const onLeave = () => ownReads?.flush();
    const onHidden = () => {
      if (document.visibilityState === 'hidden') onLeave();
    };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onLeave);
      onLeave();
    };
  }, []);

  // The room is read, without the user asking, only when its newest message
  // is seen (`lookAtNewest`), and still is a frame later: it was painted.
  const markSeen = useCallback(() => {
    if (!latestEventId) return;
    // Its newest message seen, the room is read, also with Jump to Unread
    // offered (it opened at the bottom before its read marker was known, or
    // the marker is further back than what is loaded): the offer goes with
    // the read, as in v1.9.3.
    const offered = !inThread && !!unreadTargetRef.current;
    if (inThread) {
      // A thread is read as soon as it shows, and again with every reply
      // that comes while it is followed: its own receipt, whatever the
      // room's count says. The backend picks the reply the receipt is for:
      // the newest up to the one seen that is not the root or removed.
      if (markedRef.current === latestEventId) return;
    } else {
      if (markerPendingRef.current) {
        noteHeld('opening');
        return;
      }
      if (!countedRef.current) {
        noteHeld('count');
        return;
      }
      if (focus.t === 'live' && hasUnreadRef.current && !unreadLookedRef.current) {
        noteHeld('opening');
        return;
      }
      // The room's count can say read while its read marker, which places
      // the "New Messages" line and where the room opens, is still behind:
      // another client sent only a receipt, or the user's own message came
      // last. Seen to the end, the marker comes along.
      // From what the page knows, not only from a marker row: the room's
      // read marker is not on its newest event (or there is none), also when
      // the marker's event is further back than what is loaded, or one the
      // timeline does not show.
      const behind = markerBehindRef.current || fullyReadEventIdRef.current !== latestEventId;
      // Once in each visit the room is read even when nothing says it is
      // behind (as v1.9.3 read it at the bottom): its read marker can be on
      // an event this device does not hold, which the page cannot compare.
      // The backend writes nothing when neither the receipt nor the marker
      // would move.
      if (markedRef.current === latestEventId && !hasUnreadRef.current && !behind) return;
    }
    if (
      !inThread &&
      !offered &&
      !hasUnreadRef.current &&
      document.hasFocus() &&
      onlyOwnSince(
        itemsRef.current,
        (id) => id === markedRef.current || id === fullyReadEventIdRef.current
      )
    ) {
      ownReadsRef.current?.wait(latestEventId);
      return;
    }
    // The event seen is named: the backend reads up to it, not up to
    // whatever came in since.
    ownReadsRef.current?.covered();
    seenReads.see({ eventId: latestEventId, offered });
  }, [inThread, focus, latestEventId, noteHeld, seenReads]);

  // While something stays over the timeline, it is looked at again less and
  // less often (up to every few seconds), and at once when a dialog, menu or
  // viewer above it closes.
  const lookFrameRef = useRef<number>(undefined);
  const coveredRef = useRef<{ timer?: number; delay: number }>({ delay: COVERED_LOOK_MS });
  const tryMarkAsRead = useCallback(() => {
    if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
    lookFrameRef.current = undefined;
    const covered = coveredRef.current;
    window.clearTimeout(covered.timer);
    covered.timer = undefined;
    if (!paintedRef.current || !live || !latestEventId) return;
    const lookAgainIfCovered = (look: 'seen' | 'covered' | 'unseen') => {
      if (look !== 'seen') noteHeld(look === 'covered' ? look : unseenWhyRef.current);
      if (look !== 'covered') {
        covered.delay = COVERED_LOOK_MS;
        return;
      }
      const waiting = inThread
        ? markedRef.current !== latestEventIdRef.current
        : hasUnreadRef.current || markerBehindRef.current;
      if (!waiting) return;
      covered.timer = window.setTimeout(() => markReadCheckRef.current(), covered.delay);
      covered.delay = Math.min(covered.delay * 2, COVERED_LOOK_MAX_MS);
    };
    const newest = latestEventId;
    lookFrameRef.current = requestAnimationFrame(() => {
      const first = lookAtNewest();
      if (first !== 'seen') {
        lookFrameRef.current = undefined;
        lookAgainIfCovered(first);
        return;
      }
      lookFrameRef.current = requestAnimationFrame(() => {
        lookFrameRef.current = undefined;
        if (!paintedRef.current) return;
        const second = lookAtNewest();
        lookAgainIfCovered(second);
        if (second !== 'seen') return;
        // A newer row came between the looks: look at that one.
        if (latestEventIdRef.current !== newest) markReadCheckRef.current();
        else markSeen();
      });
    });
  }, [live, inThread, latestEventId, lookAtNewest, markSeen, noteHeld]);
  useLayoutEffect(() => {
    const covered = coveredRef.current;
    const portal = document.getElementById('portalContainer');
    const observer = new MutationObserver(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    if (portal) observer.observe(portal, { childList: true });
    const stopCover = onPageCover(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    return () => {
      observer.disconnect();
      stopCover();
      if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
      lookFrameRef.current = undefined;
      window.clearTimeout(covered.timer);
    };
  }, []);
  markReadCheckRef.current = tryMarkAsRead;
  useEffect(() => onUserReturn(() => markReadCheckRef.current()), []);

  // When the room came on screen.
  const openedAtRef = useRef<number>(undefined);
  useEffect(() => {
    if (!painted || status !== 'ready') return undefined;
    // Give the view a moment: opening a room and leaving at once reads
    // nothing. From then on what comes in view is read at once, so that the
    // user's other devices do not tell of it. A thread is read at once.
    openedAtRef.current ??= performance.now();
    const left = inThread ? 0 : openedAtRef.current + OPENING_READ_MS - performance.now();
    const timer = window.setTimeout(tryMarkAsRead, Math.max(0, left));
    // Looked at again once the view has settled, if that came too early.
    const again = window.setTimeout(() => {
      if (markedRef.current !== latestEventIdRef.current) tryMarkAsRead();
    }, Math.max(0, left) + OPENING_READ_MS);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(again);
    };
  }, [
    painted,
    status,
    inThread,
    tryMarkAsRead,
    following,
    // What is mounted changed: the newest row may have come into view.
    rows,
    hasUnread,
    counted,
    unreadTarget,
    unreadLooked,
    // Placement can settle on the same ID as the provisional receipt.
    markerPending,
    fullyReadEventId,
  ]);

  // The offer goes once the room is read: refused, the room stays unread and
  // the offer stays, to be pressed again.
  // The line goes once the room is read, as in v1.9.3, but never from under
  // the user's eyes: once it has been on screen in a window in use and the
  // user has gone past it (it is above the view), or at once when they mark
  // the room as read (Mark as Read, Escape).
  const dismissDivider = useCallback(
    (acted?: { line: DividerBoundary | null | undefined; offer?: string }) => {
      // The Jump to Unread offer there was when the user asked goes too.
      if (acted?.offer && unreadTargetRef.current === acted.offer) dismissUnreadTarget();
      if (!mainTimeline || visit.divider === null) return;
      if (acted && !sameDivider(visit.divider, acted.line)) return;
      // eslint-disable-next-line no-param-reassign
      visit.divider = null;
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      setVisitDivider(null);
    },
    [mainTimeline, visit, dismissUnreadTarget]
  );
  // The offer on screen, for a read the room view asks for (Escape).
  useLayoutEffect(() => {
    if (!mainTimeline) return undefined;
    // eslint-disable-next-line no-param-reassign
    visit.offer = unreadTarget;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.offer === unreadTarget) visit.offer = undefined;
    };
  }, [mainTimeline, visit, unreadTarget]);
  useLayoutEffect(() => {
    // eslint-disable-next-line no-param-reassign
    visit.dismiss = dismissDivider;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.dismiss === dismissDivider) visit.dismiss = undefined;
    };
  }, [visit, dismissDivider]);
  // A read from anywhere (another device too) lets messages that come while
  // the user is away place a line of their own, and clears any stale offer.
  const wasUnreadRef = useRef(hasUnread);
  useEffect(() => {
    if (wasUnreadRef.current && !hasUnread && !provisional) {
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      if (unreadTargetRef.current) dismissUnreadTarget();
    }
    wasUnreadRef.current = hasUnread;
  }, [hasUnread, provisional, visit, dismissUnreadTarget]);
  const dividerSeenRef = useRef(false);
  useEffect(() => {
    dividerSeenRef.current = false;
  }, [visitDivider]);
  const checkDividerPassed = useCallback(() => {
    const scroll = scrollRef.current;
    if (!mainTimeline || !scroll || !visitDivider || visitDivider.beforeId === undefined) return;
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (line) {
      const view = scroll.getBoundingClientRect();
      const box = line.getBoundingClientRect();
      if (box.bottom > view.top && box.top < view.bottom) {
        if (document.hasFocus() && document.visibilityState === 'visible') {
          dividerSeenRef.current = true;
        }
        return;
      }
      // Below the view: the user has not come to it.
      if (box.top >= view.bottom) return;
    } else {
      // Not mounted: gone past when its row is above the rows mounted.
      const index = allRowsRef.current.findIndex((row) => row.newDivider);
      if (index < 0 || index >= rangeRef.current.start) return;
    }
    if (dividerSeenRef.current && !hasUnreadRef.current) dismissDivider();
  }, [mainTimeline, visitDivider, dismissDivider]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !visitDivider?.beforeId) return undefined;
    let frame = requestAnimationFrame(checkDividerPassed);
    const onChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(checkDividerPassed);
    };
    scroll.addEventListener('scroll', onChange, { passive: true });
    window.addEventListener('focus', onChange);
    document.addEventListener('visibilitychange', onChange);
    return () => {
      cancelAnimationFrame(frame);
      scroll.removeEventListener('scroll', onChange);
      window.removeEventListener('focus', onChange);
      document.removeEventListener('visibilitychange', onChange);
    };
  }, [visitDivider, checkDividerPassed, rows, hasUnread]);

  const reportReadFailure = useContext(ReadFailuresContext);
  const handleMarkAsRead = () => {
    if (!paintedRef.current) return;
    const offer = unreadTargetRef.current;
    const acted = { line: visit.divider };
    const mark = () => {
      // Not asked again by itself (see `useMarkAsRead`).
      const answer = command('timeline.markRead', { ...params, private: hideActivity });
      diagnostics.read('asked', roomId, newestKind(), () => unreadRef.current, answer);
      answer
        .then(() => {
          reportReadFailure(roomSetKey([roomId]), undefined);
          dismissDivider(acted);
          if (unreadTargetRef.current === offer) dismissUnreadTarget();
        })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to mark the room as read:', error);
          if (wasCancelled(error)) return;
          reportReadFailure(roomSetKey([roomId]), {
            message: markAsReadFailure(1, 1),
            retry: mark,
          });
        });
    };
    mark();
  };

  useDocumentFocusChange(
    useCallback(
      (inFocus) => {
        if (inFocus) tryMarkAsRead();
        else ownReadsRef.current?.flush();
      },
      [tryMarkAsRead]
    )
  );

  // ---- acting on messages

  const findItem = useCallback((predicate: (item: EventItem) => boolean): EventItem | undefined => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && predicate(entry)) return entry;
    }
    return undefined;
  }, []);

  // Editing the newest own message with the up arrow.
  const currentItems = useCallback(() => itemsRef.current, []);
  const openedItselfRef = useRef(false);
  const handleEditNewest = useCallback(
    (item: EventItem) => {
      if (focusOpenEdit()) return;
      openedItselfRef.current = false;
      onEdit(item);
    },
    [onEdit]
  );
  useEditNewestOnUp(editor, currentItems, handleEditNewest);

  // A thread has no timeline around an event: an event it has not loaded is
  // looked for further back in it, page by page, as v1.9.3 loaded the
  // thread around it. One the thread does not hold is shown in the room.
  const manualSeekJump = manualSeek?.route === eventId ? manualSeek?.jump : undefined;
  const seekJump = manualSeekJump ?? (inThread && !linkedRow ? routeJump : undefined);
  const seekId = seekJump?.target();
  useEffect(() => {
    if (!seekId || seekJump?.target() !== seekId || status !== 'ready') return undefined;
    const target = findItem((item) => item.eventId === seekId);
    if (target) {
      setManualSeek(undefined);
      if (manualSeekJump) setReveal(manualSeek);
      return undefined;
    }
    if (atStart) {
      // A thread knows its start from what loading older events answered,
      // which can come before those events do. Its root comes with its
      // oldest replies, so once the root is there the thread does not hold
      // the event. Until then each event that arrives looks again, and the
      // jump waits a while in case the root never shows.
      const root = focus.t === 'thread' ? focus.rootId : undefined;
      const toRoom = () =>
        onceStaying(scrollRef.current, () => {
          setManualSeek(undefined);
          onJump(seekId);
        });
      if (!root || findItem((item) => item.eventId === root)) return toRoom();
      let forget: (() => void) | undefined;
      const timer = window.setTimeout(() => {
        if (seekJump.target() === seekId) forget = toRoom();
      }, SEEK_SETTLE_MS);
      return () => {
        window.clearTimeout(timer);
        forget?.();
      };
    }
    // Whoever waits for it is like one who scrolls there: one page ahead.
    if (!loadingBack && !isOlderAwaited(Infinity)) loadOlder(true);
    return undefined;
  }, [
    loadRetry,
    seekId,
    seekJump,
    status,
    items,
    atStart,
    loadingBack,
    focus,
    findItem,
    manualSeek,
    manualSeekJump,
    loadOlder,
    isOlderAwaited,
    onJump,
  ]);

  /** Shows an event: where it stands if it is loaded, around it otherwise. */
  const showEvent = useCallback(
    (targetId: string) => {
      const target = findItem((item) => item.eventId === targetId);
      const request = { route: eventId, jump: timelineJump(targetId) };
      if (!target) {
        // Not among the loaded events: further back in the thread, or the
        // timeline around it.
        if (inThread) setManualSeek(request);
        else onJump(targetId);
        return;
      }
      setReveal(request);
    },
    [eventId, findItem, inThread, onJump]
  );

  const handleOpenReply: MouseEventHandler = useCallback(
    (evt) => {
      const targetId = evt.currentTarget.getAttribute('data-event-id');
      if (targetId) showEvent(targetId);
    },
    [showEvent]
  );

  // Pins and unpins name the messages they were about; a click shows one.
  const parseState = useMemo(
    () =>
      makeStateEventParser({
        memberName: sayName,
        roomName: (id) => rooms.get(id)?.name,
        powerName: (power) => getPowerLevelTag(powerTags, power).name,
        renderEvents: (eventIds) => (
          <EventPreviewList roomId={roomId} eventIds={eventIds} onClick={handleOpenReply} />
        ),
      }),
    [sayName, rooms, powerTags, roomId, handleOpenReply]
  );

  const handleJumpToUnread = () => {
    if (!paintedRef.current) return;
    const target = unreadTarget;
    dismissUnreadTarget();
    if (target) showEvent(target);
  };

  const handleUserClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) return;
      openPersonCard(roomId, userId, evt.currentTarget.getBoundingClientRect());
    },
    [roomId, openPersonCard]
  );

  const handleUsernameClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      // Not into an edit being saved.
      if (!userId || isEditorLocked(editor)) return;
      const name = nameOf(userId);
      editor.insertNode(
        createMentionElement(userId, name.startsWith('@') ? name : `@${name}`, userId === account)
      );
      ReactEditor.focus(editor);
      moveCursor(editor);
    },
    [account, nameOf, editor]
  );

  // As in v1.9.3, a reply goes into the thread of the message it answers, or,
  // with `startThread` ("Reply in thread"), into the thread that starts at it.
  const handleReply = useCallback(
    (item: EventItem, startThread?: boolean) => {
      if (editId && mobileOrTablet()) return;
      const reply = replyDraftOf(item, startThread);
      if (!reply) return;
      setReplyDraft(reply);
      setTimeout(() => ReactEditor.focus(editor), 100);
    },
    [setReplyDraft, editor, editId]
  );

  const offersReply = canMessage && !room.tombstoned && !(editId && mobileOrTablet());

  const handleReactionToggle = useCallback(
    (itemId: string, key: string, shortcode?: string, source?: 'join') => {
      // Joining a reaction someone else gave counts for less among the emoji
      // the user uses most than choosing one.
      const join = source === 'join' || undefined;
      const given = findItem((item) => item.id === itemId)
        ?.reactions.find((reaction) => reaction.key === key)
        ?.senders.some(({ userId }) => userId === account);
      command('timeline.react', { ...params, itemId, key, shortcode, join }).catch((error) => {
        if (wasCancelled(error)) return;
        console.error('[RoomTimeline] Failed to react:', error);
        const what = given ? 'Couldn’t remove your reaction' : 'Your reaction was not sent';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, params, findItem, account, pushNotice]
  );

  const handleEdit = useCallback(
    (item?: EventItem) => {
      openedItselfRef.current = false;
      onEdit(item);
      if (!item) ReactEditor.focus(editor);
    },
    [editor, onEdit]
  );

  const pinnedIds = details.pinnedEventIds;
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const handlePinToggle = useCallback(
    (targetId: string) => {
      const pin = !pinnedIds.includes(targetId);
      command('room.setPinned', { roomId, eventId: targetId, pinned: pin }).catch((error) => {
        console.error('[RoomTimeline] Failed to change the pinned messages:', error);
        if (wasCancelled(error)) return;
        const what = pin ? 'The message was not pinned' : 'The message was not unpinned';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, roomId, pinnedIds, pushNotice]
  );

  // The message being edited comes into view, its rows mounted first if the
  // window was elsewhere.
  const editShownRef = useRef<string>(undefined);
  const quietEditRef = useRef<string>(undefined);
  useEffect(() => {
    if (!editId) {
      editShownRef.current = undefined;
      return;
    }
    if (editShownRef.current === editId) return;
    const element = contentRef.current?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(editId)}"]`
    );
    // One opened again in a view that shows another event is not gone to.
    if (quietEditRef.current === editId) {
      editShownRef.current = editId;
      return;
    }
    if (element) {
      editShownRef.current = editId;
      element.scrollIntoView({ block: 'nearest' });
      return;
    }
    const index = allRows.findIndex(
      (row) => row.item.id === editId || !!row.images?.some((image) => image.id === editId)
    );
    if (index < 0) {
      editShownRef.current = editId;
      return;
    }
    showRowsAround(index);
  }, [editId, rows, allRows, showRowsAround]);

  // An edit left open. It opens by itself only as its view is first drawn,
  // before a key can reach the page, and not if anything was written there
  // meanwhile. Otherwise it waits, and a line at the message box offers to go
  // on with it: no letter changes the message it goes to between two others.
  const store = useStore();
  const editDraftsAtom = roomIdToEditDraftsAtomFamily(viewDraftKey);
  const editDrafts = useAtomValue(editDraftsAtom);
  const hasMessageBox = canMessage && !room.tombstoned;
  /** The edit that was open ended with its message, and the user has not been told. */
  const deletedUntoldRef = useRef(false);
  const drawnRef = useRef<{ params: typeof params; eventId?: string }>(undefined);
  const [editWaits, setEditWaits] = useState(false);
  const openKeptEdit = useCallback(
    (kept: IEditDraft, item: EventItem, byItself: boolean) => {
      renameEdit(store, viewDraftKey, kept, item);
      if (kept.before !== editedTextOf(item)) {
        pushNotice(CHANGED_MEANWHILE);
      }
      quietEditRef.current = byItself && eventId ? item.id : undefined;
      openedItselfRef.current = byItself;
      onEdit(item, byItself);
    },
    [store, viewDraftKey, eventId, onEdit, pushNotice]
  );
  /** The edit cannot go on: its words are the user's to use otherwise. */
  const giveUpEdit = useCallback(
    (kept: IEditDraft, why: string, noticeStatus?: NoticeStatus) => {
      forgetEdit(store, viewDraftKey, kept);
      const textAtom = roomIdToMsgDraftAtomFamily(viewDraftKey);
      let told = why;
      if (wordsToMessageBox(store, textAtom, editor, kept.text)) {
        told += hasMessageBox
          ? ' Your text is now in the message box.'
          : ' Your text is in your draft.';
      }
      pushNotice(told, noticeStatus);
    },
    [store, viewDraftKey, editor, hasMessageBox, pushNotice]
  );
  useLayoutEffect(() => {
    if (status !== 'ready') return;
    // Another address closes the edit, also where the messages stay the same.
    const drawn = drawnRef.current;
    const firstDrawn = drawn?.params !== params || drawn.eventId !== eventId;
    drawnRef.current = { params, eventId };
    setEditWaits(false);
    // The editor of the view before this one has kept its words just now.
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (editId || !keptEdit) return;
    const giveUp = (why: string) => giveUpEdit(keptEdit, why);
    // The line is there unless the edit opens.
    setEditWaits(true);
    const asked =
      !!keptEdit.eventId &&
      visit.soughtEdit === keptEdit.eventId &&
      (inThread || focusedEventId === keptEdit.eventId);
    const written = writtenSinceOpened(editor);
    const item = messageOfEdit(keptEdit, items);
    if (!item) {
      if (!inThread && !eventId && (!keptEdit.eventId || focusedEventId === keptEdit.eventId)) {
        giveUp('You can’t edit this message anymore.');
      }
      return;
    }
    if (item.body.t === 'redacted') {
      deletedUntoldRef.current = false;
      giveUp('The message was deleted.');
      return;
    }
    // On a phone the message box is where a message is edited.
    if (!canEditMessage(item) || (mobileOrTablet() && !hasMessageBox)) {
      giveUp('You can’t edit this message anymore.');
      return;
    }
    // The message says it already: saved in another way meanwhile.
    if (!changesMessage(account, item, keptEdit.text, isMarkdown)) {
      forgetEdit(store, viewDraftKey, keptEdit);
      return;
    }
    if (asked) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = undefined;
      // Written since it was asked for: the box keeps the keys.
      if (!written) openKeptEdit(keptEdit, item, false);
      else if (!mobileOrTablet()) openKeptEdit(keptEdit, item, true);
      return;
    }
    const inUse = written || (mobileOrTablet() && (messageBoxHasFocus() || overlayOpen()));
    // Without a message box there is nothing else to write in, and no line.
    if (!hasMessageBox || (firstDrawn && !inUse)) openKeptEdit(keptEdit, item, true);
  }, [
    account,
    editId,
    editor,
    eventId,
    focusedEventId,
    hasMessageBox,
    inThread,
    isMarkdown,
    items,
    editDrafts,
    editDraftsAtom,
    giveUpEdit,
    openKeptEdit,
    params,
    status,
    store,
    viewDraftKey,
    visit,
  ]);
  useLayoutEffect(() => {
    onEditWaits(editWaits && !editId ? viewDraftKey : undefined);
    return () => onEditWaits(undefined);
  }, [editId, editWaits, viewDraftKey, onEditWaits]);
  const continueEdit = useCallback(() => {
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (!keptEdit) return;
    const item = messageOfEdit(keptEdit, itemsRef.current);
    if (item) {
      openKeptEdit(keptEdit, item, false);
    } else if (keptEdit.eventId) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = keptEdit.eventId;
      messageBoxOpened(editor);
      showEvent(keptEdit.eventId);
    }
  }, [editDraftsAtom, editor, openKeptEdit, showEvent, store, visit]);
  useImperativeHandle(
    ref,
    () => ({ restoreAfterResize, showSent: handleJumpToLatest, continueEdit }),
    [restoreAfterResize, handleJumpToLatest, continueEdit]
  );

  // An update's reload opens the room where the user was reading, unless
  // that is the newest messages, where it opens anyway.
  useEffect(
    () =>
      onUpdateReload(() => {
        const anchor = anchorRef.current;
        if (inThread || eventId || followingRef.current || !anchor) return undefined;
        const item = itemsRef.current.find((entry) => entry.id === anchor.id);
        if (item?.kind !== 'event' || !item.eventId) return undefined;
        const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(anchor.id)}"]`);
        const words = row ? wordsIn(row) : undefined;
        return { position: { account, roomId, eventId: item.eventId, top: anchor.top, words } };
      }),
    [account, roomId, inThread, eventId]
  );

  // A message deleted while it is being edited can no longer be changed: the
  // edit ends, and the user is told why: above, if there are words to keep.
  // The message is followed by its event ID too: the timeline may give the
  // removed message a new item.
  const editEventIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!editId) {
      editEventIdRef.current = undefined;
      if (deletedUntoldRef.current) pushNotice('The message was deleted.');
      deletedUntoldRef.current = false;
      return;
    }
    const byId = items.find((entry) => entry.kind === 'event' && entry.id === editId);
    if (byId?.kind === 'event' && byId.eventId) editEventIdRef.current = byId.eventId;
    const editEventId = editEventIdRef.current;
    const edited =
      byId ??
      (editEventId
        ? items.find((entry) => entry.kind === 'event' && entry.eventId === editEventId)
        : undefined);
    if (edited?.kind !== 'event') return;
    if (edited.body.t !== 'redacted') {
      onEditedItem(edited);
      return;
    }
    deletedUntoldRef.current = true;
    onEdit(undefined);
  }, [editId, items, onEdit, onEditedItem, pushNotice]);

  useLayoutEffect(() => {
    // Not after the user has scrolled on.
    if (!onLinkedRead || !eventId || routeJump.target() !== eventId) return;
    const linked = findItem((item) => item.eventId === eventId);
    if (linked) onLinkedRead(linked);
  }, [onLinkedRead, eventId, items, findItem, routeJump]);

  // If the live page cannot reach the address, ask for a focused timeline.
  useEffect(() => {
    if (!eventId || !live || inThread || status !== 'ready' || loadingBack) return;
    // A jump the user canceled by scrolling is not taken up again.
    if (routeJump.target() !== eventId) return;
    if (placedLinkRef.current !== eventId && !findItem((item) => item.eventId === eventId)) {
      onJump(eventId);
    }
  }, [eventId, live, inThread, status, loadingBack, items, findItem, onJump, routeJump]);

  // A timeline around an event that cannot be had (the event is gone, or
  // out of reach) gives way to the live one, and the user is told.
  const streamError = useStreamError('timeline', params, account);
  useEffect(() => {
    if (live || status !== 'ended') return undefined;
    return onceStaying(scrollRef.current, () => {
      if (streamError && !wasCancelled(streamError)) {
        const lost = store.get(editDraftsAtom).find((kept) => kept.eventId === focusedEventId);
        if (lost && isGone(streamError)) {
          giveUpEdit(lost, 'The original message is no longer available.', 'error');
        } else pushNotice(unreachableText(streamError), 'error');
      }
      onJump(undefined);
    });
  }, [
    live,
    status,
    streamError,
    onJump,
    pushNotice,
    editDraftsAtom,
    focusedEventId,
    giveUpEdit,
    store,
  ]);

  // A thread that cannot be opened is tried again by itself: told of once.
  const toldThreadRef = useRef<typeof params>(undefined);
  useEffect(() => {
    if (!inThread || status !== 'ended' || toldThreadRef.current === params) return;
    if (!streamError || wasCancelled(streamError)) return;
    toldThreadRef.current = params;
    pushNotice(failureText('The thread could not be opened', streamError), 'error');
  }, [inThread, status, streamError, params, pushNotice]);

  const mayEditTakeFocus = useCallback(() => !openedItselfRef.current, []);

  // ---- rendering

  const ctx = useMemo<TimelineRowContext>(
    () => ({
      account,
      roomId,
      focus,
      showHidden,
      messageSpacing,
      messageLayout,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      hideActivity,
      showDeveloperTools,
      mediaAutoLoad,
      showUrlPreview,
      htmlReactParserOptions,
      linkifyOpts,
      senderLook,
      hour24Clock,
      dateFormatString,
      nameOf,
      nameShared,
      sayName,
      parseState,
      onUserClick: handleUserClick,
      onUsernameClick: handleUsernameClick,
      onReply: handleReply,
      offersReply,
      onReactionToggle: handleReactionToggle,
      onEdit: handleEdit,
      mayEditTakeFocus,
      onPinToggle: handlePinToggle,
      // A thread has no threads of its own.
      onOpenThread: inThread ? undefined : onOpenThread,
      onOpenReply: handleOpenReply,
      onToggleHiddenContent: handleHiddenContentToggle,
      onImageViewerRequest: imageViewer.open,
      thumbnailPreference,
      wrapImageGroups,
    }),
    [
      roomId,
      focus,
      showHidden,
      messageSpacing,
      messageLayout,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      hideActivity,
      showDeveloperTools,
      mediaAutoLoad,
      showUrlPreview,
      htmlReactParserOptions,
      linkifyOpts,
      senderLook,
      hour24Clock,
      dateFormatString,
      nameOf,
      nameShared,
      sayName,
      parseState,
      handleUserClick,
      handleUsernameClick,
      handleReply,
      offersReply,
      handleReactionToggle,
      handleEdit,
      mayEditTakeFocus,
      handlePinToggle,
      inThread,
      onOpenThread,
      handleOpenReply,
      handleHiddenContentToggle,
      account,
      imageViewer.open,
      thumbnailPreference,
      wrapImageGroups,
    ]
  );

  const eventErrorInset = messageLayout === 'compact' ? config.space.S400 : toRem(64);

  const renderGap = (gapId: string) => (
    <TimelineGap
      key={`gap:${gapId}`}
      gapId={gapId}
      failed={gapFailed.has(gapId)}
      loading={gapLoading.has(gapId)}
      space={messageSpacing}
      observer={gapObserverRef}
      onLoad={retryGap}
    />
  );

  const renderRow = (row: TimelineRow) => {
    const { item } = row;
    const type = 'eventType' in item.body ? item.body.eventType : item.body.t;
    const newDividerJSX = row.newDivider ? (
      <MessageBase space={messageSpacing} data-new-divider>
        <TimelineDivider style={{ color: color.Success.Main }} variant="Inherit">
          <Badge as="span" size="500" variant="Success" fill="Solid" radii="300">
            <Text size="L400">New Messages</Text>
          </Badge>
        </TimelineDivider>
      </MessageBase>
    ) : null;

    const dayDividerJSX = row.dayDivider ? (
      <MessageBase space={messageSpacing}>
        <TimelineDivider variant="Surface">
          <Badge as="span" size="500" variant="Secondary" fill="None" radii="300">
            <Text size="L400" data-testid="day-divider">
              {(() => {
                if (today(item.ts, timeZone)) return 'Today';
                if (yesterday(item.ts, timeZone)) return 'Yesterday';
                return timeDayMonYear(item.ts, dateFormatString, timeZone);
              })()}
            </Text>
          </Badge>
        </TimelineDivider>
      </MessageBase>
    ) : null;

    return (
      <React.Fragment key={`${showHidden}:${item.id}`}>
        {row.gapBefore && item.eventId && renderGap(gapIdOf(item.eventId, false))}
        {newDividerJSX}
        {dayDividerJSX}
        <TimelineEventErrorBoundary eventType={type} inset={eventErrorInset}>
          <TimelineRowView
            item={item}
            poll={row.poll}
            images={row.images}
            highlightId={
              highlightId && row.images?.some((image) => image.id === highlightId)
                ? highlightId
                : undefined
            }
            collapse={row.collapse}
            highlight={highlightId === item.id}
            edit={editId === item.id}
            hiddenContentVisible={isHiddenContentVisible(item.eventId)}
            ctx={ctx}
          />
        </TimelineEventErrorBoundary>
        {row.gapAfter && item.eventId && renderGap(gapIdOf(item.eventId, true))}
      </React.Fragment>
    );
  };

  const spaceBelow = place.fromBottom && <div ref={place.spaceRef} data-space-below />;

  return (
    <ShownEventsContext.Provider value={shownEvents}>
      <Box grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
        <Scroll
          ref={scrollRef}
          className={css.TimelineScroll}
          visibility="Hover"
          onScroll={handleScroll}
          style={{
            overflowAnchor: 'none',
            ...(place.fromBottom && { display: 'flex', flexDirection: 'column-reverse' }),
          }}
          data-testid="timeline"
          data-timeline-loading={status !== 'ready' || undefined}
          data-timeline-placed={positioned || undefined}
          data-timeline-live={live || undefined}
        >
          <Box
            ref={contentRef}
            direction="Column"
            justifyContent="End"
            shrink="No"
            style={{ minHeight: '100%', padding: `${config.space.S600} 0` }}
          >
            <div ref={place.aboveRef} data-room-above />
            {!showPlaceholders && atRoomStart && !inThread && (
              <div
                data-room-intro
                style={{
                  padding: `${config.space.S700} ${config.space.S400} ${config.space.S600} ${
                    messageLayout === 'compact' ? config.space.S400 : toRem(64)
                  }`,
                }}
              >
                <RoomIntro room={room} details={details} direct={direct} />
              </div>
            )}
            {showOlderFailed && (
              <MessageBase space={messageSpacing} data-older-failed>
                <TimelineDivider variant="Surface">
                  <Chip
                    variant="SurfaceVariant"
                    radii="Pill"
                    outlined
                    disabled={loadingBack}
                    onClick={retryOlder}
                  >
                    <Text size="L400">Could not load older messages. Try again</Text>
                  </Chip>
                </TimelineDivider>
              </MessageBase>
            )}
            {showPlaceholders && (
              <div data-older-placeholders ref={status === 'ready' ? observeBackAnchor : undefined}>
                {messageLayout === 'compact' ? (
                  <>
                    <MessageBase>
                      <CompactPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <CompactPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <CompactPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <CompactPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <CompactPlaceholder />
                    </MessageBase>
                  </>
                ) : (
                  <>
                    <MessageBase>
                      <DefaultPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <DefaultPlaceholder />
                    </MessageBase>
                    <MessageBase>
                      <DefaultPlaceholder />
                    </MessageBase>
                  </>
                )}
              </div>
            )}

            {rows.map(renderRow)}
            {showNewerPlaceholder && (
              <div data-newer-placeholder ref={observeFrontAnchor}>
                <MessageBase>
                  {messageLayout === 'compact' ? <CompactPlaceholder /> : <DefaultPlaceholder />}
                </MessageBase>
                {spaceBelow}
              </div>
            )}
            {!showNewerPlaceholder && spaceBelow}
            <div ref={place.belowRef} data-room-below />
          </Box>
        </Scroll>
        {unreadTarget && focus.t === 'live' && (
          <TimelineFloat position="Top" data-timeline-float>
            <Chip
              variant="Primary"
              radii="Pill"
              outlined
              before={<Icon size="50" src={Icons.MessageUnread} />}
              onClick={handleJumpToUnread}
            >
              <Text size="L400">Jump to Unread</Text>
            </Chip>
            <Chip
              variant="SurfaceVariant"
              radii="Pill"
              outlined
              before={<Icon size="50" src={Icons.CheckTwice} />}
              onClick={handleMarkAsRead}
            >
              <Text size="L400">Mark as Read</Text>
            </Chip>
          </TimelineFloat>
        )}
        {(!following || !live) && (
          <TimelineFloat position="Bottom" data-timeline-float>
            <Chip
              variant="SurfaceVariant"
              radii="Pill"
              outlined
              before={<Icon size="50" src={Icons.ArrowBottom} />}
              // Keep the soft keyboard up when jumping to the latest message:
              // cancel the default focus shift so the composer never blurs.
              onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
              onClick={handleJumpToLatest}
            >
              <Text size="L400">Jump to Latest</Text>
            </Chip>
          </TimelineFloat>
        )}
        {imageViewer.viewer}
        <MessageViewerRenderer />
        <EncUrlPreviewPrompt encrypted={room.encrypted} />
      </Box>
    </ShownEventsContext.Provider>
  );
}
