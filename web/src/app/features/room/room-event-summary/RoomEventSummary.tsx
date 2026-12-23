import React from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { Box, Text } from 'folds';
import {
  ImageContent,
  MessageUnsupportedContent,
  MSticker,
  RedactedContent,
  UtdContent,
} from '../../../components/message';
import { MessageContent } from '../../../components/RenderMessageContent';
import { MentionSenderProvider } from '../../../components/NotificationText';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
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
import { useMemberLookup } from '../../../hooks/useMembers';
import { useMessageParsing } from '../useMessageParsing';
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
 * What the rows of a list of a room's messages share: how a message reads,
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
export const renderContent = (item: EventItem, senderName: string, r: RoomEventSummaryRenderer) => {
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
