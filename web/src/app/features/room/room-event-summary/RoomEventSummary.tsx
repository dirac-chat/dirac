import React, { MouseEventHandler, ReactNode } from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { Avatar, Box, Chip, Icon, Icons, Text, color } from 'folds';
import {
  AvatarBase,
  DefaultPlaceholder,
  EmbeddedReply,
  ImageContent,
  MessageUnsupportedContent,
  ModernLayout,
  MSticker,
  RedactedContent,
  Time,
  Username,
  UsernameBold,
  UtdContent,
} from '../../../components/message';
import { UserAvatar } from '../../../components/user-avatar';
import { MessageContent } from '../../../components/RenderMessageContent';
import { MentionSenderProvider } from '../../../components/NotificationText';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { PowerIcon } from '../../../components/power';
import * as customHtmlCss from '../../../styles/CustomHtml.css';
import { EventItem, PollState } from '../../../../backend/protocol.gen';
import { IImageContent } from '../../../../types/matrix/common';
import { useSetting } from '../../../state/hooks/settings';
import { useLinkPreviews } from '../../../state/hooks/encUrlPreview';
import { useRoomSummary } from '../../../hooks/useRooms';
import { settingsAtom } from '../../../state/settings';
import { useRoomMediaAutoLoad } from '../../../state/hooks/hiddenMedia';
import { SenderLook, useSenderLook } from '../../../hooks/usePowerTags';
import { useRoomDetails } from '../../../hooks/useRoomDetails';
import { senderNameOf, useMember, useMemberLookup } from '../../../hooks/useMembers';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useMessageParsing } from '../useMessageParsing';
import { useNameColor } from '../../../hooks/useNameColor';
import { namePictureUrl } from '../../../utils/nameHue';
import { useLastKnownPortrait } from '../../../utils/currentPortraits';
import { getEventDisplayBody } from '../../../utils/room';

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function PollSummary({ poll }: { poll: PollState }) {
  const answers = poll.answers.map((answer) => answer.text).filter((text) => text.length > 0);
  return (
    <Box grow="Yes" direction="Column" gap="100">
      <Text size="T400">
        <b>{`📊 ${poll.question || 'Poll'}`}</b>
      </Text>
      {answers.slice(0, 5).map((answer, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <Text key={`${i}-${answer}`} size="T300" priority="300">
          {answer}
        </Text>
      ))}
    </Box>
  );
}

export type RoomEventSummaryRenderer = {
  roomId: string;
  mediaAutoLoad: boolean;
  urlPreview: boolean;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  senderLook: (userId: string) => SenderLook;
  hour24Clock: boolean;
  dateFormatString: string;
};

/**
 * What the cards of a list of a room's messages share: how a message reads,
 * as in the timeline, and how its sender is shown.
 */
export function useRoomEventSummaryRenderer(
  roomId: string,
  direct: boolean
): RoomEventSummaryRenderer {
  const memberOf = useMemberLookup(roomId);
  const { linkifyOpts, htmlReactParserOptions } = useMessageParsing(roomId, memberOf);
  const mediaAutoLoad = useRoomMediaAutoLoad(roomId);
  const urlPreview = useLinkPreviews(useRoomSummary(roomId));
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  // Names in the color of their power tag, with its icon, as in the timeline.
  const senderLook = useSenderLook(roomId, useRoomDetails(roomId), direct);

  return {
    roomId,
    mediaAutoLoad,
    urlPreview,
    htmlReactParserOptions,
    linkifyOpts,
    senderLook,
    hour24Clock,
    dateFormatString,
  };
}

/** What a message says, as the timeline shows it. */
const renderContent = (item: EventItem, senderName: string, r: RoomEventSummaryRenderer) => {
  const { body } = item;
  if (body.t === 'redacted') return <RedactedContent reason={body.reason} />;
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
            autoPlay={r.mediaAutoLoad}
            senderId={item.sender}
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
    return (
      <MentionSenderProvider senderId={item.sender}>
        <MessageContent
          roomId={r.roomId}
          displayName={senderName}
          senderId={item.sender}
          msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
          ts={item.ts}
          edited={item.edited}
          getContent={getContent}
          mediaAutoLoad={r.mediaAutoLoad}
          urlPreview={r.urlPreview}
          htmlReactParserOptions={r.htmlReactParserOptions}
          linkifyOpts={r.linkifyOpts}
          outlineAttachment
        />
      </MentionSenderProvider>
    );
  }
  if (body.t === 'poll') return <PollSummary poll={body.poll} />;
  if (body.t === 'pollEnd') {
    return (
      <Text size="T400">
        {getEventDisplayBody(body.eventType, asObject(body.content)) || 'Poll ended'}
      </Text>
    );
  }
  if (body.t === 'other' || body.t === 'failedToParse') {
    return (
      <Box grow="Yes" direction="Column">
        <Text size="T400" priority="300">
          <code className={customHtmlCss.Code}>{body.eventType}</code>
          {' event'}
        </Text>
      </Box>
    );
  }
  return (
    <Text>
      <MessageUnsupportedContent />
    </Text>
  );
};

type RoomEventSummaryCardProps = {
  /** The event, `undefined` while it loads, `null` when it could not be. */
  item: EventItem | null | undefined;
  renderer: RoomEventSummaryRenderer;
  /** Shows the event where it stands in the room, in its thread if it has one. */
  onOpen: (threadRootId?: string) => void;
  action?: ReactNode;
};

/**
 * One message of a list of a room's messages (pinned, recent mentions): its
 * sender, when it was sent and what it says, as in the timeline, with a
 * way to open it in the room.
 */
export function RoomEventSummaryCard({
  item,
  renderer,
  onOpen,
  action,
}: RoomEventSummaryCardProps) {
  const mediaUrl = useMediaUrl();
  // The member list can arrive after the event: the card shows the
  // sender's name and picture once it does.
  const member = useMember(renderer.roomId, item?.sender ?? '');
  // The name in the color the timeline gives it.
  const lastPortrait = useLastKnownPortrait(renderer.roomId, item?.sender, member, item?.ts);
  const nameColor = useNameColor(
    item ? renderer.senderLook(item.sender) : undefined,
    namePictureUrl(member, item?.senderProfile, lastPortrait),
    !!item
  );

  const handleOpenClick: MouseEventHandler = (evt) => {
    evt.stopPropagation();
    // A message in a thread opens in its thread; so does the message a
    // thread starts at.
    const threadRootId = item?.threadRoot ?? (item?.threadSummary ? item.eventId : undefined);
    onOpen(threadRootId);
  };

  const openChip = (
    <Box shrink="No" gap="200" alignItems="Center">
      <Chip onClick={handleOpenClick} variant="Secondary" radii="Pill">
        <Text size="T200">Open</Text>
      </Chip>
      {action}
    </Box>
  );

  if (item === undefined) return <DefaultPlaceholder variant="Secondary" />;
  if (item === null) {
    return (
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center">
        <Box>
          <Text style={{ color: color.Critical.Main }}>Failed to load message!</Text>
        </Box>
        {openChip}
      </Box>
    );
  }

  const { sender } = item;
  // The name and picture the message was sent under, as the timeline shows them.
  const displayName = senderNameOf(member, item.senderProfile, sender);
  const avatarMxc = item.senderProfile?.avatarUrl ?? member?.avatarUrl;
  const look = renderer.senderLook(sender);

  return (
    <ModernLayout
      before={
        <AvatarBase>
          <Avatar size="300">
            <UserAvatar
              userId={sender}
              src={mediaUrl(avatarMxc, 48)}
              alt={displayName}
              renderFallback={() => <Icon size="200" src={Icons.User} filled />}
            />
          </Avatar>
        </AvatarBase>
      }
    >
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
        <Box gap="200" alignItems="Baseline">
          <Box alignItems="Center" gap="200">
            <Username style={{ color: nameColor }} data-user-id={sender}>
              <Text as="span" truncate>
                <UsernameBold>{displayName}</UsernameBold>
              </Text>
            </Username>
            {look.tagIcon && <PowerIcon size="100" iconSrc={look.tagIcon} name={look.tagName} />}
          </Box>
          <Time
            ts={item.ts}
            hour24Clock={renderer.hour24Clock}
            dateFormatString={renderer.dateFormatString}
          />
        </Box>
        {openChip}
      </Box>
      {item.inReplyTo && (
        <EmbeddedReply
          roomId={renderer.roomId}
          reply={item.inReplyTo}
          threadRootId={item.threadRoot}
          onClick={handleOpenClick}
          senderLook={renderer.senderLook}
        />
      )}
      {renderContent(item, displayName, renderer)}
    </ModernLayout>
  );
}
