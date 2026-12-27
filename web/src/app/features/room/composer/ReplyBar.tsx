import React, { ReactNode } from 'react';
import { Icon, IconButton, Icons, Text } from 'folds';
import { ReplyLayout, ThreadIndicator } from '../../../components/message';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { senderNameOf, senderNameShared, useMember } from '../../../hooks/useMembers';
import { useMemberNameColor } from '../../../hooks/useNameColor';
import { useSenderLook } from '../../../hooks/usePowerTags';
import { useRoomDetails } from '../../../hooks/useRoomDetails';
import { scaleSystemEmojiWithSpoilers } from '../../../plugins/react-custom-html-parser';
import type { IReplyDraft } from '../../../state/room/roomInputDrafts';
import { trimReplyFromBody } from '../../../utils/room';
import { sanitizeText } from '../../../utils/sanitize';
import { hasSpoiler, onlySpoilers } from '../../../utils/spoilers';
import * as css from './composer.css';

/** The line over the text that says what the box is about to do, with what ends it. */
export function BoxBar({
  label,
  onCancel,
  isFixed = false,
  children,
}: {
  label: string;
  onCancel: () => void;
  /** It can no longer be ended. */
  isFixed?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={css.Bar}>
      <IconButton
        onClick={onCancel}
        disabled={isFixed}
        variant="SurfaceVariant"
        size="300"
        radii="300"
        aria-label={label}
      >
        <Icon src={Icons.Cross} size="50" />
      </IconButton>
      {children}
    </div>
  );
}

type ReplyBarProps = {
  roomId: string;
  /** In a direct chat everybody's name has a color of their own. */
  direct: boolean;
  reply: IReplyDraft;
  isInThread: boolean;
  onCancel: () => void;
};

/** Whom and what the message answers. */
export function ReplyBar({ roomId, direct, reply, isInThread, onCancel }: ReplyBarProps) {
  const { body, formattedBody } = reply;
  // Nothing shows of a person who is ignored, also since the reply was begun.
  const isIgnored = useIgnoredUsers().includes(reply.userId ?? '');
  const userId = isIgnored ? undefined : reply.userId;
  const member = useMember(roomId, userId ?? '');
  const look = useSenderLook(roomId, useRoomDetails(roomId), direct);
  const color = useMemberNameColor(roomId, userId, userId ? look(userId) : undefined);

  const words = hasSpoiler(formattedBody)
    ? onlySpoilers(formattedBody)
    : sanitizeText(trimReplyFromBody(body));
  const isKnown = userId !== undefined && words.trim() !== '';

  return (
    <BoxBar label="Cancel reply" onCancel={onCancel}>
      <div className={css.Answered}>
        {isInThread && <ThreadIndicator />}
        <ReplyLayout
          userColor={color}
          username={
            <Text size="T300" truncate>
              <b>{userId ? senderNameOf(member, undefined, userId) : 'Reply'}</b>
            </Text>
          }
          userId={userId && senderNameShared(member) ? userId : undefined}
        >
          <Text size="T300" truncate dir="auto">
            {isKnown ? scaleSystemEmojiWithSpoilers(words) : 'Message unavailable'}
          </Text>
        </ReplyLayout>
      </div>
    </BoxBar>
  );
}
