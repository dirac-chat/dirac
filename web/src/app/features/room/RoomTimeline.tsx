/* eslint-disable react/destructuring-assignment */
import React, {
  Dispatch,
  MouseEventHandler,
  ReactNode,
  RefObject,
  SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Direction,
  EventTimeline,
  EventTimelineSet,
  EventTimelineSetHandlerMap,
  IContent,
  MatrixClient,
  MatrixEventEvent,
  MatrixEvent,
  MsgType,
  NotificationCountType,
  Room,
  RoomEvent,
  RoomEventHandlerMap,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk';
import { ReceiptContent, ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import { HTMLReactParserOptions } from 'html-react-parser';
import classNames from 'classnames';
import { ReactEditor } from 'slate-react';
import { Editor } from 'slate';
import to from 'await-to-js';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  Avatar,
  Badge,
  Box,
  Chip,
  ContainerColor,
  Icon,
  Icons,
  Line,
  Scroll,
  Spinner,
  Text,
  as,
  color,
  config,
  toRem,
} from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { Opts as LinkifyOpts } from 'linkifyjs';
import {
  decryptFile,
  downloadEncryptedMedia,
  downloadMedia,
  eventWithShortcode,
  factoryEventSentBy,
  getMxIdLocalPart,
  mxcUrlToHttp,
} from '../../utils/matrix';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useVirtualPaginator, ItemRange } from '../../hooks/useVirtualPaginator';
import { useAlive } from '../../hooks/useAlive';
import { useForceUpdate } from '../../hooks/useForceUpdate';
import { editableActiveElement, scrollToBottom } from '../../utils/dom';
import {
  DefaultPlaceholder,
  CompactPlaceholder,
  Reply,
  MessageBase,
  MessageUnsupportedContent,
  Time,
  MessageNotDecryptedContent,
  RedactedContent,
  MSticker,
  ImageContent,
  EventContent,
  EventDeveloperInfo,
} from '../../components/message';
import {
  factoryRenderLinkifyWithMention,
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
  makeMentionCustomProps,
  renderMatrixMention,
} from '../../plugins/react-custom-html-parser';
import {
  canEditEvent,
  decryptAllTimelineEvent,
  getEditedEvent,
  getEventDisplayBody,
  getEventEdits,
  getEventReactions,
  getLatestEditableEvt,
  getMemberAvatarMxc,
  getMemberDisplayName,
  getReactionContent,
  isThreadFallbackRelation,
  isMembershipChanged,
  isHiddenRelation,
} from '../../utils/room';
import { useSetting } from '../../state/hooks/settings';
import { MessageLayout, settingsAtom } from '../../state/settings';
import { useMatrixEventRenderer } from '../../hooks/useMatrixEventRenderer';
import { useRoomPolls } from '../../hooks/useRoomPolls';
import { Reactions, Message, Event, EncryptedContent, CompactedImageGroup } from './message';
import { MessageViewerRenderer } from './message/MessageViewerRenderer';
import { EncUrlPreviewPrompt } from './EncUrlPreviewPrompt';
import { useMemberEventParser } from '../../hooks/useMemberEventParser';
import {
  useStateEventParser,
  humanizeEventType,
  ParsedStateEventResult,
} from '../../hooks/useStateEventParser';
import * as customHtmlCss from '../../styles/CustomHtml.css';
import { RoomIntro } from '../../components/room-intro';
import {
  getIntersectionObserverEntry,
  useIntersectionObserver,
} from '../../hooks/useIntersectionObserver';
import { markAsRead } from '../../utils/notifications';
import { getResizeObserverEntry, useResizeObserver } from '../../hooks/useResizeObserver';
import * as css from './RoomTimeline.css';
import { inSameDay, minuteDifference, timeDayMonthYear, today, yesterday } from '../../utils/time';
import { createMentionElement, isEmptyEditor, moveCursor } from '../../components/editor';
import { roomIdToReplyDraftAtomFamily } from '../../state/room/roomInputDrafts';
import { usePowerLevelsContext } from '../../hooks/usePowerLevels';
import {
  GetContentCallback,
  MessageEvent,
  StateEvent,
  StablePollStart,
  StablePollEnd,
} from '../../../types/matrix/room';
import {
  IEncryptedFile,
  IImageContent,
  IImageInfo,
  IThumbnailContent,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';
import { hiddenMediaKey, hiddenUserMediaKey } from '../../state/hiddenMedia';
import { useHiddenMediaSnapshot, useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { useKeyDown } from '../../hooks/useKeyDown';
import { useDocumentFocusChange } from '../../hooks/useDocumentFocusChange';
import { RenderMessageContent } from '../../components/RenderMessageContent';
import { Image } from '../../components/media';
import {
  ImageViewer,
  ImageViewerGalleryItem,
  ImageViewerMetadata,
  ImageViewerResolvedImage,
} from '../../components/image-viewer';
import { AttachmentViewerOverlay } from '../../components/attachment-viewer';
import { mediaStableId } from '../../utils/downloadName';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { useRoomUnread } from '../../state/hooks/unread';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useSpoilerClickHandler } from '../../hooks/useSpoilerClickHandler';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSuppressClickAfterScroll } from '../../hooks/useSuppressClickAfterScroll';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useImagePackRooms } from '../../hooks/useImagePackRooms';
import { useIsDirectRoom } from '../../hooks/useRoom';
import { useOpenUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { useSpaceOptionally } from '../../hooks/useSpace';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useAccessiblePowerTagColors, useGetMemberPowerTag } from '../../hooks/useMemberPowerTag';
import { useTheme } from '../../hooks/useTheme';
import { useRoomCreatorsTag } from '../../hooks/useRoomCreatorsTag';
import { usePowerLevelTags } from '../../hooks/usePowerLevelTags';
import { cacheMessage, getCachedMessage } from '../../plugins/message-cache';
import { PollContent } from '../../components/message/PollContent';
import { UserAvatar } from '../../components/user-avatar';
import { getThreadPreview } from '../../utils/threadPreview';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { ThumbnailContent } from '../../components/message/content/ThumbnailContent';
import { FALLBACK_MIMETYPE } from '../../utils/mimeTypes';
import {
  decodeHeicToDisplayBlob,
  isHeicMimeType,
  maybeDecodeHeicForDisplay,
} from '../../utils/media/codecs/heicCodec';
import { perfHasMark, perfMark, perfMeasure, perfSetContext } from '../../perf/perf';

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

export const getLiveTimeline = (room: Room, timelineSet?: EventTimelineSet): EventTimeline =>
  (timelineSet ?? room.getUnfilteredTimelineSet()).getLiveTimeline();

export const getEventTimeline = (
  room: Room,
  eventId: string,
  timelineSet?: EventTimelineSet
): EventTimeline | undefined => {
  const timelineSetOrRoom = timelineSet ?? room.getUnfilteredTimelineSet();
  return timelineSetOrRoom.getTimelineForEvent(eventId) ?? undefined;
};

export const getFirstLinkedTimeline = (
  timeline: EventTimeline,
  direction: Direction
): EventTimeline => {
  const linkedTm = timeline.getNeighbouringTimeline(direction);
  if (!linkedTm) return timeline;
  return getFirstLinkedTimeline(linkedTm, direction);
};

export const getLinkedTimelines = (timeline: EventTimeline): EventTimeline[] => {
  const firstTimeline = getFirstLinkedTimeline(timeline, Direction.Backward);
  const timelines: EventTimeline[] = [];

  for (
    let nextTimeline: EventTimeline | null = firstTimeline;
    nextTimeline;
    nextTimeline = nextTimeline.getNeighbouringTimeline(Direction.Forward)
  ) {
    timelines.push(nextTimeline);
  }
  return timelines;
};

export const timelineToEventsCount = (t: EventTimeline) => t.getEvents().length;
export const getTimelinesEventsCount = (timelines: EventTimeline[]): number => {
  const timelineEventCountReducer = (count: number, tm: EventTimeline) =>
    count + timelineToEventsCount(tm);
  return timelines.reduce(timelineEventCountReducer, 0);
};

export const getTimelineAndBaseIndex = (
  timelines: EventTimeline[],
  index: number
): [EventTimeline | undefined, number] => {
  let uptoTimelineLen = 0;
  const timeline = timelines.find((t) => {
    uptoTimelineLen += t.getEvents().length;
    if (index < uptoTimelineLen) return true;
    return false;
  });
  if (!timeline) return [undefined, 0];
  return [timeline, uptoTimelineLen - timeline.getEvents().length];
};

export const getTimelineRelativeIndex = (absoluteIndex: number, timelineBaseIndex: number) =>
  absoluteIndex - timelineBaseIndex;

export const getTimelineEvent = (timeline: EventTimeline, index: number): MatrixEvent | undefined =>
  timeline.getEvents()[index];

export const getEventIdAbsoluteIndex = (
  timelines: EventTimeline[],
  eventTimeline: EventTimeline,
  eventId: string
): number | undefined => {
  const timelineIndex = timelines.findIndex((t) => t === eventTimeline);
  if (timelineIndex === -1) return undefined;
  const eventIndex = eventTimeline.getEvents().findIndex((evt) => evt.getId() === eventId);
  if (eventIndex === -1) return undefined;
  const baseIndex = timelines
    .slice(0, timelineIndex)
    .reduce((accValue, timeline) => timeline.getEvents().length + accValue, 0);
  return baseIndex + eventIndex;
};

type RoomTimelineProps = {
  room: Room;
  eventId?: string;
  thread?: Thread | null;
  roomInputRef: RefObject<HTMLElement>;
  editor: Editor;
  editId?: string;
  setEditId: (editId?: string) => void;
};

const PAGINATION_LIMIT = 80;
/**
 * Number of events rendered by the very first commit after a room switch. The
 * window is grown to `PAGINATION_LIMIT` right after the first paint, so the
 * mount task (which is what the user waits on) renders fewer rows. Set equal to
 * `PAGINATION_LIMIT` to disable the two-step mount.
 */
const INITIAL_RENDER_WINDOW = 30;
const IMAGE_COMPACTION_WINDOW_MINUTES = 5;
const LINKED_EVENT_RETRY_DELAY_MS = 400;
const LINKED_EVENT_MAX_RETRIES = 10;

type ImageCompactionEntry = {
  item: number;
  mEvent: MatrixEvent;
  eventId: string;
  stableId: string;
  senderId: string;
  ts: number;
};

type ImageCompactionGroup = {
  headEventId: string;
  entries: ImageCompactionEntry[];
  memberEventIds: string[];
};

type ImageCompactionRole = 'head' | 'member' | 'single';

type ImageCompactionModel = {
  headByEventId: Map<string, ImageCompactionGroup>;
  memberEventIds: Set<string>;
  roleByCompactionId: Map<string, ImageCompactionRole>;
};

const getImageCompactionEventIdKey = (eventId: string): string => `event:${eventId}`;
const getImageCompactionTxnIdKey = (txnId: string): string => `txn:${txnId}`;

const getImageCompactionStableId = (mEvent: MatrixEvent, eventId: string): string => {
  const unsignedTxnId = mEvent.getUnsigned().transaction_id;
  const txnId =
    mEvent.getTxnId() ?? (typeof unsignedTxnId === 'string' ? unsignedTxnId : undefined);
  if (txnId) return getImageCompactionTxnIdKey(txnId);
  return getImageCompactionEventIdKey(eventId);
};

type Timeline = {
  linkedTimelines: EventTimeline[];
  range: ItemRange;
};

type TimelineImageEvent = {
  eventId: string;
  alt: string;
  filename?: string;
  url: string;
  size?: number;
  width?: number;
  height?: number;
  sentAt?: number;
  mimeType?: string;
  encInfo?: IEncryptedFile;
  thumbnailUrl?: string;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  thumbnailMimeType?: string;
  thumbnailSize?: number;
  thumbnailEncInfo?: IEncryptedFile;
  markedAsSpoiler?: boolean;
  senderId?: string;
};

type TimelineImageViewerState = {
  src?: string;
  alt: string;
  eventId: string;
  index?: number;
  prevIndex?: number;
  nextIndex?: number;
  ownedSrc: boolean;
  navigating: boolean;
  showLoadingIndicator: boolean;
  metadata?: ImageViewerMetadata;
};

const IMAGE_VIEWER_LOADING_INDICATOR_DELAY_MS = 150;

const getSafeTimelineImageAlt = (alt: unknown): string => {
  if (typeof alt !== 'string') return 'Image';
  const trimmed = alt.trim();
  return trimmed.length > 0 ? trimmed : 'Image';
};

const getTimelineImageEvent = (mEvent: MatrixEvent): TimelineImageEvent | undefined => {
  const content = mEvent.getContent<IImageContent>();
  const eventId = mEvent.getId();
  if (!eventId) return undefined;

  const isSticker = mEvent.getType() === MessageEvent.Sticker;
  const isImageMessage = content?.msgtype === MsgType.Image;
  if (!isSticker && !isImageMessage) return undefined;

  const mediaUrl = content.file?.url ?? content.url;
  if (typeof mediaUrl !== 'string') return undefined;

  return {
    eventId,
    alt:
      typeof content.body === 'string' && content.body.trim().length > 0 ? content.body : 'Image',
    filename: typeof content.filename === 'string' ? content.filename : undefined,
    url: mediaUrl,
    size: content.info?.size,
    width: content.info?.w,
    height: content.info?.h,
    sentAt: mEvent.getTs(),
    mimeType: content.info?.mimetype,
    encInfo: content.file,
    thumbnailUrl:
      typeof content.info?.thumbnail_url === 'string' ? content.info.thumbnail_url : undefined,
    thumbnailWidth: content.info?.thumbnail_info?.w,
    thumbnailHeight: content.info?.thumbnail_info?.h,
    thumbnailMimeType: content.info?.thumbnail_info?.mimetype,
    thumbnailSize: content.info?.thumbnail_info?.size,
    thumbnailEncInfo: content.info?.thumbnail_file,
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
    senderId: mEvent.getSender(),
  };
};

const getTimelineImageViewerMetadata = (imageEvent: TimelineImageEvent): ImageViewerMetadata => ({
  sourceUrl: imageEvent.url,
  filename: imageEvent.filename,
  downloadId: mediaStableId(imageEvent.encInfo, imageEvent.url),
  mimeType: imageEvent.mimeType,
  sizeBytes: imageEvent.size,
  width: imageEvent.width,
  height: imageEvent.height,
  eventId: imageEvent.eventId,
  sentAt: imageEvent.sentAt,
  encrypted: !!imageEvent.encInfo,
  hasThumbnail: !!(imageEvent.thumbnailUrl || imageEvent.thumbnailEncInfo),
  thumbnailUrl: imageEvent.thumbnailEncInfo?.url ?? imageEvent.thumbnailUrl,
  thumbnailMimeType: imageEvent.thumbnailMimeType,
  thumbnailWidth: imageEvent.thumbnailWidth,
  thumbnailHeight: imageEvent.thumbnailHeight,
  thumbnailSizeBytes: imageEvent.thumbnailSize,
  thumbnailEncrypted: !!imageEvent.thumbnailEncInfo,
});

const getPreviousMessageBodies = (
  mEvent: MatrixEvent,
  mEventId: string,
  timelineSet: EventTimelineSet,
  currentBody: unknown
): string[] => {
  if (typeof currentBody !== 'string') return [];

  const previousBodies: string[] = [];
  const origBody = mEvent.getOriginalContent()?.body;

  if (typeof origBody === 'string' && origBody !== currentBody) {
    previousBodies.push(origBody);
  }

  const edits = getEventEdits(timelineSet, mEventId, mEvent.getType());
  if (!edits) return previousBodies;

  edits
    .getRelations()
    .filter((e) => e.getSender() === mEvent.getSender())
    .sort((a, b) => a.getTs() - b.getTs())
    .forEach((e) => {
      const body = e.getContent()?.['m.new_content']?.body;
      if (typeof body === 'string' && body !== currentBody && !previousBodies.includes(body)) {
        previousBodies.push(body);
      }
    });

  return previousBodies;
};

const useEventTimelineLoader = (
  mx: MatrixClient,
  room: Room,
  timelineSet: EventTimelineSet,
  onLoad: (eventId: string, linkedTimelines: EventTimeline[], evtAbsIndex: number) => void,
  onError: (eventId: string, err: Error | null) => void
) => {
  const loadEventTimeline = useCallback(
    async (eventId: string) => {
      const [err, replyEvtTimeline] = await to(mx.getEventTimeline(timelineSet, eventId));
      if (!replyEvtTimeline) {
        onError(eventId, err ?? null);
        return false;
      }
      const linkedTimelines = getLinkedTimelines(replyEvtTimeline);
      const absIndex = getEventIdAbsoluteIndex(linkedTimelines, replyEvtTimeline, eventId);

      if (absIndex === undefined) {
        onError(eventId, err ?? null);
        return false;
      }

      onLoad(eventId, linkedTimelines, absIndex);
      return true;
    },
    [mx, timelineSet, onLoad, onError]
  );

  return loadEventTimeline;
};

const useTimelinePagination = (
  mx: MatrixClient,
  timeline: Timeline,
  setTimeline: Dispatch<SetStateAction<Timeline>>,
  limit: number
) => {
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const alive = useAlive();

  const handleTimelinePagination = useMemo(() => {
    let fetching = false;

    const recalibratePagination = (
      linkedTimelines: EventTimeline[],
      timelinesEventsCount: number[],
      backwards: boolean
    ) => {
      const topTimeline = linkedTimelines[0];
      const timelineMatch = (mt: EventTimeline) => (t: EventTimeline) => t === mt;

      const newLTimelines = getLinkedTimelines(topTimeline);
      const topTmIndex = newLTimelines.findIndex(timelineMatch(topTimeline));
      const topAddedTm = topTmIndex === -1 ? [] : newLTimelines.slice(0, topTmIndex);

      const topTmAddedEvt =
        timelineToEventsCount(newLTimelines[topTmIndex]) - timelinesEventsCount[0];
      const offsetRange = getTimelinesEventsCount(topAddedTm) + (backwards ? topTmAddedEvt : 0);

      setTimeline((currentTimeline) => ({
        linkedTimelines: newLTimelines,
        range:
          offsetRange > 0
            ? {
                start: currentTimeline.range.start + offsetRange,
                end: currentTimeline.range.end + offsetRange,
              }
            : { ...currentTimeline.range },
      }));
    };

    return async (backwards: boolean) => {
      if (fetching) return;
      const { linkedTimelines: lTimelines } = timelineRef.current;
      const timelinesEventsCount = lTimelines.map(timelineToEventsCount);

      const timelineToPaginate = backwards ? lTimelines[0] : lTimelines[lTimelines.length - 1];
      if (!timelineToPaginate) return;

      const paginationToken = timelineToPaginate.getPaginationToken(
        backwards ? Direction.Backward : Direction.Forward
      );
      if (
        !paginationToken &&
        getTimelinesEventsCount(lTimelines) !==
          getTimelinesEventsCount(getLinkedTimelines(timelineToPaginate))
      ) {
        recalibratePagination(lTimelines, timelinesEventsCount, backwards);
        return;
      }

      fetching = true;
      const [err] = await to(
        mx.paginateEventTimeline(timelineToPaginate, {
          backwards,
          limit,
        })
      );
      if (err) {
        // TODO: handle pagination error.
        return;
      }
      const fetchedTimeline =
        timelineToPaginate.getNeighbouringTimeline(
          backwards ? Direction.Backward : Direction.Forward
        ) ?? timelineToPaginate;
      // Decrypt all event ahead of render cycle
      const roomId = fetchedTimeline.getRoomId();
      const room = roomId ? mx.getRoom(roomId) : null;

      if (room?.hasEncryptionStateEvent()) {
        await to(decryptAllTimelineEvent(mx, fetchedTimeline));
      }

      fetching = false;
      if (alive()) {
        recalibratePagination(lTimelines, timelinesEventsCount, backwards);
      }
    };
  }, [mx, alive, setTimeline, limit]);
  return handleTimelinePagination;
};

const useLiveEventArrive = (room: Room, onArrive: (mEvent: MatrixEvent) => void) => {
  useEffect(() => {
    const handleTimelineEvent: EventTimelineSetHandlerMap[RoomEvent.Timeline] = (
      mEvent,
      eventRoom,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (eventRoom?.roomId !== room.roomId || !data.liveEvent) return;
      onArrive(mEvent);
    };
    const handleRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (mEvent, eventRoom) => {
      if (eventRoom?.roomId !== room.roomId) return;
      onArrive(mEvent);
    };

    room.on(RoomEvent.Timeline, handleTimelineEvent);
    room.on(RoomEvent.Redaction, handleRedaction);
    return () => {
      room.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      room.removeListener(RoomEvent.Redaction, handleRedaction);
    };
  }, [room, onArrive]);
};

const useLiveTimelineRefresh = (room: Room, onRefresh: () => void) => {
  useEffect(() => {
    const handleTimelineRefresh: RoomEventHandlerMap[RoomEvent.TimelineRefresh] = (r) => {
      if (r.roomId !== room.roomId) return;
      onRefresh();
    };

    room.on(RoomEvent.TimelineRefresh, handleTimelineRefresh);
    return () => {
      room.removeListener(RoomEvent.TimelineRefresh, handleTimelineRefresh);
    };
  }, [room, onRefresh]);
};

const getInitialTimeline = (
  room: Room,
  timelineSet: EventTimelineSet,
  limit: number = PAGINATION_LIMIT
) => {
  const linkedTimelines = getLinkedTimelines(getLiveTimeline(room, timelineSet));
  const evLength = getTimelinesEventsCount(linkedTimelines);
  return {
    linkedTimelines,
    range: {
      start: Math.max(evLength - limit, 0),
      end: evLength,
    },
  };
};

/**
 * Window size for the first commit of a freshly mounted timeline.
 *
 * On mount the timeline scrolls to the read marker when it is inside the
 * rendered window, and asks the paginator for a range around it when it is
 * not. Keep the full window when the marker falls between the small and the
 * full window, so that mount-time scrolling behaves exactly as it does with a
 * `PAGINATION_LIMIT` window. Everywhere else the small window either contains
 * the marker as well, or is as far from it as the full window would be.
 */
const getInitialRenderLimit = (
  room: Room,
  timelineSet: EventTimelineSet,
  readUptoEventId?: string
): number => {
  if (INITIAL_RENDER_WINDOW >= PAGINATION_LIMIT || !readUptoEventId) {
    return INITIAL_RENDER_WINDOW;
  }
  const linkedTimelines = getLinkedTimelines(getLiveTimeline(room, timelineSet));
  const evtTimeline = getEventTimeline(room, readUptoEventId, timelineSet);
  const index =
    evtTimeline && getEventIdAbsoluteIndex(linkedTimelines, evtTimeline, readUptoEventId);
  if (typeof index !== 'number') return INITIAL_RENDER_WINDOW;
  const evLength = getTimelinesEventsCount(linkedTimelines);
  const inSmallWindow = index >= evLength - INITIAL_RENDER_WINDOW;
  const inFullWindow = index >= evLength - PAGINATION_LIMIT;
  return inFullWindow && !inSmallWindow ? PAGINATION_LIMIT : INITIAL_RENDER_WINDOW;
};

const getEmptyTimeline = () => ({
  range: { start: 0, end: 0 },
  linkedTimelines: [],
});

const getLiveEndPinnedRange = (range: ItemRange, linkedTimelines: EventTimeline[]): ItemRange => {
  const windowSize = range.end - range.start;
  const nextEnd = getTimelinesEventsCount(linkedTimelines);

  return {
    start: Math.max(nextEnd - windowSize, 0),
    end: nextEnd,
  };
};

const getRoomUnreadInfo = (room: Room, timelineSet: EventTimelineSet, scrollTo = false) => {
  const readUptoEventId = room.getEventReadUpTo(room.client.getUserId() ?? '');
  if (!readUptoEventId) return undefined;
  const evtTimeline = getEventTimeline(room, readUptoEventId, timelineSet);
  const latestTimeline = evtTimeline && getFirstLinkedTimeline(evtTimeline, Direction.Forward);
  return {
    readUptoEventId,
    inLiveTimeline: latestTimeline === getLiveTimeline(room, timelineSet),
    scrollTo,
  };
};

const getThreadUnreadInfo = (
  room: Room,
  thread: Thread,
  timelineSet: EventTimelineSet,
  scrollTo = false
) => {
  const readUptoEventId = thread.getEventReadUpTo(room.client.getUserId() ?? '');
  if (!readUptoEventId) return undefined;
  const evtTimeline = getEventTimeline(room, readUptoEventId, timelineSet);
  const latestTimeline = evtTimeline && getFirstLinkedTimeline(evtTimeline, Direction.Forward);
  return {
    readUptoEventId,
    inLiveTimeline: latestTimeline === getLiveTimeline(room, timelineSet),
    scrollTo,
  };
};

export function RoomTimeline({
  room,
  eventId,
  thread,
  roomInputRef,
  editor,
  editId,
  setEditId,
}: RoomTimelineProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const [messageLayout] = useSetting(settingsAtom, 'messageLayout');
  const [messageSpacing] = useSetting(settingsAtom, 'messageSpacing');
  const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
  const direct = useIsDirectRoom();
  const [hideMembershipEvents] = useSetting(settingsAtom, 'hideMembershipEvents');
  const [hideNickAvatarEvents] = useSetting(settingsAtom, 'hideNickAvatarEvents');
  const mediaAutoLoad = useRoomMediaAutoLoad(room.roomId);
  const [urlPreview] = useSetting(settingsAtom, 'urlPreview');
  const [encUrlPreview] = useSetting(settingsAtom, 'encUrlPreview');
  const showUrlPreview = room.hasEncryptionStateEvent() ? encUrlPreview : urlPreview;
  const [showHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
  const [showRedactedContent] = useSetting(settingsAtom, 'showRedactedContent');
  const [showDeveloperTools] = useSetting(settingsAtom, 'developerTools');
  const [roundAvatars] = useSetting(settingsAtom, 'roundAvatars');
  const [compactImageAttachmentMessages] = useSetting(
    settingsAtom,
    'compactImageAttachmentMessages'
  );
  const [wrapCompactImageAttachmentMessages] = useSetting(
    settingsAtom,
    'wrapCompactImageAttachmentMessages'
  );
  const [timelineImageThumbnails] = useSetting(settingsAtom, 'timelineImageThumbnails');

  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const avatarRadii = roundAvatars ? 'Pill' : '400';

  const ignoredUsersList = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsersList), [ignoredUsersList]);

  const setReplyDraft = useSetAtom(roomIdToReplyDraftAtomFamily(room.roomId));
  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);

  const creatorsTag = useRoomCreatorsTag();
  const powerLevelTags = usePowerLevelTags(room, powerLevels);
  const getMemberPowerTag = useGetMemberPowerTag(room, creators, powerLevels);

  const theme = useTheme();
  const accessiblePowerTagColors = useAccessiblePowerTagColors(
    theme.kind,
    creatorsTag,
    powerLevelTags
  );

  const permissions = useRoomPermissions(creators, powerLevels);

  const canRedact = permissions.action('redact', mx.getSafeUserId());
  const canDeleteOwn = permissions.event(MessageEvent.RoomRedaction, mx.getSafeUserId());
  const canSendReaction = permissions.event(MessageEvent.Reaction, mx.getSafeUserId());
  const canPinEvent = permissions.stateEvent(StateEvent.RoomPinnedEvents, mx.getSafeUserId());
  const canDeleteMessage = useCallback(
    (mEvent: MatrixEvent) => canRedact || (canDeleteOwn && mEvent.getSender() === mx.getUserId()),
    [canRedact, canDeleteOwn, mx]
  );
  const [visibleHiddenContent, setVisibleHiddenContent] = useState<Set<string>>(() => new Set());

  const isHiddenContentVisible = useCallback(
    (targetEventId: string) =>
      showRedactedContent
        ? !visibleHiddenContent.has(targetEventId)
        : visibleHiddenContent.has(targetEventId),
    [visibleHiddenContent, showRedactedContent]
  );
  const handleHiddenContentToggle = useCallback((targetEventId: string) => {
    setVisibleHiddenContent((current) => {
      const next = new Set(current);
      if (next.has(targetEventId)) {
        next.delete(targetEventId);
      } else {
        next.add(targetEventId);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setVisibleHiddenContent(new Set());
  }, [showRedactedContent]);

  const roomToParents = useAtomValue(roomToParentsAtom);
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const threadMode = !!thread;
  const activeTimelineSet = thread
    ? thread.getUnfilteredTimelineSet()
    : room.getUnfilteredTimelineSet();
  const { navigateRoom } = useRoomNavigate();
  const { openThread } = useRoomThreadNavigation();
  const mentionClickHandler = useMentionClickHandler(room.roomId);
  const spoilerClickHandler = useSpoilerClickHandler();
  const openUserRoomProfile = useOpenUserRoomProfile();
  const space = useSpaceOptionally();

  const imagePackRooms: Room[] = useImagePackRooms(room.roomId, roomToParents);

  const getContextUnreadInfo = useCallback(
    (scrollTo = false) => {
      if (threadMode && thread) {
        return getThreadUnreadInfo(room, thread, activeTimelineSet, scrollTo);
      }
      return getRoomUnreadInfo(room, activeTimelineSet, scrollTo);
    },
    [threadMode, thread, room, activeTimelineSet]
  );
  const [unreadInfo, setUnreadInfo] = useState(() => getContextUnreadInfo(true));
  const readUptoEventIdRef = useRef<string>();
  const threadPreviewRefreshRafRef = useRef<number>();
  const [, setThreadPreviewTick] = useState(0);
  const refreshThreadPreviews = useCallback(() => {
    if (threadPreviewRefreshRafRef.current !== undefined) return;
    threadPreviewRefreshRafRef.current = requestAnimationFrame(() => {
      threadPreviewRefreshRafRef.current = undefined;
      setThreadPreviewTick((current) => current + 1);
    });
  }, []);
  useEffect(
    () => () => {
      if (threadPreviewRefreshRafRef.current !== undefined) {
        cancelAnimationFrame(threadPreviewRefreshRafRef.current);
        threadPreviewRefreshRafRef.current = undefined;
      }
    },
    []
  );
  readUptoEventIdRef.current = unreadInfo?.readUptoEventId;

  const atBottomAnchorRef = useRef<HTMLElement>(null);
  const [atBottom, setAtBottom] = useState<boolean>(true);
  const atBottomRef = useRef(atBottom);
  atBottomRef.current = atBottom;
  const [followingLive, setFollowingLive] = useState<boolean>(true);
  const followingLiveRef = useRef(followingLive);
  followingLiveRef.current = followingLive;
  const [scrollViewportHeight, setScrollViewportHeight] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const scrollToBottomRef = useRef({
    count: 0,
    smooth: true,
  });
  const timelineScrollMetricsRef = useRef({
    scrollTop: 0,
    scrollHeight: 0,
    viewHeight: 0,
  });
  const atBottomFalseTimeoutRef = useRef<number>();
  const autoFollowConfirmRafRef = useRef<number>();
  const autoFollowTimeoutRef = useRef<number>();
  const followRequestIdRef = useRef(0);
  const pendingAutoFollowRef = useRef(false);
  const timelineResizeSyncRafRef = useRef<number>();
  const timelineDecryptFollowRafRef = useRef<number>();
  const trackedLiveDecryptionListenersRef = useRef(
    new Map<
      string,
      {
        mEvent: MatrixEvent;
        listener: () => void;
      }
    >()
  );

  const [focusItem, setFocusItem] = useState<
    | {
        eventId: string;
        index: number;
        scrollTo: boolean;
        highlight: boolean;
      }
    | undefined
  >();
  const [pendingLinkedEventId, setPendingLinkedEventId] = useState<string | undefined>(eventId);
  const pendingLinkedEventRetriesRef = useRef(0);
  const pendingLinkedEventRetryTimeoutRef = useRef<number>();
  const focusedEventViewportOffsetRef = useRef<
    | {
        eventId: string;
        top: number;
      }
    | undefined
  >();
  const focusPreserveRafRef = useRef<number>();
  const [imageViewer, setImageViewer] = useState<TimelineImageViewerState | null>(null);
  const imageViewerRef = useRef<TimelineImageViewerState | null>(null);
  imageViewerRef.current = imageViewer;
  const imageViewerNavSequenceRef = useRef(0);
  const imageViewerLoadingTimeoutRef = useRef<number>();
  const alive = useAlive();
  const previousImageCompactionRolesRef = useRef<Map<string, ImageCompactionRole>>(new Map());
  // Bumped whenever a local echo resolves to its real event id, to force the
  // image-compaction model (which is keyed by event id) to rebuild.
  const [localEchoCompactionTick, setLocalEchoCompactionTick] = useState(0);
  const [, forceUpdateOnEchoStatus] = useForceUpdate();
  const timelineThumbnailPreference = useMemo(() => {
    if (!timelineImageThumbnails) return undefined;
    const dpr = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    return {
      width: Math.round(300 * dpr),
      height: Math.round(400 * dpr),
      resizeMethod: 'scale',
    };
  }, [timelineImageThumbnails]);

  const linkifyOpts = useMemo<LinkifyOpts>(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMatrixMention(mx, room.roomId, href, makeMentionCustomProps(mentionClickHandler))
      ),
    }),
    [mx, room, mentionClickHandler]
  );
  const htmlReactParserOptions = useMemo<HTMLReactParserOptions>(
    () =>
      getReactCustomHtmlParser(mx, room.roomId, {
        linkifyOpts,
        useAuthentication,
        handleSpoilerClick: spoilerClickHandler,
        handleMentionClick: mentionClickHandler,
      }),
    [mx, room, linkifyOpts, spoilerClickHandler, mentionClickHandler, useAuthentication]
  );
  const parseMemberEvent = useMemberEventParser();

  // Window size of the first commit; `undefined` when the mount starts from an
  // empty timeline (deep link), in which case there is nothing to grow later.
  const [initialRenderLimit] = useState<number | undefined>(() =>
    eventId
      ? undefined
      : getInitialRenderLimit(
          room,
          activeTimelineSet,
          unreadInfo?.inLiveTimeline ? unreadInfo.readUptoEventId : undefined
        )
  );
  // False while the first-commit window is still waiting to be grown (see the
  // growth effect below). The back paginator anchor is only observed once this
  // is true, so its first intersection is measured against the grown window
  // rather than the short first-commit one.
  const [initialWindowSettled, setInitialWindowSettled] = useState(
    initialRenderLimit === undefined || initialRenderLimit >= PAGINATION_LIMIT
  );
  const [timeline, setTimeline] = useState<Timeline>(() =>
    initialRenderLimit === undefined
      ? getEmptyTimeline()
      : getInitialTimeline(room, activeTimelineSet, initialRenderLimit)
  );
  const isHighlightedEvent = useCallback(
    (targetEventId: string) => !!focusItem?.highlight && focusItem.eventId === targetEventId,
    [focusItem]
  );
  const getScrollElement = useCallback(() => scrollRef.current, []);

  // Swallow taps that are really the tail of a scroll/fling so the timeline
  // doesn't open images, profiles or menus while the user is scrolling.
  useSuppressClickAfterScroll(scrollRef);

  const getMessageElementById = useCallback((targetEventId: string): HTMLElement | undefined => {
    const timelineContent = timelineContentRef.current;
    if (!timelineContent) return undefined;

    return Array.from(timelineContent.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (element) => element.getAttribute('data-message-id') === targetEventId
    );
  }, []);
  const syncFocusedEventViewportOffset = useCallback(() => {
    if (!focusItem?.highlight) {
      focusedEventViewportOffsetRef.current = undefined;
      return;
    }

    const scrollElement = getScrollElement();
    const focusedElement = getMessageElementById(focusItem.eventId);
    if (!scrollElement || !focusedElement) return;

    focusedEventViewportOffsetRef.current = {
      eventId: focusItem.eventId,
      top: focusedElement.offsetTop - scrollElement.scrollTop,
    };
  }, [focusItem, getMessageElementById, getScrollElement]);
  const eventsLength = getTimelinesEventsCount(timeline.linkedTimelines);
  // perf probe: first paint with items after a room switch, and window size.
  // `nav-grow` starts the follow-up measure that ends when the first-commit
  // window has grown to PAGINATION_LIMIT (see the growth effect below).
  useEffect(() => {
    if (eventsLength > 0 && perfHasMark('nav')) {
      perfMark('nav-grow');
      perfMeasure('room-switch', 'nav', true);
    }
  }, [eventsLength]);
  useEffect(() => {
    perfSetContext('window', timeline.range.end - timeline.range.start);
  }, [timeline.range.start, timeline.range.end]);
  const liveTimelineLinked =
    timeline.linkedTimelines[timeline.linkedTimelines.length - 1] ===
    getLiveTimeline(room, activeTimelineSet);
  const canPaginateBack =
    typeof timeline.linkedTimelines[0]?.getPaginationToken(Direction.Backward) === 'string';
  const rangeAtStart = timeline.range.start === 0;
  const rangeAtEnd = timeline.range.end === eventsLength;
  const atLiveEndRef = useRef(liveTimelineLinked && rangeAtEnd);
  atLiveEndRef.current = liveTimelineLinked && rangeAtEnd;

  const handleTimelinePagination = useTimelinePagination(
    mx,
    timeline,
    setTimeline,
    PAGINATION_LIMIT
  );
  const syncTimelineScrollMetrics = useCallback(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return;

    timelineScrollMetricsRef.current = {
      scrollTop: Math.round(scrollElement.scrollTop),
      scrollHeight: Math.round(scrollElement.scrollHeight),
      viewHeight: Math.round(scrollElement.offsetHeight),
    };
  }, [getScrollElement]);
  const isScrollElementPinnedToBottom = useCallback((scrollElement: HTMLElement): boolean => {
    const scrollBottomGap =
      Math.round(scrollElement.scrollHeight) -
      Math.round(scrollElement.offsetHeight) -
      Math.round(scrollElement.scrollTop);

    return scrollBottomGap <= 2;
  }, []);
  const clearAtBottomFalseTimeout = useCallback(() => {
    if (atBottomFalseTimeoutRef.current !== undefined) {
      clearTimeout(atBottomFalseTimeoutRef.current);
      atBottomFalseTimeoutRef.current = undefined;
    }
  }, []);
  const clearAutoFollowTimeout = useCallback(() => {
    if (autoFollowTimeoutRef.current !== undefined) {
      clearTimeout(autoFollowTimeoutRef.current);
      autoFollowTimeoutRef.current = undefined;
    }
  }, []);
  const completeAutoFollow = useCallback(
    (requestId?: number): boolean => {
      if (requestId !== undefined && requestId !== followRequestIdRef.current) {
        return false;
      }

      clearAtBottomFalseTimeout();
      const scrollElement = getScrollElement();
      if (!scrollElement) return false;

      const pinnedToBottom = isScrollElementPinnedToBottom(scrollElement);
      if (!pinnedToBottom || !atLiveEndRef.current) {
        return false;
      }

      pendingAutoFollowRef.current = false;
      clearAutoFollowTimeout();
      setAtBottom(true);
      setFollowingLive(true);
      return true;
    },
    [
      clearAtBottomFalseTimeout,
      clearAutoFollowTimeout,
      getScrollElement,
      isScrollElementPinnedToBottom,
    ]
  );
  const failAutoFollow = useCallback(
    (requestId: number) => {
      if (requestId !== followRequestIdRef.current) {
        return;
      }

      pendingAutoFollowRef.current = false;
      clearAutoFollowTimeout();

      if (!completeAutoFollow(requestId)) {
        setAtBottom(false);
        setFollowingLive(false);
      }
    },
    [clearAutoFollowTimeout, completeAutoFollow]
  );
  const startAutoFollow = useCallback(() => {
    clearAtBottomFalseTimeout();
    clearAutoFollowTimeout();

    const requestId = followRequestIdRef.current + 1;
    followRequestIdRef.current = requestId;
    pendingAutoFollowRef.current = true;
    setFollowingLive(true);

    autoFollowTimeoutRef.current = window.setTimeout(() => {
      autoFollowTimeoutRef.current = undefined;
      failAutoFollow(requestId);
    }, 2000);

    return requestId;
  }, [clearAtBottomFalseTimeout, clearAutoFollowTimeout, failAutoFollow]);
  const scheduleAutoFollowConfirmation = useCallback(
    (requestId: number) => {
      if (autoFollowConfirmRafRef.current !== undefined) {
        cancelAnimationFrame(autoFollowConfirmRafRef.current);
      }

      autoFollowConfirmRafRef.current = requestAnimationFrame(() => {
        autoFollowConfirmRafRef.current = undefined;
        completeAutoFollow(requestId);
      });
    },
    [completeAutoFollow]
  );
  const scheduleTimelineDecryptFollow = useCallback(() => {
    if (timelineDecryptFollowRafRef.current !== undefined) {
      cancelAnimationFrame(timelineDecryptFollowRafRef.current);
    }

    timelineDecryptFollowRafRef.current = requestAnimationFrame(() => {
      timelineDecryptFollowRafRef.current = requestAnimationFrame(() => {
        timelineDecryptFollowRafRef.current = undefined;
        const scrollElement = getScrollElement();
        if (!scrollElement) return;
        const requestId = startAutoFollow();
        scrollToBottom(scrollElement);
        syncTimelineScrollMetrics();
        scheduleAutoFollowConfirmation(requestId);
      });
    });
  }, [
    getScrollElement,
    scheduleAutoFollowConfirmation,
    startAutoFollow,
    syncTimelineScrollMetrics,
  ]);

  const { getItems, scrollToItem, scrollToElement, observeBackAnchor, observeFrontAnchor } =
    useVirtualPaginator({
      count: eventsLength,
      limit: PAGINATION_LIMIT,
      range: timeline.range,
      onRangeChange: useCallback((r) => setTimeline((cs) => ({ ...cs, range: r })), []),
      getScrollElement,
      getItemElement: useCallback(
        (index: number) =>
          (scrollRef.current?.querySelector(`[data-message-item="${index}"]`) as HTMLElement) ??
          undefined,
        []
      ),
      onEnd: handleTimelinePagination,
    });

  const getTimelineImageEventByIndex = useCallback(
    (index: number): TimelineImageEvent | undefined => {
      const [eventTimeline, baseIndex] = getTimelineAndBaseIndex(timeline.linkedTimelines, index);
      if (!eventTimeline) return undefined;

      const mEvent = getTimelineEvent(eventTimeline, getTimelineRelativeIndex(index, baseIndex));
      if (!mEvent) return undefined;

      const senderId = mEvent.getSender();
      if (senderId && ignoredUsersSet.has(senderId)) return undefined;
      if (mEvent.isRedacted()) return undefined;

      return getTimelineImageEvent(mEvent);
    },
    [timeline.linkedTimelines, ignoredUsersSet]
  );

  const findImageNeighborIndex = useCallback(
    (index: number, direction: -1 | 1): number | undefined => {
      for (
        let cursor = index + direction;
        cursor >= 0 && cursor < eventsLength;
        cursor += direction
      ) {
        if (getTimelineImageEventByIndex(cursor)) return cursor;
      }
      return undefined;
    },
    [eventsLength, getTimelineImageEventByIndex]
  );

  const resolveTimelineImageSource = useCallback(
    async (
      imageEvent: TimelineImageEvent
    ): Promise<{
      src: string;
      ownedSrc: boolean;
    }> => {
      const mediaUrl = mxcUrlToHttp(mx, imageEvent.url, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');

      if (imageEvent.encInfo) {
        const fileContent = await downloadEncryptedMedia(
          mediaUrl,
          (encBuf) =>
            decryptFile(encBuf, imageEvent.mimeType ?? FALLBACK_MIMETYPE, imageEvent.encInfo!),
          mx.getAccessToken()
        );
        const display = await maybeDecodeHeicForDisplay(fileContent, imageEvent.mimeType);
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }

      if (useAuthentication) {
        const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
        const display = await maybeDecodeHeicForDisplay(fileContent, imageEvent.mimeType);
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }

      if (isHeicMimeType(imageEvent.mimeType)) {
        const response = await fetch(mediaUrl);
        const display = await decodeHeicToDisplayBlob(await response.blob());
        return { src: URL.createObjectURL(display), ownedSrc: true };
      }

      return { src: mediaUrl, ownedSrc: false };
    },
    [mx, useAuthentication]
  );

  const resolveTimelineImageThumbnail = useCallback(
    async (imageEvent: TimelineImageEvent): Promise<ImageViewerResolvedImage | null> => {
      const resolveMatrixImage = async (
        matrixUrl: string,
        encInfo?: IEncryptedFile,
        mimeType?: string
      ): Promise<ImageViewerResolvedImage | null> => {
        const mediaUrl = encInfo
          ? mxcUrlToHttp(mx, matrixUrl, useAuthentication)
          : mxcUrlToHttp(mx, matrixUrl, useAuthentication, 192, 192, 'scale');
        if (!mediaUrl) return null;

        if (encInfo) {
          const fileContent = await downloadEncryptedMedia(
            mediaUrl,
            (encBuf) => decryptFile(encBuf, mimeType ?? FALLBACK_MIMETYPE, encInfo),
            mx.getAccessToken()
          );
          const display = await maybeDecodeHeicForDisplay(fileContent, mimeType);
          return { src: URL.createObjectURL(display), ownedSrc: true };
        }

        if (useAuthentication) {
          const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
          const display = await maybeDecodeHeicForDisplay(fileContent, mimeType);
          return { src: URL.createObjectURL(display), ownedSrc: true };
        }

        if (isHeicMimeType(mimeType)) {
          const response = await fetch(mediaUrl);
          const display = await decodeHeicToDisplayBlob(await response.blob());
          return { src: URL.createObjectURL(display), ownedSrc: true };
        }

        return { src: mediaUrl, ownedSrc: false };
      };

      const candidates: Array<{
        url: string;
        encInfo?: IEncryptedFile;
        mimeType?: string;
      }> = [];
      const seen = new Set<string>();
      const addCandidate = (
        url: string | undefined,
        encInfo?: IEncryptedFile,
        mimeType?: string
      ) => {
        if (!url) return;
        const key = `${url}|${encInfo ? 'enc' : 'plain'}|${mimeType ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ url, encInfo, mimeType });
      };

      addCandidate(
        imageEvent.thumbnailEncInfo?.url,
        imageEvent.thumbnailEncInfo,
        imageEvent.thumbnailMimeType
      );
      addCandidate(imageEvent.thumbnailUrl, undefined, imageEvent.thumbnailMimeType);
      addCandidate(imageEvent.url, imageEvent.encInfo, imageEvent.mimeType);

      return candidates.reduce<Promise<ImageViewerResolvedImage | null>>(
        async (resultPromise, candidate) => {
          const resolvedResult = await resultPromise;
          if (resolvedResult) return resolvedResult;

          try {
            return await resolveMatrixImage(candidate.url, candidate.encInfo, candidate.mimeType);
          } catch {
            return null;
          }
        },
        Promise.resolve(null)
      );
    },
    [mx, useAuthentication]
  );

  const openTimelineImageViewer = useCallback(
    async (targetEventId: string, alt: string) => {
      imageViewerNavSequenceRef.current += 1;

      const eventTimeline = getEventTimeline(room, targetEventId, activeTimelineSet);
      const index =
        eventTimeline &&
        getEventIdAbsoluteIndex(timeline.linkedTimelines, eventTimeline, targetEventId);
      const prevIndex = typeof index === 'number' ? findImageNeighborIndex(index, -1) : undefined;
      const nextIndex = typeof index === 'number' ? findImageNeighborIndex(index, 1) : undefined;
      const currentImage =
        typeof index === 'number' ? getTimelineImageEventByIndex(index) : undefined;
      const viewerAlt = currentImage?.alt ?? getSafeTimelineImageAlt(alt);
      const metadata = currentImage ? getTimelineImageViewerMetadata(currentImage) : undefined;
      const sequence = imageViewerNavSequenceRef.current;
      if (imageViewerLoadingTimeoutRef.current !== undefined) {
        window.clearTimeout(imageViewerLoadingTimeoutRef.current);
        imageViewerLoadingTimeoutRef.current = undefined;
      }

      setImageViewer((current) => {
        if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
        return {
          alt: viewerAlt,
          eventId: targetEventId,
          index,
          prevIndex,
          nextIndex,
          src: undefined,
          ownedSrc: false,
          navigating: true,
          showLoadingIndicator: false,
          metadata,
        };
      });

      if (!currentImage) return;

      imageViewerLoadingTimeoutRef.current = window.setTimeout(() => {
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) => (state ? { ...state, showLoadingIndicator: true } : state));
      }, IMAGE_VIEWER_LOADING_INDICATOR_DELAY_MS);

      try {
        const resolved = await resolveTimelineImageSource(currentImage);
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) {
          if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
          return;
        }

        setImageViewer((state) => {
          if (!state) {
            if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
            return state;
          }
          return {
            ...state,
            src: resolved.src,
            ownedSrc: resolved.ownedSrc,
            navigating: false,
            showLoadingIndicator: false,
          };
        });
      } catch {
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) =>
          state ? { ...state, navigating: false, showLoadingIndicator: false } : state
        );
      }
    },
    [
      room,
      activeTimelineSet,
      timeline.linkedTimelines,
      findImageNeighborIndex,
      getTimelineImageEventByIndex,
      resolveTimelineImageSource,
    ]
  );

  const navigateTimelineImage = useCallback(
    async (direction: -1 | 1) => {
      const { current } = imageViewerRef;
      if (!current || current.navigating) return;

      const targetIndex = direction === -1 ? current.prevIndex : current.nextIndex;
      if (typeof targetIndex !== 'number') return;

      const targetImage = getTimelineImageEventByIndex(targetIndex);
      if (!targetImage) {
        setImageViewer((state) => {
          if (!state) return state;
          return direction === -1
            ? { ...state, prevIndex: undefined }
            : { ...state, nextIndex: undefined };
        });
        return;
      }

      const sequence = imageViewerNavSequenceRef.current + 1;
      imageViewerNavSequenceRef.current = sequence;
      if (imageViewerLoadingTimeoutRef.current !== undefined) {
        window.clearTimeout(imageViewerLoadingTimeoutRef.current);
        imageViewerLoadingTimeoutRef.current = undefined;
      }
      setImageViewer((state) =>
        state ? { ...state, navigating: true, showLoadingIndicator: false } : state
      );
      imageViewerLoadingTimeoutRef.current = window.setTimeout(() => {
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) => (state ? { ...state, showLoadingIndicator: true } : state));
      }, IMAGE_VIEWER_LOADING_INDICATOR_DELAY_MS);

      try {
        const resolved = await resolveTimelineImageSource(targetImage);
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) {
          if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
          return;
        }

        const prevIndex = findImageNeighborIndex(targetIndex, -1);
        const nextIndex = findImageNeighborIndex(targetIndex, 1);

        setImageViewer((state) => {
          if (!state) {
            if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
            return state;
          }
          if (state.ownedSrc && state.src) URL.revokeObjectURL(state.src);
          return {
            src: resolved.src,
            alt: targetImage.alt,
            eventId: targetImage.eventId,
            index: targetIndex,
            prevIndex,
            nextIndex,
            ownedSrc: resolved.ownedSrc,
            navigating: false,
            showLoadingIndicator: false,
            metadata: getTimelineImageViewerMetadata(targetImage),
          };
        });
      } catch {
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) =>
          state ? { ...state, navigating: false, showLoadingIndicator: false } : state
        );
      }
    },
    [findImageNeighborIndex, getTimelineImageEventByIndex, resolveTimelineImageSource]
  );

  const handleImageViewerPrev = useCallback(() => {
    navigateTimelineImage(-1);
  }, [navigateTimelineImage]);
  const handleImageViewerNext = useCallback(() => {
    navigateTimelineImage(1);
  }, [navigateTimelineImage]);

  const handleImageViewerClose = useCallback(() => {
    imageViewerNavSequenceRef.current += 1;
    if (imageViewerLoadingTimeoutRef.current !== undefined) {
      window.clearTimeout(imageViewerLoadingTimeoutRef.current);
      imageViewerLoadingTimeoutRef.current = undefined;
    }
    setImageViewer((current) => {
      if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
      return null;
    });
  }, []);

  const getHiddenMediaSnapshot = useHiddenMediaSnapshot();
  const timelineImageGalleryEntries = useMemo<
    { index: number; item: ImageViewerGalleryItem; eventId: string }[]
  >(() => {
    if (!imageViewer) return [];

    // Read the hidden-media set once, here, at viewer-open time — never
    // subscribed reactively, so the timeline isn't re-rendered on toggles.
    const hidden = getHiddenMediaSnapshot();
    const entries: { index: number; item: ImageViewerGalleryItem; eventId: string }[] = [];
    for (let index = 0; index < eventsLength; index += 1) {
      const imageEvent = getTimelineImageEventByIndex(index);
      if (imageEvent) {
        const spoiler =
          imageEvent.markedAsSpoiler === true ||
          hidden.has(hiddenMediaKey(imageEvent.url)) ||
          (typeof imageEvent.senderId === 'string' &&
            hidden.has(hiddenUserMediaKey(imageEvent.senderId)));
        entries.push({
          index,
          eventId: imageEvent.eventId,
          item: {
            id: imageEvent.eventId,
            alt: imageEvent.alt,
            spoiler,
            resolveThumbnail: () => resolveTimelineImageThumbnail(imageEvent),
          },
        });
      }
    }
    return entries;
  }, [
    imageViewer,
    eventsLength,
    getTimelineImageEventByIndex,
    resolveTimelineImageThumbnail,
    getHiddenMediaSnapshot,
  ]);

  const timelineImageGalleryItems = useMemo(
    () => timelineImageGalleryEntries.map((entry) => entry.item),
    [timelineImageGalleryEntries]
  );

  const timelineImageIndexByEventId = useMemo(() => {
    const map = new Map<string, number>();
    timelineImageGalleryEntries.forEach((entry) => {
      map.set(entry.eventId, entry.index);
    });
    return map;
  }, [timelineImageGalleryEntries]);

  const handleTimelineGallerySelect = useCallback(
    async (targetEventId: string) => {
      const { current } = imageViewerRef;
      if (!current || current.eventId === targetEventId) return;

      const targetIndex = timelineImageIndexByEventId.get(targetEventId);
      if (typeof targetIndex !== 'number') return;

      const targetImage = getTimelineImageEventByIndex(targetIndex);
      if (!targetImage) return;

      const sequence = imageViewerNavSequenceRef.current + 1;
      imageViewerNavSequenceRef.current = sequence;
      if (imageViewerLoadingTimeoutRef.current !== undefined) {
        window.clearTimeout(imageViewerLoadingTimeoutRef.current);
        imageViewerLoadingTimeoutRef.current = undefined;
      }
      setImageViewer((state) =>
        state
          ? {
              ...state,
              alt: targetImage.alt,
              eventId: targetImage.eventId,
              index: targetIndex,
              prevIndex: findImageNeighborIndex(targetIndex, -1),
              nextIndex: findImageNeighborIndex(targetIndex, 1),
              navigating: true,
              showLoadingIndicator: false,
              metadata: getTimelineImageViewerMetadata(targetImage),
            }
          : state
      );
      imageViewerLoadingTimeoutRef.current = window.setTimeout(() => {
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) => (state ? { ...state, showLoadingIndicator: true } : state));
      }, IMAGE_VIEWER_LOADING_INDICATOR_DELAY_MS);

      try {
        const resolved = await resolveTimelineImageSource(targetImage);
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) {
          if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
          return;
        }

        const prevIndex = findImageNeighborIndex(targetIndex, -1);
        const nextIndex = findImageNeighborIndex(targetIndex, 1);
        setImageViewer((state) => {
          if (!state) {
            if (resolved.ownedSrc) URL.revokeObjectURL(resolved.src);
            return state;
          }
          if (state.ownedSrc && state.src) URL.revokeObjectURL(state.src);
          return {
            src: resolved.src,
            alt: targetImage.alt,
            eventId: targetImage.eventId,
            index: targetIndex,
            prevIndex,
            nextIndex,
            ownedSrc: resolved.ownedSrc,
            navigating: false,
            showLoadingIndicator: false,
            metadata: getTimelineImageViewerMetadata(targetImage),
          };
        });
      } catch {
        if (imageViewerLoadingTimeoutRef.current !== undefined) {
          window.clearTimeout(imageViewerLoadingTimeoutRef.current);
          imageViewerLoadingTimeoutRef.current = undefined;
        }
        if (imageViewerNavSequenceRef.current !== sequence) return;
        setImageViewer((state) =>
          state ? { ...state, navigating: false, showLoadingIndicator: false } : state
        );
      }
    },
    [
      findImageNeighborIndex,
      getTimelineImageEventByIndex,
      resolveTimelineImageSource,
      timelineImageIndexByEventId,
    ]
  );

  useEffect(
    () => () => {
      if (imageViewerLoadingTimeoutRef.current !== undefined) {
        window.clearTimeout(imageViewerLoadingTimeoutRef.current);
      }
      const { current } = imageViewerRef;
      if (current?.ownedSrc && current.src) URL.revokeObjectURL(current.src);
    },
    []
  );

  const loadEventTimeline = useEventTimelineLoader(
    mx,
    room,
    activeTimelineSet,
    useCallback(
      (evtId, lTimelines, evtAbsIndex) => {
        if (!alive()) return;
        const evLength = getTimelinesEventsCount(lTimelines);
        if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
          window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
          pendingLinkedEventRetryTimeoutRef.current = undefined;
        }
        pendingLinkedEventRetriesRef.current = 0;
        setPendingLinkedEventId((current) => (current === evtId ? undefined : current));

        setFocusItem({
          eventId: evtId,
          index: evtAbsIndex,
          scrollTo: true,
          highlight: evtId !== readUptoEventIdRef.current,
        });
        setTimeline({
          linkedTimelines: lTimelines,
          range: {
            start: Math.max(evtAbsIndex - PAGINATION_LIMIT, 0),
            end: Math.min(evtAbsIndex + PAGINATION_LIMIT, evLength),
          },
        });
      },
      [alive]
    ),
    useCallback(
      (evtId) => {
        if (!alive()) return;
        if (threadMode && eventId === evtId) {
          setPendingLinkedEventId(evtId);
          return;
        }
        if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
          window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
          pendingLinkedEventRetryTimeoutRef.current = undefined;
        }
        pendingLinkedEventRetriesRef.current = 0;
        setPendingLinkedEventId(undefined);
        setTimeline(getInitialTimeline(room, activeTimelineSet));
        scrollToBottomRef.current.count += 1;
        scrollToBottomRef.current.smooth = false;
      },
      [alive, room, activeTimelineSet, threadMode, eventId]
    )
  );

  useEffect(() => {
    if (threadMode) return undefined;

    const trackedDecryptionListeners = new Map<
      string,
      {
        mEvent: MatrixEvent;
        listener: () => void;
      }
    >();

    const watchPreviewEventDecryption = (mEvent?: MatrixEvent | null) => {
      if (!mEvent) return;
      const mEventId = mEvent.getId();
      if (!mEventId) return;
      if (mEvent.getType() !== 'm.room.encrypted' && !mEvent.isDecryptionFailure()) return;
      if (!trackedDecryptionListeners.has(mEventId)) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          trackedDecryptionListeners.delete(mEventId);
          refreshThreadPreviews();
        };
        trackedDecryptionListeners.set(mEventId, { mEvent, listener: handleDecrypted });
        mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
      }
      mx.decryptEventIfNeeded(mEvent)
        .then(() => {
          // A decryption that completes here also emits `Decrypted`, which the
          // listener above turns into a refresh. Only refresh when the event
          // actually became readable: one that was already a decryption
          // failure (or could not be attempted) is unchanged, and a refresh
          // would just re-render the whole timeline for nothing.
          if (mEvent.getType() === 'm.room.encrypted' || mEvent.isDecryptionFailure()) return;
          refreshThreadPreviews();
        })
        .catch(() => {
          // ignore decryption failures for timeline previews
        });
    };

    const watchThreadPreviewDecryption = (msgThread?: Thread | null) => {
      if (!msgThread) return;
      watchPreviewEventDecryption(msgThread.rootEvent);
      watchPreviewEventDecryption(msgThread.lastReply() ?? msgThread.replyToEvent);
    };

    room.getThreads().forEach(watchThreadPreviewDecryption);

    const handleThreadRefresh = (msgThread: Thread) => {
      watchThreadPreviewDecryption(msgThread);
      refreshThreadPreviews();
    };

    const handleThreadNewReply = (msgThread: Thread, mEvent: MatrixEvent) => {
      watchThreadPreviewDecryption(msgThread);
      watchPreviewEventDecryption(mEvent);
      refreshThreadPreviews();
    };

    room.on(ThreadEvent.Update, handleThreadRefresh);
    room.on(ThreadEvent.NewReply, handleThreadNewReply);
    room.on(ThreadEvent.New, handleThreadRefresh);
    room.on(ThreadEvent.Delete, handleThreadRefresh);

    return () => {
      trackedDecryptionListeners.forEach(({ mEvent, listener }) => {
        mEvent.removeListener(MatrixEventEvent.Decrypted, listener);
      });
      trackedDecryptionListeners.clear();
      room.removeListener(ThreadEvent.Update, handleThreadRefresh);
      room.removeListener(ThreadEvent.NewReply, handleThreadNewReply);
      room.removeListener(ThreadEvent.New, handleThreadRefresh);
      room.removeListener(ThreadEvent.Delete, handleThreadRefresh);
    };
  }, [room, threadMode, mx, refreshThreadPreviews]);

  // Keep the room's native Poll model fed from live events so open polls update
  // tallies / close state in real time (the SDK does not do this on live sync).
  useRoomPolls(room);

  useLiveEventArrive(
    room,
    useCallback(
      (mEvt: MatrixEvent) => {
        const trackLiveEncryptedEventDecryption = () => {
          const incomingEventId = mEvt.getId();
          if (!incomingEventId) return;
          if (mEvt.getType() !== MessageEvent.RoomMessageEncrypted) return;
          if (trackedLiveDecryptionListenersRef.current.has(incomingEventId)) return;

          const handleDecrypted = () => {
            if (mEvt.getType() === MessageEvent.RoomMessageEncrypted) return;

            mEvt.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
            trackedLiveDecryptionListenersRef.current.delete(incomingEventId);

            if (!atLiveEndRef.current) return;
            if (!followingLiveRef.current) return;
            if (!activeTimelineSet.findEventById(incomingEventId)) return;

            scheduleTimelineDecryptFollow();
          };

          trackedLiveDecryptionListenersRef.current.set(incomingEventId, {
            mEvent: mEvt,
            listener: handleDecrypted,
          });
          mEvt.on(MatrixEventEvent.Decrypted, handleDecrypted);
        };

        if (threadMode) {
          const incomingEventId = mEvt.getId();
          const inActiveThreadTimeline = !!(
            incomingEventId && activeTimelineSet.findEventById(incomingEventId)
          );
          if (!inActiveThreadTimeline) {
            return;
          }

          if (
            thread?.id &&
            followingLiveRef.current &&
            document.hasFocus() &&
            mEvt.getSender() !== mx.getUserId()
          ) {
            requestAnimationFrame(() =>
              markAsRead(mx, room.roomId, hideActivity, {
                threadId: thread.id,
              })
            );
          }
          if (!unreadInfo && mEvt.getSender() !== mx.getUserId()) {
            setUnreadInfo(getContextUnreadInfo());
          }
          if (followingLiveRef.current) {
            trackLiveEncryptedEventDecryption();
            scrollToBottomRef.current.count += 1;
            scrollToBottomRef.current.smooth = true;

            setTimeline((ct) => ({
              ...ct,
              range: getLiveEndPinnedRange(ct.range, ct.linkedTimelines),
            }));
            return;
          }

          setTimeline((ct) => ({ ...ct }));
          return;
        }
        if (mEvt.threadRootId || isThreadFallbackRelation(mEvt)) {
          refreshThreadPreviews();
          return;
        }
        // if user is at bottom of timeline
        // keep paginating timeline and conditionally mark as read
        // otherwise we update timeline without paginating
        // so timeline can be updated with evt like: edits, reactions etc
        if (followingLiveRef.current) {
          trackLiveEncryptedEventDecryption();
          if (document.hasFocus() && (!unreadInfo || mEvt.getSender() === mx.getUserId())) {
            // Check if the document is in focus (user is actively viewing the app),
            // and either there are no unread messages or the latest message is from the current user.
            // If either condition is met, trigger the markAsRead function to send a read receipt.
            requestAnimationFrame(() => markAsRead(mx, mEvt.getRoomId()!, hideActivity));
          }

          if (!document.hasFocus() && !unreadInfo) {
            setUnreadInfo(getContextUnreadInfo());
          }

          scrollToBottomRef.current.count += 1;
          scrollToBottomRef.current.smooth = true;

          setTimeline((ct) => ({
            ...ct,
            range: getLiveEndPinnedRange(ct.range, ct.linkedTimelines),
          }));
          return;
        }
        setTimeline((ct) => ({ ...ct }));
        if (!unreadInfo) {
          setUnreadInfo(getContextUnreadInfo());
        }
      },
      [
        mx,
        room,
        unreadInfo,
        hideActivity,
        threadMode,
        thread,
        getContextUnreadInfo,
        activeTimelineSet,
        refreshThreadPreviews,
        scheduleTimelineDecryptFollow,
      ]
    )
  );

  const handleOpenEvent = useCallback(
    async (
      evtId: string,
      highlight = true,
      onScroll: ((scrolled: boolean) => void) | undefined = undefined
    ) => {
      const evtTimeline = getEventTimeline(room, evtId, activeTimelineSet);
      const absoluteIndex =
        evtTimeline && getEventIdAbsoluteIndex(timeline.linkedTimelines, evtTimeline, evtId);

      if (typeof absoluteIndex === 'number') {
        const scrolled = scrollToItem(absoluteIndex, {
          behavior: 'smooth',
          align: 'center',
          stopInView: true,
        });
        if (onScroll) onScroll(scrolled);
        setFocusItem({
          eventId: evtId,
          index: absoluteIndex,
          scrollTo: false,
          highlight,
        });
      } else {
        setTimeline(getEmptyTimeline());
        loadEventTimeline(evtId);
      }
    },
    [room, timeline, scrollToItem, loadEventTimeline, activeTimelineSet]
  );

  useLiveTimelineRefresh(
    room,
    useCallback(() => {
      if (liveTimelineLinked) {
        setTimeline(getInitialTimeline(room, activeTimelineSet));
      }
    }, [room, liveTimelineLinked, activeTimelineSet])
  );

  useEffect(() => {
    const handleTimelineReset: EventTimelineSetHandlerMap[RoomEvent.TimelineReset] = (
      eventRoom,
      timelineSet
    ) => {
      if (eventRoom?.roomId !== room.roomId) return;
      if (timelineSet !== activeTimelineSet) return;

      setTimeline(getInitialTimeline(room, activeTimelineSet));
      if (threadMode) {
        scrollToBottomRef.current.count += 1;
        scrollToBottomRef.current.smooth = false;
      }
    };

    room.on(RoomEvent.TimelineReset, handleTimelineReset);
    return () => {
      room.removeListener(RoomEvent.TimelineReset, handleTimelineReset);
    };
  }, [room, activeTimelineSet, threadMode]);

  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return undefined;

    const handleScroll = () => {
      syncTimelineScrollMetrics();
      const pinnedToBottom = isScrollElementPinnedToBottom(scrollElement);

      if (pendingAutoFollowRef.current) {
        completeAutoFollow(followRequestIdRef.current);
        return;
      }

      if (!pinnedToBottom) {
        clearAtBottomFalseTimeout();
        setAtBottom(false);
        setFollowingLive(false);
        return;
      }

      completeAutoFollow();
    };

    syncTimelineScrollMetrics();
    scrollElement.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      scrollElement.removeEventListener('scroll', handleScroll);
    };
  }, [
    clearAtBottomFalseTimeout,
    completeAutoFollow,
    getScrollElement,
    isScrollElementPinnedToBottom,
    syncTimelineScrollMetrics,
  ]);

  useEffect(() => {
    completeAutoFollow();
  }, [completeAutoFollow, liveTimelineLinked, rangeAtEnd]);

  // Stay at bottom when room editor resize
  useResizeObserver(
    useMemo(() => {
      let mounted = false;
      return (entries) => {
        if (!mounted) {
          // skip initial mounting call
          mounted = true;
          return;
        }
        if (!roomInputRef.current) return;
        const editorBaseEntry = getResizeObserverEntry(roomInputRef.current, entries);
        const scrollElement = getScrollElement();
        if (!editorBaseEntry || !scrollElement) return;

        if (followingLiveRef.current) {
          const requestId = startAutoFollow();
          scrollToBottom(scrollElement);
          scheduleAutoFollowConfirmation(requestId);
        }
        syncTimelineScrollMetrics();
      };
    }, [
      getScrollElement,
      roomInputRef,
      scheduleAutoFollowConfirmation,
      startAutoFollow,
      syncTimelineScrollMetrics,
    ]),
    useCallback(() => roomInputRef.current, [roomInputRef])
  );

  useResizeObserver(
    useMemo(
      () => (entries) => {
        if (!scrollRef.current) return;
        const scrollEntry = getResizeObserverEntry(scrollRef.current, entries);
        if (!scrollEntry) return;

        const nextHeight = Math.round(
          scrollEntry.contentRect.height || scrollRef.current.offsetHeight
        );
        setScrollViewportHeight((current) => (current === nextHeight ? current : nextHeight));

        // The composer-resize observer above only re-pins when the editor's own
        // height changes. When the scroll viewport itself shrinks or grows —
        // e.g. the soft keyboard opening resizes the WebView on mobile — the
        // composer height is unchanged, so without this the bottom of the
        // timeline ends up hidden behind the composer (looks like the chat
        // scrolled up). Re-pin to the latest message if we were following live.
        const scrollElement = getScrollElement();
        if (scrollElement && followingLiveRef.current) {
          const requestId = startAutoFollow();
          scrollToBottom(scrollElement);
          scheduleAutoFollowConfirmation(requestId);
          syncTimelineScrollMetrics();
        }
      },
      [getScrollElement, startAutoFollow, scheduleAutoFollowConfirmation, syncTimelineScrollMetrics]
    ),
    useCallback(() => scrollRef.current, [])
  );

  // Keep the live timeline pinned when async content expands after initial render
  useResizeObserver(
    useMemo(() => {
      let mounted = false;

      return (entries) => {
        if (!timelineContentRef.current) return;
        const timelineContentEntry = getResizeObserverEntry(timelineContentRef.current, entries);
        const scrollElement = getScrollElement();
        if (!timelineContentEntry || !scrollElement) return;

        const previousMetrics = timelineScrollMetricsRef.current;
        const nextMetrics = {
          scrollTop: Math.round(scrollElement.scrollTop),
          scrollHeight: Math.round(scrollElement.scrollHeight),
          viewHeight: Math.round(scrollElement.offsetHeight),
        };
        timelineScrollMetricsRef.current = nextMetrics;

        if (!mounted) {
          mounted = true;
          return;
        }

        const heightIncreased = nextMetrics.scrollHeight > previousMetrics.scrollHeight;
        const wasPinnedToBottom =
          previousMetrics.scrollHeight - previousMetrics.viewHeight - previousMetrics.scrollTop <=
          2;

        if (!heightIncreased || !wasPinnedToBottom) {
          if (
            focusItem?.highlight &&
            focusedEventViewportOffsetRef.current?.eventId === focusItem.eventId
          ) {
            if (focusPreserveRafRef.current !== undefined) {
              cancelAnimationFrame(focusPreserveRafRef.current);
            }
            focusPreserveRafRef.current = requestAnimationFrame(() => {
              focusPreserveRafRef.current = undefined;
              const focusedElement = getMessageElementById(focusItem.eventId);
              const previousFocusedOffset = focusedEventViewportOffsetRef.current;
              if (!focusedElement || !previousFocusedOffset) return;

              const currentTop = focusedElement.offsetTop - scrollElement.scrollTop;
              const delta = currentTop - previousFocusedOffset.top;
              if (delta !== 0) {
                scrollElement.scrollTop += delta;
              }
              syncTimelineScrollMetrics();
              focusedEventViewportOffsetRef.current = {
                eventId: focusItem.eventId,
                top: focusedElement.offsetTop - scrollElement.scrollTop,
              };
            });
          }
          return;
        }

        if (timelineResizeSyncRafRef.current !== undefined) {
          cancelAnimationFrame(timelineResizeSyncRafRef.current);
        }
        timelineResizeSyncRafRef.current = requestAnimationFrame(() => {
          timelineResizeSyncRafRef.current = undefined;
          const requestId = startAutoFollow();
          scrollToBottom(scrollElement);
          syncTimelineScrollMetrics();
          scheduleAutoFollowConfirmation(requestId);
        });
      };
    }, [
      focusItem,
      getMessageElementById,
      getScrollElement,
      scheduleAutoFollowConfirmation,
      startAutoFollow,
      syncTimelineScrollMetrics,
    ]),
    useCallback(() => timelineContentRef.current, [])
  );

  const tryAutoMarkAsRead = useCallback(() => {
    if (threadMode) {
      if (thread?.id) {
        requestAnimationFrame(() =>
          markAsRead(mx, room.roomId, hideActivity, {
            threadId: thread.id,
          })
        );
      }
      return;
    }
    const readUptoEventId = readUptoEventIdRef.current;
    if (!readUptoEventId) {
      requestAnimationFrame(() => markAsRead(mx, room.roomId, hideActivity));
      return;
    }
    const evtTimeline = getEventTimeline(room, readUptoEventId, activeTimelineSet);
    const latestTimeline = evtTimeline && getFirstLinkedTimeline(evtTimeline, Direction.Forward);
    if (latestTimeline === getLiveTimeline(room, activeTimelineSet)) {
      requestAnimationFrame(() => markAsRead(mx, room.roomId, hideActivity));
    }
  }, [mx, room, hideActivity, threadMode, activeTimelineSet, thread]);

  useEffect(() => {
    if (!threadMode || !thread?.id) return;
    requestAnimationFrame(() =>
      markAsRead(mx, room.roomId, hideActivity, {
        threadId: thread.id,
      })
    );
  }, [mx, room.roomId, hideActivity, threadMode, thread?.id]);

  useEffect(() => {
    const handleReceipt: RoomEventHandlerMap[RoomEvent.Receipt] = (mEvent, eventRoom) => {
      if (!eventRoom || eventRoom.roomId !== room.roomId) return;
      const myUserId = mx.getUserId();
      if (!myUserId) return;

      const content = mEvent.getContent<ReceiptContent>();
      const isMyReceipt = Object.keys(content).find((receiptEventId) =>
        (Object.keys(content[receiptEventId]) as ReceiptType[]).find(
          (receiptType) => content[receiptEventId][receiptType][myUserId]
        )
      );
      if (!isMyReceipt) return;

      if (threadMode) {
        if (!thread?.id) return;
        const threadUnreadTotal = room.getThreadUnreadNotificationCount(
          thread.id,
          NotificationCountType.Total
        );
        const threadUnreadHighlight = room.getThreadUnreadNotificationCount(
          thread.id,
          NotificationCountType.Highlight
        );
        setUnreadInfo(
          threadUnreadTotal > 0 || threadUnreadHighlight > 0 ? getContextUnreadInfo() : undefined
        );
        return;
      }

      setUnreadInfo(unread ? getContextUnreadInfo() : undefined);
    };
    room.on(RoomEvent.Receipt, handleReceipt);
    return () => {
      room.removeListener(RoomEvent.Receipt, handleReceipt);
    };
  }, [mx, room, unread, threadMode, thread?.id, getContextUnreadInfo]);

  useIntersectionObserver(
    useCallback(
      (entries) => {
        const target = atBottomAnchorRef.current;
        if (!target) return;
        const targetEntry = getIntersectionObserverEntry(target, entries);
        if (targetEntry?.isIntersecting) {
          clearAtBottomFalseTimeout();
          if (completeAutoFollow() && document.hasFocus()) {
            tryAutoMarkAsRead();
          }
        } else if (targetEntry && !pendingAutoFollowRef.current) {
          clearAtBottomFalseTimeout();
          atBottomFalseTimeoutRef.current = window.setTimeout(() => {
            atBottomFalseTimeoutRef.current = undefined;
            if (pendingAutoFollowRef.current) return;
            if (completeAutoFollow()) return;
            setAtBottom(false);
            setFollowingLive(false);
          }, 1000);
        }
      },
      [clearAtBottomFalseTimeout, completeAutoFollow, tryAutoMarkAsRead]
    ),
    useCallback(
      () => ({
        root: getScrollElement(),
        rootMargin: '100px',
      }),
      [getScrollElement]
    ),
    useCallback(() => atBottomAnchorRef.current, [])
  );

  useDocumentFocusChange(
    useCallback(
      (inFocus) => {
        if (threadMode) return;
        if (inFocus && atBottomRef.current) {
          tryAutoMarkAsRead();
        }
      },
      [tryAutoMarkAsRead, threadMode]
    )
  );

  // Handle up arrow edit
  useKeyDown(
    window,
    useCallback(
      (evt) => {
        if (
          isKeyHotkey('arrowup', evt) &&
          editableActiveElement() &&
          document.activeElement?.getAttribute('data-editable-name') === 'RoomInput' &&
          isEmptyEditor(editor)
        ) {
          const editableEvt = getLatestEditableEvt(
            getLiveTimeline(room, activeTimelineSet),
            (mEvt) => canEditEvent(mx, mEvt)
          );
          const editableEvtId = editableEvt?.getId();
          if (!editableEvtId) return;
          setEditId(editableEvtId);
          evt.preventDefault();
        }
      },
      [mx, room, editor, activeTimelineSet]
    )
  );

  useEffect(() => {
    if (eventId) {
      if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
        window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
        pendingLinkedEventRetryTimeoutRef.current = undefined;
      }
      pendingLinkedEventRetriesRef.current = 0;
      setPendingLinkedEventId(eventId);
      setTimeline(getEmptyTimeline());
      loadEventTimeline(eventId);
      return;
    }
    if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
      window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
      pendingLinkedEventRetryTimeoutRef.current = undefined;
    }
    pendingLinkedEventRetriesRef.current = 0;
    setPendingLinkedEventId(undefined);
  }, [eventId, loadEventTimeline]);

  useEffect(() => {
    if (!threadMode || !eventId || pendingLinkedEventId !== eventId) return undefined;

    let disposed = false;

    const scheduleRetry = () => {
      pendingLinkedEventRetryTimeoutRef.current = window.setTimeout(async () => {
        pendingLinkedEventRetryTimeoutRef.current = undefined;
        if (disposed || !alive()) return;

        if (pendingLinkedEventRetriesRef.current >= LINKED_EVENT_MAX_RETRIES) {
          pendingLinkedEventRetriesRef.current = 0;
          setPendingLinkedEventId(undefined);
          setTimeline(getInitialTimeline(room, activeTimelineSet));
          scrollToBottomRef.current.count += 1;
          scrollToBottomRef.current.smooth = false;
          return;
        }

        pendingLinkedEventRetriesRef.current += 1;
        const loaded = await loadEventTimeline(eventId);
        if (disposed || !alive() || loaded) return;
        scheduleRetry();
      }, LINKED_EVENT_RETRY_DELAY_MS);
    };

    scheduleRetry();

    return () => {
      disposed = true;
      if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
        window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
        pendingLinkedEventRetryTimeoutRef.current = undefined;
      }
    };
  }, [
    threadMode,
    eventId,
    pendingLinkedEventId,
    alive,
    loadEventTimeline,
    room,
    activeTimelineSet,
  ]);

  // Scroll to bottom on initial timeline load
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (scrollEl) {
      const requestId = startAutoFollow();
      scrollToBottom(scrollEl);
      syncTimelineScrollMetrics();
      scheduleAutoFollowConfirmation(requestId);
    }
  }, [scheduleAutoFollowConfirmation, startAutoFollow, syncTimelineScrollMetrics]);

  // Grow the first-commit window (INITIAL_RENDER_WINDOW) to PAGINATION_LIMIT
  // right after the first paint. Only done while the timeline still is that
  // initial live-end window and the view is following the live end. If the
  // mount scrolled up to the read marker instead, the paginator's back anchor
  // grows the window with scroll restoration as the user scrolls, exactly as it
  // does beyond PAGINATION_LIMIT. Either way the window is "settled" once this
  // runs and the back anchor starts being observed.
  //
  // Scheduled on an animation frame so it lands after the first paint, with a
  // timer fallback: a hidden or occluded window never runs animation frames,
  // and without the fallback the back anchor would stay unobserved (no back
  // pagination, no server fetch) until the window became visible.
  useEffect(() => {
    if (initialWindowSettled || initialRenderLimit === undefined) return undefined;
    let frame: number | undefined;
    let timer: number | undefined;
    const cancel = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
      frame = undefined;
      timer = undefined;
    };
    const settle = () => {
      cancel();
      setInitialWindowSettled(true);
      if (!atLiveEndRef.current || !followingLiveRef.current) return;
      setTimeline((ct) => {
        const count = getTimelinesEventsCount(ct.linkedTimelines);
        const grownStart = Math.max(count - PAGINATION_LIMIT, 0);
        const stillInitialWindow =
          ct.range.end === count && ct.range.start === Math.max(count - initialRenderLimit, 0);
        if (!stillInitialWindow || ct.range.start === grownStart) return ct;
        // Rows get prepended above the viewport, so re-pin to the bottom in the
        // same commit. Bumped here rather than before dispatch so it happens
        // only when the growth is actually applied to the latest state.
        scrollToBottomRef.current.count += 1;
        scrollToBottomRef.current.smooth = false;
        perfMeasure('room-switch:grown', 'nav-grow', true);
        return {
          linkedTimelines: ct.linkedTimelines,
          range: { start: grownStart, end: count },
        };
      });
    };
    frame = requestAnimationFrame(settle);
    timer = window.setTimeout(settle, 300);
    return cancel;
  }, [initialRenderLimit, initialWindowSettled]);

  useEffect(() => {
    if (timeline.range.end <= eventsLength) {
      return;
    }

    setTimeline((ct) => {
      if (ct.range.end <= getTimelinesEventsCount(ct.linkedTimelines)) {
        return ct;
      }

      return {
        ...ct,
        range: getLiveEndPinnedRange(ct.range, ct.linkedTimelines),
      };
    });
  }, [eventsLength, timeline.range.end]);

  // if live timeline is linked and unreadInfo change
  // Scroll to last read message
  useLayoutEffect(() => {
    const { readUptoEventId, inLiveTimeline, scrollTo } = unreadInfo ?? {};
    if (readUptoEventId && inLiveTimeline && scrollTo) {
      const linkedTimelines = getLinkedTimelines(getLiveTimeline(room, activeTimelineSet));
      const evtTimeline = getEventTimeline(room, readUptoEventId, activeTimelineSet);
      const absoluteIndex =
        evtTimeline && getEventIdAbsoluteIndex(linkedTimelines, evtTimeline, readUptoEventId);
      if (typeof absoluteIndex === 'number') {
        scrollToItem(absoluteIndex, {
          behavior: 'instant',
          align: 'start',
          stopInView: true,
        });
      }
    }
  }, [room, unreadInfo, scrollToItem, activeTimelineSet]);

  // scroll to focused message
  useLayoutEffect(() => {
    if (!focusItem) return undefined;

    if (focusItem.scrollTo) {
      scrollToItem(focusItem.index, {
        behavior: 'instant',
        align: 'center',
        stopInView: true,
      });

      // Convert the initial jump into a persistent highlighted focus target so
      // later pagination/range updates can keep the same event pinned in view.
      setFocusItem((currentItem) => {
        if (currentItem !== focusItem) return currentItem;
        return {
          ...currentItem,
          scrollTo: false,
        };
      });
    }

    const timeoutId = window.setTimeout(() => {
      if (!alive()) return;
      setFocusItem((currentItem) => {
        if (currentItem === focusItem) return undefined;
        return currentItem;
      });
    }, 2000);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [alive, focusItem, scrollToItem]);

  useLayoutEffect(() => {
    if (!focusItem?.highlight || focusItem.scrollTo) {
      syncFocusedEventViewportOffset();
      return;
    }

    const focusedElement = getMessageElementById(focusItem.eventId);
    if (!focusedElement) return;

    scrollToElement(focusedElement, {
      behavior: 'instant',
      align: 'center',
      stopInView: false,
    });
    syncTimelineScrollMetrics();
    syncFocusedEventViewportOffset();
  }, [
    focusItem,
    getMessageElementById,
    scrollToElement,
    syncFocusedEventViewportOffset,
    syncTimelineScrollMetrics,
    timeline.range.end,
    timeline.range.start,
  ]);

  // scroll to bottom of timeline
  const scrollToBottomCount = scrollToBottomRef.current.count;
  useLayoutEffect(() => {
    if (scrollToBottomCount > 0) {
      const scrollEl = scrollRef.current;
      if (scrollEl) {
        const requestId = startAutoFollow();
        scrollToBottom(scrollEl, scrollToBottomRef.current.smooth ? 'smooth' : 'instant');
        syncTimelineScrollMetrics();
        scheduleAutoFollowConfirmation(requestId);
      }
    }
  }, [
    scheduleAutoFollowConfirmation,
    scrollToBottomCount,
    startAutoFollow,
    syncTimelineScrollMetrics,
  ]);

  useEffect(
    () => () => {
      trackedLiveDecryptionListenersRef.current.forEach(({ mEvent, listener }) => {
        mEvent.removeListener(MatrixEventEvent.Decrypted, listener);
      });
      trackedLiveDecryptionListenersRef.current.clear();
      clearAtBottomFalseTimeout();
      clearAutoFollowTimeout();
      if (autoFollowConfirmRafRef.current !== undefined) {
        cancelAnimationFrame(autoFollowConfirmRafRef.current);
      }
      if (timelineResizeSyncRafRef.current !== undefined) {
        cancelAnimationFrame(timelineResizeSyncRafRef.current);
      }
      if (timelineDecryptFollowRafRef.current !== undefined) {
        cancelAnimationFrame(timelineDecryptFollowRafRef.current);
      }
      if (focusPreserveRafRef.current !== undefined) {
        cancelAnimationFrame(focusPreserveRafRef.current);
      }
      if (pendingLinkedEventRetryTimeoutRef.current !== undefined) {
        window.clearTimeout(pendingLinkedEventRetryTimeoutRef.current);
        pendingLinkedEventRetryTimeoutRef.current = undefined;
      }
    },
    [clearAtBottomFalseTimeout, clearAutoFollowTimeout]
  );

  // Remove unreadInfo on mark as read
  useEffect(() => {
    if (threadMode) {
      if (!thread?.id) return;
      const threadUnreadTotal = room.getThreadUnreadNotificationCount(
        thread.id,
        NotificationCountType.Total
      );
      const threadUnreadHighlight = room.getThreadUnreadNotificationCount(
        thread.id,
        NotificationCountType.Highlight
      );
      if (threadUnreadTotal <= 0 && threadUnreadHighlight <= 0) {
        setUnreadInfo(undefined);
      }
      return;
    }
    if (!unread) {
      setUnreadInfo(undefined);
    }
  }, [unread, threadMode, thread?.id, room]);

  // scroll out of view msg editor in view.
  useEffect(() => {
    if (editId) {
      const editMsgElement =
        (scrollRef.current?.querySelector(`[data-message-id="${editId}"]`) as HTMLElement) ??
        undefined;
      if (editMsgElement) {
        scrollToElement(editMsgElement, {
          align: 'center',
          behavior: 'smooth',
          stopInView: true,
        });
      }
    }
  }, [scrollToElement, editId]);

  const handleJumpToLatest = () => {
    if (eventId && !threadMode) {
      navigateRoom(room.roomId, undefined, { replace: true });
    }
    setFollowingLive(true);
    setTimeline(getInitialTimeline(room, activeTimelineSet));
    scrollToBottomRef.current.count += 1;
    scrollToBottomRef.current.smooth = false;
  };

  const handleJumpToUnread = () => {
    if (unreadInfo?.readUptoEventId) {
      setTimeline(getEmptyTimeline());
      loadEventTimeline(unreadInfo.readUptoEventId);
    }
  };

  const handleMarkAsRead = () => {
    if (threadMode && thread?.id) {
      markAsRead(mx, room.roomId, hideActivity, { threadId: thread.id });
      return;
    }
    markAsRead(mx, room.roomId, hideActivity, { clearThreads: true });
  };

  const handleOpenReply: MouseEventHandler = useCallback(
    async (evt) => {
      const targetId = evt.currentTarget.getAttribute('data-event-id');
      if (!targetId) return;
      handleOpenEvent(targetId);
    },
    [handleOpenEvent]
  );

  // Declared after `handleOpenReply` so parsed state events (pinned messages)
  // can embed previews that jump to the event they are about.
  const parseStateEvent = useStateEventParser(room, { onEventClick: handleOpenReply });

  const handleUserClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) {
        console.warn('Button should have "data-user-id" attribute!');
        return;
      }
      openUserRoomProfile(
        room.roomId,
        space?.roomId,
        userId,
        evt.currentTarget.getBoundingClientRect()
      );
    },
    [room, space, openUserRoomProfile]
  );
  const handleUsernameClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) {
        console.warn('Button should have "data-user-id" attribute!');
        return;
      }
      const name = getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId;
      editor.insertNode(
        createMentionElement(
          userId,
          name.startsWith('@') ? name : `@${name}`,
          userId === mx.getUserId()
        )
      );
      ReactEditor.focus(editor);
      moveCursor(editor);
    },
    [mx, room, editor]
  );

  const handleReplyClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt, startThread = false) => {
      const replyId = evt.currentTarget.getAttribute('data-event-id');
      if (!replyId) {
        console.warn('Button should have "data-event-id" attribute!');
        return;
      }
      const replyEvt = activeTimelineSet.findEventById(replyId) ?? room.findEventById(replyId);
      if (!replyEvt) return;
      const editedReply = getEditedEvent(replyId, replyEvt, activeTimelineSet);
      const content: IContent = editedReply?.getContent()['m.new_content'] ?? replyEvt.getContent();
      const body = getEventDisplayBody(replyEvt.getType(), content);
      const formattedBody =
        typeof content.formatted_body === 'string' ? content.formatted_body : undefined;
      const { 'm.relates_to': relation } = startThread
        ? { 'm.relates_to': { rel_type: 'm.thread', event_id: replyId } }
        : replyEvt.getWireContent();
      const senderId = replyEvt.getSender();
      if (senderId && body) {
        setReplyDraft({
          userId: senderId,
          eventId: replyId,
          body,
          formattedBody,
          relation,
        });
        setTimeout(() => ReactEditor.focus(editor), 100);
      }
    },
    [room, setReplyDraft, editor, activeTimelineSet]
  );

  const handleReactionToggle = useCallback(
    (targetEventId: string, key: string, shortcode?: string) => {
      const relations = getEventReactions(activeTimelineSet, targetEventId);
      const allReactions = relations?.getSortedAnnotationsByKey() ?? [];
      const [, reactionsSet] = allReactions.find(([k]) => k === key) ?? [];
      const reactions = reactionsSet ? Array.from(reactionsSet) : [];
      const myReaction = reactions.find(factoryEventSentBy(mx.getUserId()!));

      if (myReaction && !!myReaction?.isRelation()) {
        mx.redactEvent(room.roomId, myReaction.getId()!);
        return;
      }
      const rShortcode =
        shortcode ||
        (reactions.find(eventWithShortcode)?.getContent().shortcode as string | undefined);
      mx.sendEvent(
        room.roomId,
        MessageEvent.Reaction as any,
        getReactionContent(targetEventId, key, rShortcode)
      );
    },
    [mx, room, activeTimelineSet]
  );
  const handleEdit = useCallback(
    (editEvtId?: string) => {
      if (editEvtId) {
        setEditId(editEvtId);
        return;
      }
      setEditId(undefined);
      ReactEditor.focus(editor);
    },
    [editor]
  );

  const renderThreadSummaryImage = useCallback(
    (latestReply: MatrixEvent | undefined, previewImageSize: number) => {
      if (!mediaAutoLoad) return null;
      if (!latestReply) return null;
      const latestContent = latestReply.getContent<IImageContent>();
      if (latestContent?.msgtype !== MsgType.Image) return null;

      const info =
        latestContent.info && typeof latestContent.info === 'object'
          ? (latestContent.info as IImageInfo & IThumbnailContent)
          : undefined;
      const hasThumbnail =
        typeof info?.thumbnail_url === 'string' ||
        (info?.thumbnail_file && typeof info.thumbnail_file.url === 'string');

      const renderThumb = (src: string) => (
        <Box
          shrink="No"
          style={{
            width: previewImageSize,
            height: previewImageSize,
            borderRadius: 6,
            overflow: 'hidden',
          }}
        >
          <img
            src={src}
            alt=""
            loading="lazy"
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: 'block',
            }}
          />
        </Box>
      );
      const renderThumbLoading = () => (
        <Box
          shrink="No"
          alignItems="Center"
          justifyContent="Center"
          style={{
            width: previewImageSize,
            height: previewImageSize,
            borderRadius: 6,
            overflow: 'hidden',
          }}
        >
          <Spinner size="100" variant="Secondary" />
        </Box>
      );

      if (hasThumbnail && info) {
        return (
          <ThumbnailContent
            info={info}
            renderImage={renderThumb}
            renderLoading={renderThumbLoading}
          />
        );
      }

      const mediaMxcUrl = latestContent.file?.url ?? latestContent.url;

      if (latestContent.file && typeof latestContent.file.url === 'string') {
        const fallbackInfo: IThumbnailContent = {
          thumbnail_file: latestContent.file,
          thumbnail_info: {
            mimetype: typeof info?.mimetype === 'string' ? info.mimetype : 'image/jpeg',
          },
        };
        return (
          <ThumbnailContent
            info={fallbackInfo}
            renderImage={renderThumb}
            renderLoading={renderThumbLoading}
          />
        );
      }

      if (typeof mediaMxcUrl === 'string') {
        const thumbSrc = mxcUrlToHttp(
          mx,
          mediaMxcUrl,
          useAuthentication,
          previewImageSize,
          previewImageSize,
          'crop'
        );
        return thumbSrc ? renderThumb(thumbSrc) : null;
      }

      return null;
    },
    [mx, useAuthentication, mediaAutoLoad]
  );

  const renderThreadSummary = useCallback(
    (eventIdToCheck: string) => {
      if (threadMode) return undefined;
      const msgThread = room.getThread(eventIdToCheck);
      if (!msgThread) return undefined;

      const replyCount = msgThread.length;
      if (replyCount < 1) return undefined;
      const latestReply = msgThread.lastReply() ?? msgThread.replyToEvent ?? undefined;
      const latestSender = latestReply?.getSender();
      const latestSenderName =
        latestSender &&
        (getMemberDisplayName(room, latestSender) ?? getMxIdLocalPart(latestSender));
      const latestSenderAvatarMxc = latestSender
        ? getMemberAvatarMxc(room, latestSender)
        : undefined;
      const latestPreview = getThreadPreview(msgThread, 180);
      const threadUnread = room.getThreadUnreadNotificationCount(
        msgThread.id,
        NotificationCountType.Total
      );
      const hasThreadUnread = threadUnread > 0;
      const threadIconSrc = hasThreadUnread ? Icons.ThreadUnread : Icons.Thread;
      const threadIconColor = hasThreadUnread ? color.Success.Main : undefined;
      const threadSummaryHeightPx = 88;
      const threadSummaryVPaddingPx = 10;
      const threadSummaryMaxWidth = toRem(560);
      const threadSummaryHeight = toRem(threadSummaryHeightPx);
      const latestImage = renderThreadSummaryImage(
        latestReply,
        threadSummaryHeightPx - threadSummaryVPaddingPx * 2
      );

      return (
        <Box style={{ marginTop: config.space.S200 }}>
          <Chip
            as="button"
            variant="SurfaceVariant"
            size="500"
            radii="400"
            style={{
              height: threadSummaryHeight,
              minHeight: threadSummaryHeight,
              width: 'fit-content',
              maxWidth: `min(100%, ${threadSummaryMaxWidth})`,
              alignItems: 'stretch',
              overflow: 'hidden',
            }}
            onClick={(evt) => {
              evt.stopPropagation();
              openThread(msgThread.id);
            }}
          >
            <Box alignItems="Center" gap="300" style={{ minWidth: 0, height: '100%' }}>
              <Box
                grow="Yes"
                direction="Column"
                style={{
                  minWidth: 0,
                  height: '100%',
                  paddingTop: toRem(threadSummaryVPaddingPx),
                  paddingBottom: toRem(threadSummaryVPaddingPx),
                  boxSizing: 'border-box',
                }}
              >
                <Box alignItems="Center" gap="200" style={{ minHeight: config.lineHeight.T200 }}>
                  <Icon
                    src={threadIconSrc}
                    size="100"
                    style={threadIconColor ? { color: threadIconColor } : undefined}
                    aria-label={hasThreadUnread ? `${threadUnread} unread in thread` : undefined}
                  />
                  <Text size="T200" priority="300" truncate>
                    {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
                  </Text>
                  {latestSender && (
                    <Avatar size="200" radii={avatarRadii}>
                      <UserAvatar
                        userId={latestSender}
                        src={
                          latestSenderAvatarMxc
                            ? mxcUrlToHttp(
                                mx,
                                latestSenderAvatarMxc,
                                useAuthentication,
                                32,
                                32,
                                'crop'
                              ) ?? undefined
                            : undefined
                        }
                        alt={latestSenderName ?? latestSender}
                        renderFallback={() => <Icon size="100" src={Icons.User} filled />}
                      />
                    </Avatar>
                  )}
                  {latestSenderName && (
                    <Text size="T200" priority="300" truncate style={{ flexShrink: 0 }}>
                      {latestSenderName}
                    </Text>
                  )}
                </Box>
                <Box
                  style={{
                    marginTop: config.space.S200,
                    minWidth: 0,
                    minHeight: `calc(${config.lineHeight.T200} * 2)`,
                    maxHeight: `calc(${config.lineHeight.T200} * 2)`,
                    overflow: 'hidden',
                  }}
                >
                  <Text
                    as="div"
                    size="T200"
                    priority="300"
                    style={{
                      lineHeight: config.lineHeight.T200,
                      whiteSpace: 'normal',
                      overflowWrap: 'anywhere',
                      wordBreak: 'break-word',
                    }}
                  >
                    {latestPreview}
                  </Text>
                </Box>
              </Box>
              {latestImage && (
                <Box shrink="No" style={{ marginRight: toRem(-6) }}>
                  {latestImage}
                </Box>
              )}
            </Box>
          </Chip>
        </Box>
      );
    },
    [threadMode, room, mx, useAuthentication, openThread, renderThreadSummaryImage, avatarRadii]
  );

  const getReactionRelations = useCallback(
    (targetEventId: string) => getEventReactions(activeTimelineSet, targetEventId),
    [activeTimelineSet]
  );

  const imageCompactionModel = useMemo<ImageCompactionModel>(() => {
    if (!compactImageAttachmentMessages) {
      return {
        headByEventId: new Map<string, ImageCompactionGroup>(),
        memberEventIds: new Set<string>(),
        roleByCompactionId: new Map<string, ImageCompactionRole>(),
      };
    }

    const headByEventId = new Map<string, ImageCompactionGroup>();
    const memberEventIds = new Set<string>();
    const roleByCompactionId = new Map<string, ImageCompactionRole>();
    const previousRoleByCompactionId = previousImageCompactionRolesRef.current;
    const ownUserId = mx.getUserId();
    const readUptoEventId = unreadInfo?.readUptoEventId;
    const items = getItems().filter((item) => item < eventsLength);
    let currentGroup: ImageCompactionEntry[] = [];

    const flushCurrentGroup = () => {
      if (currentGroup.length < 1) {
        currentGroup = [];
        return;
      }
      if (currentGroup.length < 2) {
        roleByCompactionId.set(currentGroup[0].stableId, 'single');
        roleByCompactionId.set(getImageCompactionEventIdKey(currentGroup[0].eventId), 'single');
        currentGroup = [];
        return;
      }
      const [head, ...members] = currentGroup;
      const group: ImageCompactionGroup = {
        headEventId: head.eventId,
        entries: currentGroup,
        memberEventIds: members.map((entry) => entry.eventId),
      };
      headByEventId.set(head.eventId, group);
      roleByCompactionId.set(head.stableId, 'head');
      roleByCompactionId.set(getImageCompactionEventIdKey(head.eventId), 'head');
      members.forEach((entry) => {
        memberEventIds.add(entry.eventId);
        roleByCompactionId.set(entry.stableId, 'member');
        roleByCompactionId.set(getImageCompactionEventIdKey(entry.eventId), 'member');
      });
      currentGroup = [];
    };

    items.forEach((item) => {
      const [eventTimeline, baseIndex] = getTimelineAndBaseIndex(timeline.linkedTimelines, item);
      const timelineSet = eventTimeline?.getTimelineSet();

      if (!eventTimeline || !timelineSet) {
        flushCurrentGroup();
        return;
      }

      const mEvent = getTimelineEvent(eventTimeline, getTimelineRelativeIndex(item, baseIndex));
      const currentEventId = mEvent?.getId();
      const senderId = mEvent?.getSender();
      if (!mEvent || !currentEventId || !senderId) {
        flushCurrentGroup();
        return;
      }

      if (isHiddenRelation(mEvent)) return;

      if (ignoredUsersSet.has(senderId)) {
        flushCurrentGroup();
        return;
      }

      if (mEvent.isRedacted() && !showHiddenEvents && !getCachedMessage(currentEventId)) {
        flushCurrentGroup();
        return;
      }

      if (mEvent.getType() !== MessageEvent.RoomMessage) {
        flushCurrentGroup();
        return;
      }

      if (editId === currentEventId) {
        flushCurrentGroup();
        return;
      }

      if (!threadMode && (mEvent.replyEventId || isThreadFallbackRelation(mEvent))) {
        flushCurrentGroup();
        return;
      }

      if (getEditedEvent(currentEventId, mEvent, timelineSet)) {
        flushCurrentGroup();
        return;
      }

      if (!threadMode && (room.getThread(currentEventId)?.length ?? 0) > 0) {
        flushCurrentGroup();
        return;
      }

      const content = mEvent.getContent<IImageContent>();
      if (content.msgtype !== MsgType.Image) {
        flushCurrentGroup();
        return;
      }

      if (content.filename && content.filename !== content.body) {
        flushCurrentGroup();
        return;
      }

      const currentEntry: ImageCompactionEntry = {
        item,
        mEvent,
        eventId: currentEventId,
        stableId: getImageCompactionStableId(mEvent, currentEventId),
        senderId,
        ts: mEvent.getTs(),
      };

      if (currentGroup.length === 0) {
        currentGroup = [currentEntry];
        return;
      }

      const lastEntry = currentGroup[currentGroup.length - 1];
      const crossesUnreadDivider =
        !!readUptoEventId && lastEntry.eventId === readUptoEventId && senderId !== ownUserId;
      const currentEntryPreviousRole =
        previousRoleByCompactionId.get(currentEntry.stableId) ??
        previousRoleByCompactionId.get(getImageCompactionEventIdKey(currentEntry.eventId));
      const canBecomeMember =
        currentEntryPreviousRole === undefined || currentEntryPreviousRole === 'member';
      const canGroupWithLast =
        lastEntry.senderId === currentEntry.senderId &&
        inSameDay(lastEntry.ts, currentEntry.ts) &&
        minuteDifference(lastEntry.ts, currentEntry.ts) <= IMAGE_COMPACTION_WINDOW_MINUTES &&
        !crossesUnreadDivider &&
        canBecomeMember;

      if (canGroupWithLast) {
        currentGroup.push(currentEntry);
        return;
      }

      flushCurrentGroup();
      currentGroup = [currentEntry];
    });

    flushCurrentGroup();

    return {
      headByEventId,
      memberEventIds,
      roleByCompactionId,
    };
  }, [
    compactImageAttachmentMessages,
    editId,
    eventsLength,
    mx,
    unreadInfo?.readUptoEventId,
    getItems,
    timeline.linkedTimelines,
    ignoredUsersSet,
    showHiddenEvents,
    room,
    threadMode,
    localEchoCompactionTick,
  ]);

  useEffect(() => {
    previousImageCompactionRolesRef.current = compactImageAttachmentMessages
      ? imageCompactionModel.roleByCompactionId
      : new Map();
  }, [compactImageAttachmentMessages, imageCompactionModel.roleByCompactionId]);

  useEffect(() => {
    if (!compactImageAttachmentMessages) return undefined;

    const handleLocalEchoUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
      mEvent,
      eventRoom,
      oldEventId
    ) => {
      if (eventRoom?.roomId !== room.roomId || !oldEventId) return;
      const newEventId = mEvent.getId();
      // Only the pending -> real id swap invalidates the compaction model,
      // which is keyed by event id. Plain status transitions keep the same id.
      if (!newEventId || newEventId === oldEventId) return;

      // Carry the previous role across the id swap so the resolved image keeps
      // its place in the group instead of briefly re-rendering as head/single.
      const previousRoleMap = previousImageCompactionRolesRef.current;
      const oldRole = previousRoleMap.get(getImageCompactionEventIdKey(oldEventId));
      if (oldRole) {
        const nextRoleMap = new Map(previousRoleMap);
        nextRoleMap.set(getImageCompactionStableId(mEvent, newEventId), oldRole);
        nextRoleMap.set(getImageCompactionEventIdKey(newEventId), oldRole);
        previousImageCompactionRolesRef.current = nextRoleMap;
      }

      // Rebuild the model so its event-id keyed member/head sets pick up the
      // new id; otherwise the renderer fails to recognize the resolved event
      // and renders it a second time as a standalone message below the group.
      setLocalEchoCompactionTick((tick) => tick + 1);
    };

    room.on(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    return () => {
      room.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    };
  }, [compactImageAttachmentMessages, room]);

  useEffect(() => {
    // SENDING -> NOT_SENT (and back on retry) mutates the MatrixEvent in place
    // with no id swap, so nothing else invalidates the rows; the failed-send
    // styling would only appear on the next unrelated render. Rows read
    // `mEvent.status` at render time, so a bare tick is all that's needed.
    const handleEchoStatusUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
      mEvent,
      _eventRoom,
      _oldEventId,
      oldStatus
    ) => {
      // `addPendingEvent` fires this too, with no `oldStatus` — that is the echo
      // being created, which the live-event path already renders. Only real
      // status transitions need a tick.
      if (oldStatus == null) return;
      if (mEvent.status === oldStatus) return;
      forceUpdateOnEchoStatus();
    };

    room.on(RoomEvent.LocalEchoUpdated, handleEchoStatusUpdated);
    return () => {
      room.removeListener(RoomEvent.LocalEchoUpdated, handleEchoStatusUpdated);
    };
  }, [room, forceUpdateOnEchoStatus]);

  const renderCompactedImageMessageGroup = useCallback(
    (
      mEventId: string,
      mEvent: MatrixEvent,
      item: number,
      collapse: boolean,
      group: ImageCompactionGroup
    ) => {
      const reactionRelations = getReactionRelations(mEventId);
      const hasReactions = !!reactionRelations?.getSortedAnnotationsByKey()?.length;
      const highlightedEventId = focusItem?.highlight
        ? group.entries.find((entry) => entry.eventId === focusItem.eventId)?.eventId
        : undefined;

      const senderId = mEvent.getSender() ?? '';
      const threadSummary = renderThreadSummary(mEventId);

      return (
        <Message
          key={mEvent.getId()}
          data-message-item={item}
          data-message-id={mEventId}
          room={room}
          thread={thread}
          mEvent={mEvent}
          messageSpacing={messageSpacing}
          messageLayout={messageLayout}
          collapse={collapse}
          highlight={false}
          edit={editId === mEventId}
          canDelete={canDeleteMessage(mEvent)}
          canSendReaction={canSendReaction}
          canPinEvent={canPinEvent}
          imagePackRooms={imagePackRooms}
          relations={hasReactions ? reactionRelations : undefined}
          onUserClick={handleUserClick}
          onUsernameClick={handleUsernameClick}
          onReplyClick={handleReplyClick}
          onReactionToggle={handleReactionToggle}
          onEditId={handleEdit}
          threadSummary={threadSummary}
          hideReadReceipts={hideActivity}
          showDeveloperTools={showDeveloperTools}
          memberPowerTag={getMemberPowerTag(senderId)}
          accessibleTagColors={accessiblePowerTagColors}
          legacyUsernameColor={legacyUsernameColor || direct}
          hour24Clock={hour24Clock}
          dateFormatString={dateFormatString}
        >
          <CompactedImageGroup
            room={room}
            thread={thread}
            events={group.entries.map((entry) => entry.mEvent)}
            wrap={wrapCompactImageAttachmentMessages}
            highlightedEventId={highlightedEventId}
            imagePackRooms={imagePackRooms}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            hideReadReceipts={hideActivity}
            showDeveloperTools={showDeveloperTools}
            canDeleteEvent={canDeleteMessage}
            getRelations={getReactionRelations}
            onReplyClick={handleReplyClick}
            onReactionToggle={handleReactionToggle}
            onEditId={handleEdit}
            outlineAttachment={messageLayout === MessageLayout.Bubble}
            onImageViewerRequest={(imageEvent, alt) => {
              const imageEventId = imageEvent.getId();
              if (!imageEventId) return;
              openTimelineImageViewer(imageEventId, alt);
            }}
            thumbnailPreference={timelineThumbnailPreference}
            mediaAutoLoad={mediaAutoLoad}
          />
        </Message>
      );
    },
    [
      canDeleteMessage,
      canPinEvent,
      canSendReaction,
      dateFormatString,
      direct,
      editId,
      focusItem,
      getMemberPowerTag,
      getReactionRelations,
      handleEdit,
      handleReactionToggle,
      handleReplyClick,
      openTimelineImageViewer,
      handleUserClick,
      handleUsernameClick,
      hideActivity,
      hour24Clock,
      imagePackRooms,
      legacyUsernameColor,
      mediaAutoLoad,
      messageLayout,
      messageSpacing,
      room,
      renderThreadSummary,
      showDeveloperTools,
      thread,
      timelineThumbnailPreference,
      wrapCompactImageAttachmentMessages,
      accessiblePowerTagColors,
    ]
  );

  const renderPollStart = (
    mEventId: string,
    mEvent: MatrixEvent,
    item: number,
    timelineSet: EventTimelineSet,
    collapse: boolean
  ) => {
    const reactionRelations = getEventReactions(timelineSet, mEventId);
    const reactions = reactionRelations && reactionRelations.getSortedAnnotationsByKey();
    const hasReactions = reactions && reactions.length > 0;
    const highlighted = isHighlightedEvent(mEventId);
    const hiddenContentVisible = isHiddenContentVisible(mEventId);
    const cached = mEvent.isRedacted() ? getCachedMessage(mEventId) : undefined;
    const threadSummary = renderThreadSummary(mEventId);

    return (
      <Message
        key={mEvent.getId()}
        data-message-item={item}
        data-message-id={mEventId}
        room={room}
        thread={thread}
        mEvent={mEvent}
        messageSpacing={messageSpacing}
        messageLayout={messageLayout}
        collapse={collapse}
        highlight={highlighted}
        canDelete={canRedact || (canDeleteOwn && mEvent.getSender() === mx.getUserId())}
        canSendReaction={canSendReaction}
        canPinEvent={canPinEvent}
        imagePackRooms={imagePackRooms}
        relations={hasReactions ? reactionRelations : undefined}
        onUserClick={handleUserClick}
        onUsernameClick={handleUsernameClick}
        onReplyClick={handleReplyClick}
        onReactionToggle={handleReactionToggle}
        canToggleHiddenContent={!!(cached?.body || cached?.msgtype)}
        hiddenContentVisible={hiddenContentVisible}
        onToggleHiddenContent={handleHiddenContentToggle}
        reactions={
          reactionRelations && (
            <Reactions
              style={{ marginTop: config.space.S200 }}
              room={room}
              relations={reactionRelations}
              mEventId={mEventId}
              canSendReaction={canSendReaction}
              onReactionToggle={handleReactionToggle}
            />
          )
        }
        threadSummary={threadSummary}
        hideReadReceipts={hideActivity}
        showDeveloperTools={showDeveloperTools}
        memberPowerTag={getMemberPowerTag(mEvent.getSender() ?? '')}
        accessibleTagColors={accessiblePowerTagColors}
        legacyUsernameColor={legacyUsernameColor || direct}
        hour24Clock={hour24Clock}
        dateFormatString={dateFormatString}
      >
        {mEvent.isRedacted() ? (
          <RedactedContent
            reason={mEvent.getUnsigned().redacted_because?.content.reason}
            cachedBody={hiddenContentVisible ? cached?.body : undefined}
            cachedMsgtype={hiddenContentVisible ? cached?.msgtype : undefined}
          />
        ) : (
          <PollContent mEvent={mEvent} mx={mx} roomId={room.roomId} />
        )}
      </Message>
    );
  };

  // Final-results card body for a poll-end event. Returns null (hidden) when the
  // end is unauthorized, superseded by an earlier valid end, or the poll start
  // isn't loaded — so a spoofed end can't fake a "poll closed" card.
  const renderPollEndContent = (mEvent: MatrixEvent): ReactNode => {
    const relation =
      mEvent.getRelation() ??
      (mEvent.getWireContent()['m.relates_to'] as { event_id?: string } | undefined);
    const parentId = relation?.event_id;
    if (!parentId) return null;

    const startEvent = room.findEventById(parentId);
    if (!startEvent || startEvent.isRedacted()) return null;

    // Authorization mirrors the SDK's Poll.validateEndEvent: only the poll
    // creator or a redaction-capable user may end it.
    const sender = mEvent.getSender();
    if (!sender) return null;
    const authorized =
      sender === startEvent.getSender() ||
      room.currentState.maySendRedactionForEvent(startEvent, sender);
    if (!authorized) return null;

    // If the SDK accepted a different (earlier) end as canonical, hide duplicates.
    const poll = room.polls.get(parentId);
    if (poll?.endEventId && poll.endEventId !== mEvent.getId()) return null;

    return <PollContent mEvent={startEvent} mx={mx} roomId={room.roomId} closedCard />;
  };

  const renderPollEnd = (
    mEventId: string,
    mEvent: MatrixEvent,
    item: number,
    timelineSet: EventTimelineSet,
    collapse: boolean
  ) => {
    if (mEvent.isRedacted()) return null;
    const endContent = renderPollEndContent(mEvent);
    if (!endContent) return null;

    const reactionRelations = getEventReactions(timelineSet, mEventId);
    const reactions = reactionRelations && reactionRelations.getSortedAnnotationsByKey();
    const hasReactions = reactions && reactions.length > 0;
    const highlighted = isHighlightedEvent(mEventId);
    const threadSummary = renderThreadSummary(mEventId);

    return (
      <Message
        key={mEvent.getId()}
        data-message-item={item}
        data-message-id={mEventId}
        room={room}
        thread={thread}
        mEvent={mEvent}
        messageSpacing={messageSpacing}
        messageLayout={messageLayout}
        collapse={collapse}
        highlight={highlighted}
        canDelete={canRedact || mEvent.getSender() === mx.getUserId()}
        canSendReaction={canSendReaction}
        canPinEvent={canPinEvent}
        imagePackRooms={imagePackRooms}
        relations={hasReactions ? reactionRelations : undefined}
        onUserClick={handleUserClick}
        onUsernameClick={handleUsernameClick}
        onReplyClick={handleReplyClick}
        onReactionToggle={handleReactionToggle}
        reactions={
          reactionRelations && (
            <Reactions
              style={{ marginTop: config.space.S200 }}
              room={room}
              relations={reactionRelations}
              mEventId={mEventId}
              canSendReaction={canSendReaction}
              onReactionToggle={handleReactionToggle}
            />
          )
        }
        threadSummary={threadSummary}
        hideReadReceipts={hideActivity}
        showDeveloperTools={showDeveloperTools}
        memberPowerTag={getMemberPowerTag(mEvent.getSender() ?? '')}
        accessibleTagColors={accessiblePowerTagColors}
        legacyUsernameColor={legacyUsernameColor || direct}
        hour24Clock={hour24Clock}
        dateFormatString={dateFormatString}
      >
        {endContent}
      </Message>
    );
  };

  const renderParsedStateEvent = (
    mEventId: string,
    mEvent: MatrixEvent,
    item: number,
    parsed: ParsedStateEventResult
  ) => {
    if (parsed.hide) return null;

    const highlighted = isHighlightedEvent(mEventId);
    const timeJSX = (
      <Time
        ts={mEvent.getTs()}
        compact={messageLayout === MessageLayout.Compact}
        hour24Clock={hour24Clock}
        dateFormatString={dateFormatString}
      />
    );

    return (
      <Event
        key={mEvent.getId()}
        data-message-item={item}
        data-message-id={mEventId}
        room={room}
        thread={thread}
        mEvent={mEvent}
        highlight={highlighted}
        messageSpacing={messageSpacing}
        canDelete={canRedact || mEvent.getSender() === mx.getUserId()}
        hideReadReceipts={hideActivity}
        showDeveloperTools={showDeveloperTools}
      >
        <EventContent
          messageLayout={messageLayout}
          time={timeJSX}
          iconSrc={parsed.icon}
          content={
            <Box grow="Yes" direction="Column">
              <Text size="T300" priority="300">
                {parsed.body}
              </Text>
              {parsed.details &&
                (typeof parsed.details === 'string' ? (
                  <Text size="T200" priority="400">
                    {parsed.details}
                  </Text>
                ) : (
                  parsed.details
                ))}
              {showDeveloperTools && (
                <EventDeveloperInfo
                  eventId={mEventId}
                  eventType={mEvent.getType()}
                  stateKey={mEvent.getStateKey()}
                />
              )}
            </Box>
          }
        />
      </Event>
    );
  };

  const renderStateEvent = (mEventId: string, mEvent: MatrixEvent, item: number) => {
    const parsed = parseStateEvent(mEvent);
    return parsed ? renderParsedStateEvent(mEventId, mEvent, item, parsed) : null;
  };

  /**
   * Last resort for event types we have no copy for. Says who did what in words
   * and keeps the raw type on a muted second line for developers.
   */
  const renderUnknownEvent = (
    mEventId: string,
    mEvent: MatrixEvent,
    item: number,
    isStateEvent: boolean
  ) => {
    const highlighted = isHighlightedEvent(mEventId);
    const senderId = mEvent.getSender() ?? '';
    const senderName = getMemberDisplayName(room, senderId) || getMxIdLocalPart(senderId);
    const eventType = mEvent.getType();
    const stateKey = mEvent.getStateKey();

    const timeJSX = (
      <Time
        ts={mEvent.getTs()}
        compact={messageLayout === MessageLayout.Compact}
        hour24Clock={hour24Clock}
        dateFormatString={dateFormatString}
      />
    );

    return (
      <Event
        key={mEvent.getId()}
        data-message-item={item}
        data-message-id={mEventId}
        room={room}
        thread={thread}
        mEvent={mEvent}
        highlight={highlighted}
        messageSpacing={messageSpacing}
        canDelete={canRedact || mEvent.getSender() === mx.getUserId()}
        hideReadReceipts={hideActivity}
        showDeveloperTools={showDeveloperTools}
      >
        <EventContent
          messageLayout={messageLayout}
          time={timeJSX}
          iconSrc={Icons.Code}
          content={
            <Box grow="Yes" direction="Column">
              <Text size="T300" priority="300">
                <b>{senderName}</b>
                {isStateEvent ? ' updated ' : ' sent a '}
                <b>{humanizeEventType(eventType)}</b>
                {isStateEvent ? '' : ' event'}
              </Text>
              <EventDeveloperInfo
                eventId={showDeveloperTools ? mEventId : undefined}
                eventType={eventType}
                stateKey={stateKey}
              />
            </Box>
          }
        />
      </Event>
    );
  };

  const renderMatrixEvent = useMatrixEventRenderer<
    [string, MatrixEvent, number, EventTimelineSet, boolean]
  >(
    {
      [MessageEvent.RoomMessage]: (mEventId, mEvent, item, timelineSet, collapse) => {
        const reactionRelations = getEventReactions(timelineSet, mEventId);
        const reactions = reactionRelations && reactionRelations.getSortedAnnotationsByKey();
        const hasReactions = reactions && reactions.length > 0;
        const { replyEventId, threadRootId } = mEvent;
        const showReply = !!replyEventId && !isThreadFallbackRelation(mEvent);
        const highlighted = isHighlightedEvent(mEventId);

        const editedEvent = getEditedEvent(mEventId, mEvent, timelineSet);
        const getContent = (() =>
          editedEvent?.getContent()['m.new_content'] ?? mEvent.getContent()) as GetContentCallback;

        const senderId = mEvent.getSender() ?? '';
        const senderDisplayName =
          getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
        const hiddenContentVisible = isHiddenContentVisible(mEventId);
        const cached = mEvent.isRedacted() ? getCachedMessage(mEventId) : undefined;
        const currentBody = getContent<IContent>()?.body;
        const previousBodies =
          !mEvent.isRedacted() && editedEvent
            ? getPreviousMessageBodies(mEvent, mEventId, timelineSet, currentBody)
            : [];
        const canToggleHiddenContent =
          !!(cached?.body || cached?.msgtype) || previousBodies.length > 0;
        const threadSummary = renderThreadSummary(mEventId);

        return (
          <Message
            key={mEvent.getId()}
            data-message-item={item}
            data-message-id={mEventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            messageSpacing={messageSpacing}
            messageLayout={messageLayout}
            collapse={collapse}
            highlight={highlighted}
            edit={editId === mEventId}
            canDelete={canRedact || (canDeleteOwn && mEvent.getSender() === mx.getUserId())}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            imagePackRooms={imagePackRooms}
            relations={hasReactions ? reactionRelations : undefined}
            onUserClick={handleUserClick}
            onUsernameClick={handleUsernameClick}
            onReplyClick={handleReplyClick}
            onReactionToggle={handleReactionToggle}
            onEditId={handleEdit}
            canToggleHiddenContent={canToggleHiddenContent}
            hiddenContentVisible={hiddenContentVisible}
            onToggleHiddenContent={handleHiddenContentToggle}
            reply={
              showReply && (
                <Reply
                  room={room}
                  timelineSet={timelineSet}
                  replyEventId={replyEventId}
                  threadRootId={threadRootId}
                  showThreadIndicator={!threadMode}
                  onClick={handleOpenReply}
                  getMemberPowerTag={getMemberPowerTag}
                  accessibleTagColors={accessiblePowerTagColors}
                  legacyUsernameColor={legacyUsernameColor || direct}
                />
              )
            }
            reactions={
              reactionRelations && (
                <Reactions
                  style={{ marginTop: config.space.S200 }}
                  room={room}
                  relations={reactionRelations}
                  mEventId={mEventId}
                  canSendReaction={canSendReaction}
                  onReactionToggle={handleReactionToggle}
                />
              )
            }
            threadSummary={threadSummary}
            hideReadReceipts={hideActivity}
            showDeveloperTools={showDeveloperTools}
            memberPowerTag={getMemberPowerTag(senderId)}
            accessibleTagColors={accessiblePowerTagColors}
            legacyUsernameColor={legacyUsernameColor || direct}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          >
            {(() => {
              if (mEvent.isRedacted()) {
                return (
                  <RedactedContent
                    reason={mEvent.getUnsigned().redacted_because?.content.reason}
                    cachedBody={hiddenContentVisible ? cached?.body : undefined}
                    cachedMsgtype={hiddenContentVisible ? cached?.msgtype : undefined}
                  />
                );
              }
              const origContent = mEvent.getOriginalContent();
              if (mEventId && origContent) {
                cacheMessage(
                  mEventId,
                  origContent.body ?? '',
                  mEvent.getSender() ?? '',
                  mEvent.getTs(),
                  origContent.msgtype
                );
              }
              return (
                <>
                  {hiddenContentVisible &&
                    previousBodies.map((body) => (
                      <Text
                        key={body}
                        size="T300"
                        style={{
                          color: 'var(--color-text-300, gray)',
                          textDecoration: 'line-through',
                          opacity: 0.6,
                          marginBottom: '2px',
                        }}
                      >
                        {body}
                      </Text>
                    ))}
                  <RenderMessageContent
                    displayName={senderDisplayName}
                    senderId={senderId}
                    msgType={mEvent.getContent().msgtype ?? ''}
                    ts={mEvent.getTs()}
                    edited={!!editedEvent}
                    decryptionFailureReason={mEvent.decryptionFailureReason}
                    getContent={getContent}
                    mediaAutoLoad={mediaAutoLoad}
                    urlPreview={showUrlPreview}
                    htmlReactParserOptions={htmlReactParserOptions}
                    linkifyOpts={linkifyOpts}
                    onImageViewerRequest={(alt) => openTimelineImageViewer(mEventId, alt)}
                    imageThumbnailPreference={timelineThumbnailPreference}
                    showDeveloperTools={showDeveloperTools}
                    outlineAttachment={messageLayout === MessageLayout.Bubble}
                  />
                </>
              );
            })()}
          </Message>
        );
      },
      [MessageEvent.RoomMessageEncrypted]: (mEventId, mEvent, item, timelineSet, collapse) => {
        const reactionRelations = getEventReactions(timelineSet, mEventId);
        const reactions = reactionRelations && reactionRelations.getSortedAnnotationsByKey();
        const hasReactions = reactions && reactions.length > 0;
        const { replyEventId, threadRootId } = mEvent;
        const showReply = !!replyEventId && !isThreadFallbackRelation(mEvent);
        const highlighted = isHighlightedEvent(mEventId);
        const hiddenContentVisible = isHiddenContentVisible(mEventId);
        const cached = mEvent.isRedacted() ? getCachedMessage(mEventId) : undefined;
        const canToggleHiddenContent =
          !!(cached?.body || cached?.msgtype) || !!mEvent.replacingEvent();
        const threadSummary = renderThreadSummary(mEventId);

        return (
          <Message
            key={mEvent.getId()}
            data-message-item={item}
            data-message-id={mEventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            messageSpacing={messageSpacing}
            messageLayout={messageLayout}
            collapse={collapse}
            highlight={highlighted}
            edit={editId === mEventId}
            canDelete={canRedact || (canDeleteOwn && mEvent.getSender() === mx.getUserId())}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            imagePackRooms={imagePackRooms}
            relations={hasReactions ? reactionRelations : undefined}
            onUserClick={handleUserClick}
            onUsernameClick={handleUsernameClick}
            onReplyClick={handleReplyClick}
            onReactionToggle={handleReactionToggle}
            onEditId={handleEdit}
            canToggleHiddenContent={canToggleHiddenContent}
            hiddenContentVisible={hiddenContentVisible}
            onToggleHiddenContent={handleHiddenContentToggle}
            reply={
              showReply && (
                <Reply
                  room={room}
                  timelineSet={timelineSet}
                  replyEventId={replyEventId}
                  threadRootId={threadRootId}
                  showThreadIndicator={!threadMode}
                  onClick={handleOpenReply}
                  getMemberPowerTag={getMemberPowerTag}
                  accessibleTagColors={accessiblePowerTagColors}
                  legacyUsernameColor={legacyUsernameColor || direct}
                />
              )
            }
            reactions={
              reactionRelations && (
                <Reactions
                  style={{ marginTop: config.space.S200 }}
                  room={room}
                  relations={reactionRelations}
                  mEventId={mEventId}
                  canSendReaction={canSendReaction}
                  onReactionToggle={handleReactionToggle}
                />
              )
            }
            threadSummary={threadSummary}
            hideReadReceipts={hideActivity}
            showDeveloperTools={showDeveloperTools}
            memberPowerTag={getMemberPowerTag(mEvent.getSender() ?? '')}
            accessibleTagColors={accessiblePowerTagColors}
            legacyUsernameColor={legacyUsernameColor || direct}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          >
            <EncryptedContent mEvent={mEvent}>
              {() => {
                if (mEvent.isRedacted()) {
                  return (
                    <RedactedContent
                      reason={mEvent.getUnsigned().redacted_because?.content.reason}
                      cachedBody={hiddenContentVisible ? cached?.body : undefined}
                      cachedMsgtype={hiddenContentVisible ? cached?.msgtype : undefined}
                    />
                  );
                }
                if (mEvent.getType() === MessageEvent.Sticker)
                  return (
                    <MSticker
                      content={mEvent.getContent()}
                      renderImageContent={(props) => (
                        <ImageContent
                          {...props}
                          autoPlay={mediaAutoLoad}
                          senderId={mEvent.getSender()}
                          onImageViewerRequest={(alt) => openTimelineImageViewer(mEventId, alt)}
                          thumbnailPreference={timelineThumbnailPreference}
                          showDeveloperTools={showDeveloperTools}
                          renderImage={(p) => <Image {...p} />}
                          renderViewer={(p) => <ImageViewer {...p} />}
                        />
                      )}
                    />
                  );
                if (mEvent.getType() === MessageEvent.RoomMessage) {
                  const editedEvent = getEditedEvent(mEventId, mEvent, timelineSet);
                  const getContent = (() =>
                    editedEvent?.getContent()['m.new_content'] ??
                    mEvent.getContent()) as GetContentCallback;

                  const senderId = mEvent.getSender() ?? '';
                  const senderDisplayName =
                    getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
                  const origContent = mEvent.getOriginalContent();
                  if (mEventId && origContent) {
                    cacheMessage(
                      mEventId,
                      origContent.body ?? '',
                      mEvent.getSender() ?? '',
                      mEvent.getTs(),
                      origContent.msgtype
                    );
                  }
                  const currentBody = getContent<IContent>()?.body;
                  const previousBodies = editedEvent
                    ? getPreviousMessageBodies(mEvent, mEventId, timelineSet, currentBody)
                    : [];
                  return (
                    <>
                      {hiddenContentVisible &&
                        previousBodies.map((body) => (
                          <Text
                            key={body}
                            size="T300"
                            style={{
                              color: 'var(--color-text-300, gray)',
                              textDecoration: 'line-through',
                              opacity: 0.6,
                              marginBottom: '2px',
                            }}
                          >
                            {body}
                          </Text>
                        ))}
                      <RenderMessageContent
                        displayName={senderDisplayName}
                        senderId={senderId}
                        msgType={mEvent.getContent().msgtype ?? ''}
                        ts={mEvent.getTs()}
                        edited={!!editedEvent}
                        decryptionFailureReason={mEvent.decryptionFailureReason}
                        getContent={getContent}
                        mediaAutoLoad={mediaAutoLoad}
                        urlPreview={showUrlPreview}
                        htmlReactParserOptions={htmlReactParserOptions}
                        linkifyOpts={linkifyOpts}
                        onImageViewerRequest={(alt) => openTimelineImageViewer(mEventId, alt)}
                        imageThumbnailPreference={timelineThumbnailPreference}
                        showDeveloperTools={showDeveloperTools}
                        outlineAttachment={messageLayout === MessageLayout.Bubble}
                      />
                    </>
                  );
                }
                if (
                  mEvent.getType() === MessageEvent.PollStart ||
                  mEvent.getType() === StablePollStart
                )
                  return <PollContent mEvent={mEvent} mx={mx} roomId={room.roomId} />;
                if (mEvent.getType() === MessageEvent.PollEnd || mEvent.getType() === StablePollEnd)
                  return renderPollEndContent(mEvent);
                if (mEvent.getType() === MessageEvent.RoomMessageEncrypted)
                  return (
                    <Text>
                      <MessageNotDecryptedContent reason={mEvent.decryptionFailureReason} />
                    </Text>
                  );
                return (
                  <Text>
                    <MessageUnsupportedContent />
                  </Text>
                );
              }}
            </EncryptedContent>
          </Message>
        );
      },
      [MessageEvent.Sticker]: (mEventId, mEvent, item, timelineSet, collapse) => {
        const reactionRelations = getEventReactions(timelineSet, mEventId);
        const reactions = reactionRelations && reactionRelations.getSortedAnnotationsByKey();
        const hasReactions = reactions && reactions.length > 0;
        const highlighted = isHighlightedEvent(mEventId);
        const hiddenContentVisible = isHiddenContentVisible(mEventId);
        const cached = mEvent.isRedacted() ? getCachedMessage(mEventId) : undefined;
        const threadSummary = renderThreadSummary(mEventId);

        return (
          <Message
            key={mEvent.getId()}
            data-message-item={item}
            data-message-id={mEventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            messageSpacing={messageSpacing}
            messageLayout={messageLayout}
            collapse={collapse}
            highlight={highlighted}
            canDelete={canRedact || (canDeleteOwn && mEvent.getSender() === mx.getUserId())}
            canSendReaction={canSendReaction}
            canPinEvent={canPinEvent}
            imagePackRooms={imagePackRooms}
            relations={hasReactions ? reactionRelations : undefined}
            onUserClick={handleUserClick}
            onUsernameClick={handleUsernameClick}
            onReplyClick={handleReplyClick}
            onReactionToggle={handleReactionToggle}
            canToggleHiddenContent={!!(cached?.body || cached?.msgtype)}
            hiddenContentVisible={hiddenContentVisible}
            onToggleHiddenContent={handleHiddenContentToggle}
            reactions={
              reactionRelations && (
                <Reactions
                  style={{ marginTop: config.space.S200 }}
                  room={room}
                  relations={reactionRelations}
                  mEventId={mEventId}
                  canSendReaction={canSendReaction}
                  onReactionToggle={handleReactionToggle}
                />
              )
            }
            threadSummary={threadSummary}
            hideReadReceipts={hideActivity}
            showDeveloperTools={showDeveloperTools}
            memberPowerTag={getMemberPowerTag(mEvent.getSender() ?? '')}
            accessibleTagColors={accessiblePowerTagColors}
            legacyUsernameColor={legacyUsernameColor || direct}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          >
            {mEvent.isRedacted() ? (
              <RedactedContent
                reason={mEvent.getUnsigned().redacted_because?.content.reason}
                cachedBody={hiddenContentVisible ? cached?.body : undefined}
                cachedMsgtype={hiddenContentVisible ? cached?.msgtype : undefined}
              />
            ) : (
              <MSticker
                content={mEvent.getContent()}
                renderImageContent={(props) => (
                  <ImageContent
                    {...props}
                    autoPlay={mediaAutoLoad}
                    senderId={mEvent.getSender()}
                    onImageViewerRequest={(alt) => openTimelineImageViewer(mEventId, alt)}
                    thumbnailPreference={timelineThumbnailPreference}
                    showDeveloperTools={showDeveloperTools}
                    renderImage={(p) => <Image {...p} />}
                    renderViewer={(p) => <ImageViewer {...p} />}
                  />
                )}
              />
            )}
          </Message>
        );
      },
      [MessageEvent.PollStart]: renderPollStart,
      [StablePollStart]: renderPollStart,
      [MessageEvent.PollEnd]: renderPollEnd,
      [StablePollEnd]: renderPollEnd,
      [StateEvent.RoomMember]: (mEventId, mEvent, item) => {
        const membershipChanged = isMembershipChanged(mEvent);
        if (membershipChanged && hideMembershipEvents) return null;
        if (!membershipChanged && hideNickAvatarEvents) return null;

        const highlighted = isHighlightedEvent(mEventId);
        const parsed = parseMemberEvent(mEvent);

        const timeJSX = (
          <Time
            ts={mEvent.getTs()}
            compact={messageLayout === MessageLayout.Compact}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        );

        return (
          <Event
            key={mEvent.getId()}
            data-message-item={item}
            data-message-id={mEventId}
            room={room}
            thread={thread}
            mEvent={mEvent}
            highlight={highlighted}
            messageSpacing={messageSpacing}
            canDelete={canRedact || mEvent.getSender() === mx.getUserId()}
            hideReadReceipts={hideActivity}
            showDeveloperTools={showDeveloperTools}
          >
            <EventContent
              messageLayout={messageLayout}
              time={timeJSX}
              iconSrc={parsed.icon}
              content={
                <Box grow="Yes" direction="Column">
                  <Text size="T300" priority="300">
                    {parsed.body}
                  </Text>
                  {showDeveloperTools && (
                    <EventDeveloperInfo
                      eventId={mEventId}
                      eventType={mEvent.getType()}
                      stateKey={mEvent.getStateKey()}
                    />
                  )}
                </Box>
              }
            />
          </Event>
        );
      },
      [StateEvent.RoomName]: renderStateEvent,
      [StateEvent.RoomTopic]: renderStateEvent,
      [StateEvent.RoomAvatar]: renderStateEvent,
      [StateEvent.RoomPinnedEvents]: renderStateEvent,
      [StateEvent.RoomTombstone]: renderStateEvent,
    },
    (mEventId, mEvent, item) => {
      if (!showHiddenEvents) return null;
      const parsed = parseStateEvent(mEvent);
      if (parsed) return renderParsedStateEvent(mEventId, mEvent, item, parsed);

      // No copy for this state event type — describe it as plainly as we can and
      // keep the raw type in the muted detail line for developers.
      return renderUnknownEvent(mEventId, mEvent, item, true);
    },
    (mEventId, mEvent, item) => {
      if (!showHiddenEvents) return null;
      if (Object.keys(mEvent.getContent()).length === 0) return null;
      if (mEvent.getRelation()) return null;
      if (mEvent.isRedaction()) return null;

      return renderUnknownEvent(mEventId, mEvent, item, false);
    }
  );

  let prevEvent: MatrixEvent | undefined;
  let isPrevRendered = false;
  let newDivider = false;
  let dayDivider = false;
  const eventRenderer = (item: number) => {
    const [eventTimeline, baseIndex] = getTimelineAndBaseIndex(timeline.linkedTimelines, item);
    if (!eventTimeline) return null;
    const timelineSet = eventTimeline?.getTimelineSet();
    const mEvent = getTimelineEvent(eventTimeline, getTimelineRelativeIndex(item, baseIndex));
    const mEventId = mEvent?.getId();

    if (!mEvent || !mEventId) return null;

    const eventSender = mEvent.getSender();
    if (eventSender && ignoredUsersSet.has(eventSender)) {
      return null;
    }
    if (mEvent.isRedacted() && !showHiddenEvents && !getCachedMessage(mEventId)) {
      return null;
    }

    if (!newDivider && readUptoEventIdRef.current) {
      newDivider = prevEvent?.getId() === readUptoEventIdRef.current;
    }
    if (!dayDivider) {
      dayDivider = prevEvent ? !inSameDay(prevEvent.getTs(), mEvent.getTs()) : false;
    }

    const collapsed =
      isPrevRendered &&
      !dayDivider &&
      (!newDivider || eventSender === mx.getUserId()) &&
      prevEvent !== undefined &&
      prevEvent.getSender() === eventSender &&
      prevEvent.getType() === mEvent.getType() &&
      minuteDifference(prevEvent.getTs(), mEvent.getTs()) < 2;

    if (compactImageAttachmentMessages && imageCompactionModel.memberEventIds.has(mEventId)) {
      prevEvent = mEvent;
      isPrevRendered = true;
      return null;
    }

    const compactedImageGroup = compactImageAttachmentMessages
      ? imageCompactionModel.headByEventId.get(mEventId)
      : undefined;
    let eventJSX = null;
    if (!isHiddenRelation(mEvent) && timelineSet) {
      if (compactedImageGroup) {
        eventJSX = renderCompactedImageMessageGroup(
          mEventId,
          mEvent,
          item,
          collapsed,
          compactedImageGroup
        );
      } else {
        eventJSX = renderMatrixEvent(
          mEvent.getType(),
          typeof mEvent.getStateKey() === 'string',
          mEventId,
          mEvent,
          item,
          timelineSet,
          collapsed
        );
      }
    }
    prevEvent = mEvent;
    isPrevRendered = !!eventJSX;

    const newDividerJSX =
      newDivider && eventJSX && eventSender !== mx.getUserId() ? (
        <MessageBase space={messageSpacing}>
          <TimelineDivider style={{ color: color.Success.Main }} variant="Inherit">
            <Badge as="span" size="500" variant="Success" fill="Solid" radii="300">
              <Text size="L400">New Messages</Text>
            </Badge>
          </TimelineDivider>
        </MessageBase>
      ) : null;

    const dayDividerJSX =
      dayDivider && eventJSX ? (
        <MessageBase space={messageSpacing}>
          <TimelineDivider variant="Surface">
            <Badge as="span" size="500" variant="Secondary" fill="None" radii="300">
              <Text size="L400">
                {(() => {
                  if (today(mEvent.getTs())) return 'Today';
                  if (yesterday(mEvent.getTs())) return 'Yesterday';
                  return timeDayMonthYear(mEvent.getTs());
                })()}
              </Text>
            </Badge>
          </TimelineDivider>
        </MessageBase>
      ) : null;

    if (eventJSX && (newDividerJSX || dayDividerJSX)) {
      if (newDividerJSX) newDivider = false;
      if (dayDividerJSX) dayDivider = false;

      return (
        <React.Fragment key={mEventId}>
          {newDividerJSX}
          {dayDividerJSX}
          {eventJSX}
        </React.Fragment>
      );
    }

    return eventJSX;
  };

  const defaultFrontPlaceholderCount = messageLayout === MessageLayout.Compact ? 5 : 3;
  const useLinkedEventFrontPlaceholders = !!eventId;
  const focusedLinkedFrontPlaceholderCount = useMemo(() => {
    if (!useLinkedEventFrontPlaceholders || scrollViewportHeight <= 0) {
      return defaultFrontPlaceholderCount;
    }

    const estimatedPlaceholderHeight = messageLayout === MessageLayout.Compact ? 36 : 84;
    const desiredPlaceholderHeight = Math.max(
      Math.round(scrollViewportHeight / 2),
      estimatedPlaceholderHeight * defaultFrontPlaceholderCount
    );

    return Math.max(
      defaultFrontPlaceholderCount,
      Math.ceil(desiredPlaceholderHeight / estimatedPlaceholderHeight)
    );
  }, [
    defaultFrontPlaceholderCount,
    messageLayout,
    scrollViewportHeight,
    useLinkedEventFrontPlaceholders,
  ]);

  return (
    <Box grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
      {unreadInfo?.readUptoEventId && !unreadInfo?.inLiveTimeline && (
        <TimelineFloat position="Top">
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
      <Scroll ref={scrollRef} className={css.TimelineScroll} visibility="Hover">
        <Box
          ref={timelineContentRef}
          direction="Column"
          justifyContent="End"
          style={{ minHeight: '100%', padding: `${config.space.S600} 0` }}
        >
          {!threadMode && !canPaginateBack && rangeAtStart && getItems().length > 0 && (
            <div
              style={{
                padding: `${config.space.S700} ${config.space.S400} ${config.space.S600} ${
                  messageLayout === MessageLayout.Compact ? config.space.S400 : toRem(64)
                }`,
              }}
            >
              <RoomIntro room={room} />
            </div>
          )}
          {(canPaginateBack || !rangeAtStart) &&
            (messageLayout === MessageLayout.Compact ? (
              <>
                <MessageBase>
                  <CompactPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase>
                  <CompactPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase>
                  <CompactPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase>
                  <CompactPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase ref={initialWindowSettled ? observeBackAnchor : undefined}>
                  <CompactPlaceholder key={getItems().length} />
                </MessageBase>
              </>
            ) : (
              <>
                <MessageBase>
                  <DefaultPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase>
                  <DefaultPlaceholder key={getItems().length} />
                </MessageBase>
                <MessageBase ref={initialWindowSettled ? observeBackAnchor : undefined}>
                  <DefaultPlaceholder key={getItems().length} />
                </MessageBase>
              </>
            ))}

          {getItems().map(eventRenderer)}

          {(!liveTimelineLinked || !rangeAtEnd) &&
            (messageLayout === MessageLayout.Compact
              ? Array.from({ length: focusedLinkedFrontPlaceholderCount }, (_, index) => (
                  <MessageBase
                    key={`front-compact-${focusedLinkedFrontPlaceholderCount}-${index}`}
                    ref={index === 0 ? observeFrontAnchor : undefined}
                  >
                    <CompactPlaceholder />
                  </MessageBase>
                ))
              : Array.from({ length: focusedLinkedFrontPlaceholderCount }, (_, index) => (
                  <MessageBase
                    key={`front-default-${focusedLinkedFrontPlaceholderCount}-${index}`}
                    ref={index === 0 ? observeFrontAnchor : undefined}
                  >
                    <DefaultPlaceholder />
                  </MessageBase>
                )))}
          <span ref={atBottomAnchorRef} />
        </Box>
      </Scroll>
      {!followingLive && (
        <TimelineFloat position="Bottom">
          <Chip
            variant="SurfaceVariant"
            radii="Pill"
            outlined
            before={<Icon size="50" src={Icons.ArrowBottom} />}
            // Keep the soft keyboard up when jumping to the latest message:
            // cancel the default focus shift so the composer never blurs.
            // Otherwise the keyboard flashes away as the timeline teleports
            // down, and you'd have to re-open it to type the next message.
            onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
            onClick={handleJumpToLatest}
          >
            <Text size="L400">Jump to Latest</Text>
          </Chip>
        </TimelineFloat>
      )}
      {imageViewer && (
        <AttachmentViewerOverlay open requestClose={handleImageViewerClose}>
          <ImageViewer
            src={imageViewer.src}
            alt={imageViewer.alt}
            requestClose={handleImageViewerClose}
            metadata={imageViewer.metadata}
            canNavigatePrev={typeof imageViewer.prevIndex === 'number'}
            canNavigateNext={typeof imageViewer.nextIndex === 'number'}
            onNavigatePrev={handleImageViewerPrev}
            onNavigateNext={handleImageViewerNext}
            navigationBusy={imageViewer.navigating}
            imageLoading={imageViewer.showLoadingIndicator}
            galleryItems={timelineImageGalleryItems}
            galleryCurrentId={imageViewer.eventId}
            onGalleryItemSelect={handleTimelineGallerySelect}
          />
        </AttachmentViewerOverlay>
      )}
      <MessageViewerRenderer />
      <EncUrlPreviewPrompt room={room} />
    </Box>
  );
}
