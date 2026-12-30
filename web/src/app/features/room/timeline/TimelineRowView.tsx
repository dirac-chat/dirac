import React, { ReactNode, memo, useEffect, useState } from 'react';
import { Box, Chip, Icon, Icons, Text, config } from 'folds';
import {
  EmbeddedReply,
  MessageUnsupportedContent,
  Time,
  RedactedContent,
  MSticker,
  ImageContent,
  EventContent,
  EventDeveloperInfo,
  UtdContent,
} from '../../../components/message';
import { getEventDisplayBody, plainBodyOf } from '../../../utils/room';
import { Reactions, Message, Event } from '../message';
import { humanizeEventType } from '../stateEventParser';
import { indefiniteArticle } from '../../../utils/article';
import { parseMembership, parseProfileChange } from '../memberEventParser';
import { IImageContent } from '../../../../types/matrix/common';
import { RenderMessageContent } from '../../../components/RenderMessageContent';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { EventItem, ThreadSummary, UserRef } from '../../../../backend/protocol.gen';
import { useCommand } from '../../../../backend/hooks';
import { nameWithId } from '../../../hooks/useMembers';
import { sentContent } from '../timelineRows';
import { PollView } from '../message/PollView';
import { cacheMessage, getCachedMessage } from '../../../plugins/message-cache';
import { CompactedImageGroup } from '../message/CompactedImageGroup';
import { MediaShownForProvider } from '../../../hooks/useMediaShownFor';
import { nameInWords } from '../../../utils/nameInWords';
import { TimelineRowContext, TimelineRowProps } from './rowContext';

type ThreadSummaryChipProps = {
  eventId: string;
  summary: ThreadSummary;
  nameOf: (userId: string, profile?: UserRef) => string;
  onOpen: (eventId: string) => void;
};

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

export const TimelineRowView = memo(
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
