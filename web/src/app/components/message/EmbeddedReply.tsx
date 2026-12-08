import { Box, Text, as, color, toRem } from 'folds';
import React, { MouseEventHandler, ReactNode, useMemo } from 'react';
import { getEventDisplayBody, trimReplyFromBody } from '../../utils/room';
import { LinePlaceholder } from './placeholder';
import { randomNumberBetween } from '../../utils/common';
import { MessageDeletedContent, MessageFailedContent, UtdContent } from './content';
import {
  scaleSystemEmoji,
  scaleSystemEmojiWithSpoilers,
} from '../../plugins/react-custom-html-parser';
import { ReplyLayout, ThreadIndicator } from './Reply';
import { EventBody, InReplyTo } from '../../../backend/protocol.gen';
import { memberName, useMember } from '../../hooks/useMembers';
import { usePictureNameColor } from '../../hooks/usePictureNameColor';
import { namePictureUrl } from '../../utils/nameHue';
import { useLastKnownPortrait } from '../../utils/currentPortraits';

/** One line that stands for an event inside another. */
const previewOf = (body: EventBody): ReactNode => {
  switch (body.t) {
    case 'message':
    case 'sticker':
    case 'poll':
    case 'pollEnd':
    case 'state':
    case 'other': {
      const content =
        body.content && typeof body.content === 'object' && !Array.isArray(body.content)
          ? (body.content as Record<string, unknown>)
          : {};
      const formattedBody =
        content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string'
          ? content.formatted_body
          : undefined;
      if (formattedBody?.includes('data-mx-spoiler')) {
        return scaleSystemEmojiWithSpoilers(formattedBody);
      }
      const text = getEventDisplayBody(
        body.t === 'sticker' ? 'm.sticker' : body.eventType,
        content
      );
      return text ? scaleSystemEmoji(trimReplyFromBody(text)) : <MessageFailedContent />;
    }
    case 'redacted':
      return <MessageDeletedContent />;
    case 'utd':
      return <UtdContent cause={body.cause} />;
    default:
      return <MessageFailedContent />;
  }
};

type EmbeddedReplyProps = {
  roomId: string;
  /** The event this message replies to, as the timeline carries it. */
  reply: InReplyTo;
  threadRootId?: string;
  showThreadIndicator?: boolean;
  onClick?: MouseEventHandler;
  /** The color of a sender's name, as the timeline shows it. */
  senderColor?: (userId: string) => string | undefined;
  /** The sender's name may take its color from their profile picture (the timeline). */
  pictureNameColor?: boolean;
};

/**
 * The line above a message that says what it replies to. Clicking it reads
 * `data-event-id` to open that event.
 */
export const EmbeddedReply = as<'div', EmbeddedReplyProps>(
  (
    {
      roomId,
      reply,
      threadRootId,
      showThreadIndicator = true,
      onClick,
      senderColor,
      pictureNameColor,
      ...props
    },
    ref
  ) => {
    const placeholderWidth = useMemo(() => randomNumberBetween(40, 400), []);
    const event = reply.event.t === 'ready' ? reply.event.event : undefined;
    const sender = event?.sender;
    const member = useMember(roomId, sender ?? '');
    const lastPortrait = useLastKnownPortrait(roomId, sender, member, event?.ts);

    const pictureColor = usePictureNameColor(
      namePictureUrl(member, event?.senderProfile, lastPortrait),
      !!pictureNameColor && !!sender
    );
    const usernameColor = pictureColor ?? (sender ? senderColor?.(sender) : undefined);

    let content: ReactNode;
    if (event) {
      content = (
        <Text size="T300" truncate>
          {previewOf(event.body)}
        </Text>
      );
    } else if (reply.event.t === 'loading') {
      content = (
        <LinePlaceholder
          style={{
            backgroundColor: color.SurfaceVariant.ContainerActive,
            width: toRem(placeholderWidth),
            maxWidth: '100%',
          }}
        />
      );
    } else {
      content = (
        <Text size="T300" truncate>
          <MessageFailedContent />
        </Text>
      );
    }

    return (
      <Box direction="Row" gap="200" alignItems="Center" {...props} ref={ref}>
        {showThreadIndicator && threadRootId && (
          <ThreadIndicator as="button" data-event-id={threadRootId} onClick={onClick} />
        )}
        <ReplyLayout
          as="button"
          userColor={usernameColor}
          username={
            sender && (
              <Text size="T300" truncate>
                <b>{memberName(event?.senderProfile ?? member, sender)}</b>
              </Text>
            )
          }
          data-event-id={reply.eventId}
          onClick={onClick}
        >
          {content}
        </ReplyLayout>
      </Box>
    );
  }
);
