import React, { memo, useLayoutEffect } from 'react';
import { Text } from 'folds';
import type { EventItem } from '../../../../backend/protocol.gen';
import type { IImageContent } from '../../../../types/matrix/common';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import {
  EmbeddedReply,
  ImageContent,
  MessageUnsupportedContent,
  MSticker,
  RedactedContent,
  UtdContent,
} from '../../../components/message';
import { RenderMessageContent } from '../../../components/RenderMessageContent';
import { MediaShownForProvider } from '../../../hooks/useMediaShownFor';
import { cacheMessage, getCachedMessage } from '../../../plugins/message-cache';
import { getEventDisplayBody } from '../../../utils/room';
import { Message, MessageProps, Reactions } from '../message';
import { CompactedImageGroup } from '../message/CompactedImageGroup';
import { PollView } from '../message/PollView';
import { isMessageRow } from '../timelineRows';
import { EventLine } from './EventLine';
import type { TimelineRowContext, TimelineRowProps } from './rowContext';
import { earlierTexts, fieldsOf, isSameRow, msgTypeOf, textToKeep } from './rowFacts';
import { ThreadChip } from './ThreadChip';
import * as css from './timelineParts.css';

const mayDelete = (item: EventItem, ctx: TimelineRowContext): boolean =>
  ctx.canRedact || (ctx.canDeleteOwn && item.isOwn);

const isPinned = (item: EventItem, ctx: TimelineRowContext): boolean =>
  !!item.eventId && ctx.pinned.has(item.eventId);

/** Opens the viewer on a picture, once there is an event it can be found by. */
const viewerFor = ({ eventId }: EventItem, ctx: TimelineRowContext) =>
  eventId ? (alt: string) => ctx.onImageViewerRequest(eventId, alt) : undefined;

/** What a row that looks like a message is given, whatever stands in it. */
const messageProps = (item: EventItem, collapse: boolean, ctx: TimelineRowContext) => ({
  'data-item-id': item.id,
  'data-message-id': item.eventId,
  roomId: ctx.roomId,
  focus: ctx.focus,
  showHidden: ctx.showHidden,
  item,
  collapse,
  messageSpacing: ctx.messageSpacing,
  messageLayout: ctx.messageLayout,
  canDelete: mayDelete(item, ctx),
  canSendReaction: ctx.canSendReaction,
  canPinEvent: ctx.canPinEvent,
  pinned: isPinned(item, ctx),
  hideReadReceipts: ctx.hideActivity,
  showDeveloperTools: ctx.showDeveloperTools,
  senderLook: ctx.senderLook(item.sender),
  hour24Clock: ctx.hour24Clock,
  dateFormatString: ctx.dateFormatString,
  offersReply: ctx.offersReply,
  onUserClick: ctx.onUserClick,
  onUsernameClick: ctx.onUsernameClick,
  onReply: ctx.onReply,
  onReactionToggle: ctx.onReactionToggle,
  onPinToggle: ctx.onPinToggle,
});

/** Pictures sent one after the other. Each has its own marks, menu and state. */
function Pictures({
  images,
  highlightId,
  ctx,
}: Pick<TimelineRowProps, 'highlightId' | 'ctx'> & { images: EventItem[] }) {
  return (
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
      offersReply={ctx.offersReply}
      onReply={ctx.onReply}
      onReactionToggle={ctx.onReactionToggle}
      onEdit={ctx.onEdit}
      onPinToggle={ctx.onPinToggle}
      onImageViewerRequest={ctx.onImageViewerRequest}
      thumbnailPreference={ctx.thumbnailPreference}
      mediaAutoLoad={ctx.mediaAutoLoad}
      isPinned={(eventId) => ctx.pinned.has(eventId)}
      canDelete={(picture) => mayDelete(picture, ctx)}
    />
  );
}

type Kept = ReturnType<typeof getCachedMessage>;

type SaidProps = Pick<TimelineRowProps, 'item' | 'poll' | 'ctx'> & {
  /** What it said before its edits, where that is shown. */
  earlier: string[];
  /** What it said before it was deleted, where that is shown. */
  kept: Kept;
};

/** What a message says. */
function Said({ item, poll, earlier, kept, ctx }: SaidProps) {
  const { body, eventId, sender } = item;
  const place = { roomId: ctx.roomId, focus: ctx.focus, showHidden: ctx.showHidden };
  switch (body.t) {
    case 'message':
      return (
        <>
          {earlier.map((text) => (
            <Text key={text} size="T300" className={css.EarlierText}>
              {text}
            </Text>
          ))}
          <RenderMessageContent
            roomId={ctx.roomId}
            displayName={ctx.nameOf(sender, item.senderProfile)}
            nameShared={ctx.nameShared(sender, item.senderNameAmbiguous)}
            senderId={sender}
            msgType={msgTypeOf(body.content)}
            ts={item.ts}
            edited={item.edited}
            getContent={<T,>() => fieldsOf(body.content) as T}
            mediaAutoLoad={ctx.mediaAutoLoad}
            urlPreview={ctx.showUrlPreview}
            htmlReactParserOptions={ctx.htmlReactParserOptions}
            linkifyOpts={ctx.linkifyOpts}
            onImageViewerRequest={viewerFor(item, ctx)}
            imageThumbnailPreference={ctx.thumbnailPreference}
            showDeveloperTools={ctx.showDeveloperTools}
          />
        </>
      );
    case 'sticker':
      return (
        <MSticker
          content={fieldsOf(body.content) as unknown as IImageContent}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={ctx.mediaAutoLoad}
              senderId={sender}
              onImageViewerRequest={viewerFor(item, ctx)}
              thumbnailPreference={ctx.thumbnailPreference}
              showDeveloperTools={ctx.showDeveloperTools}
              renderImage={(image) => <Image {...image} />}
              renderViewer={(viewer) => <ImageViewer {...viewer} />}
            />
          )}
        />
      );
    case 'poll':
      return (
        <PollView
          {...place}
          eventId={eventId}
          poll={body.poll}
          content={body.content}
          isOwn={item.isOwn}
          canEnd={item.isOwn || ctx.canRedact}
          nameOf={ctx.sayName}
        />
      );
    case 'pollEnd':
      if (poll?.body.t !== 'poll') {
        const words = getEventDisplayBody(body.eventType, fieldsOf(body.content));
        return (
          <Text size="T400" priority="300">
            {words || 'Poll ended'}
          </Text>
        );
      }
      return (
        <PollView
          {...place}
          eventId={poll.eventId}
          poll={poll.body.poll}
          canEnd={false}
          nameOf={ctx.sayName}
          closedCard
        />
      );
    case 'utd':
      return (
        <Text>
          <UtdContent cause={body.cause} />
        </Text>
      );
    case 'redacted':
      return (
        <RedactedContent
          reason={body.reason}
          cachedBody={kept?.body}
          cachedMsgtype={kept?.msgtype}
        />
      );
    default:
      return (
        <Text>
          <MessageUnsupportedContent />
        </Text>
      );
  }
}

type AroundProps = Pick<MessageProps, 'highlight'> & Partial<MessageProps>;

/** Of a group each picture tells its own state, and has its own marks. */
const aroundPictures = (ctx: TimelineRowContext): AroundProps => ({
  highlight: false,
  onEdit: ctx.onEdit,
  hideSendState: true,
});

/** What stands around the words of a message, and what it alone can do. */
const aroundWords = (
  { item, highlight, edit, hiddenContentVisible, ctx }: TimelineRowProps,
  hasHiddenContent: boolean
): AroundProps => {
  const { body, eventId, inReplyTo, threadSummary } = item;
  const editable = body.t === 'message';
  return {
    highlight,
    edit: edit && editable,
    mayEditTakeFocus: ctx.mayEditTakeFocus,
    onEdit: editable ? ctx.onEdit : undefined,
    canToggleHiddenContent: hasHiddenContent,
    hiddenContentVisible,
    onToggleHiddenContent: ctx.onToggleHiddenContent,
    reply: inReplyTo && (
      <EmbeddedReply
        roomId={ctx.roomId}
        reply={inReplyTo}
        onClick={ctx.onOpenReply}
        senderLook={ctx.senderLook}
      />
    ),
    reactions: item.reactions.length > 0 && (
      <Reactions
        className={css.BelowWords}
        roomId={ctx.roomId}
        item={item}
        canSendReaction={ctx.canSendReaction}
        onReactionToggle={ctx.onReactionToggle}
      />
    ),
    threadSummary: ctx.onOpenThread && eventId && threadSummary && (
      <ThreadChip
        eventId={eventId}
        summary={threadSummary}
        sayName={ctx.sayName}
        onOpen={ctx.onOpenThread}
      />
    ),
  };
};

/**
 * A row that looks like a message. A picture that others join becomes a group,
 * and can be alone again: only what stands in the message is another then, and
 * the message around it stays.
 */
function MessageRow(props: TimelineRowProps) {
  const { item, poll, images, highlightId, collapse, hiddenContentVisible, ctx } = props;
  const { body, eventId } = item;
  const { account } = ctx;

  useLayoutEffect(() => {
    const text = images ? undefined : textToKeep(item);
    if (!text || !eventId) return;
    cacheMessage(account, eventId, text.body, item.sender, item.ts, text.msgtype);
  }, [account, eventId, images, item]);

  const kept = body.t === 'redacted' && eventId ? getCachedMessage(account, eventId) : undefined;
  const earlier = earlierTexts(item);
  const hasHiddenContent = !!(kept?.body || kept?.msgtype) || earlier.length > 0;
  return (
    <Message
      {...messageProps(item, collapse, ctx)}
      {...(images ? aroundPictures(ctx) : aroundWords(props, hasHiddenContent))}
    >
      {images ? (
        <Pictures images={images} highlightId={highlightId} ctx={ctx} />
      ) : (
        <MediaShownForProvider roomId={ctx.roomId} eventId={eventId}>
          <Said
            item={item}
            poll={poll}
            earlier={hiddenContentVisible ? earlier : []}
            kept={hiddenContentVisible ? kept : undefined}
            ctx={ctx}
          />
        </MediaShownForProvider>
      )}
    </Message>
  );
}

/** One row of a timeline. It is drawn again only when something in it is another. */
export const TimelineRowView = memo((props: TimelineRowProps) => {
  const { item, highlight, ctx } = props;
  if (isMessageRow(item)) return <MessageRow {...props} />;
  return <EventLine item={item} highlight={highlight} canDelete={mayDelete(item, ctx)} ctx={ctx} />;
}, isSameRow);
