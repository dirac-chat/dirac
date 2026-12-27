import React from 'react';
import { Avatar, Text, toRem } from 'folds';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { UserAvatar } from '../../../components/user-avatar';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { nameInitials } from '../../../utils/common';
import type { ReactionSearchPredicate } from '../searchIndex';
import * as css from './pick.css';
import { chatPerson } from '../../../state/rooms';

export type Emoji = NonNullable<ReactionSearchPredicate['reactions']>[number];

const square = (size: number) => ({ width: toRem(size), height: toRem(size) });

/** Someone's picture, or the first letter of their name. */
export function PersonPicture({
  person,
  size,
}: {
  person: { userId: string; name: string; avatarUrl?: string };
  size: number;
}) {
  return (
    <Avatar aria-hidden className={css.Picture} style={square(size)}>
      <UserAvatar
        userId={person.userId}
        src={person.avatarUrl}
        alt=""
        renderFallback={() => (
          <Text as="span" size={size > 28 ? 'H6' : 'T200'}>
            {nameInitials(person.name)}
          </Text>
        )}
      />
    </Avatar>
  );
}

/** A room's picture, or the sign of its kind; of a chat, the first letter. */
export function RoomPicture({ room, size }: { room: RoomSummary; size: number }) {
  return (
    <Avatar aria-hidden className={css.Picture} style={square(size)}>
      <RoomAvatar
        roomId={room.roomId}
        src={room.avatarUrl}
        person={chatPerson(room)}
        alt=""
        renderFallback={() =>
          room.isDirect ? (
            <Text as="span" size={size > 28 ? 'H6' : 'T200'}>
              {nameInitials(room.name)}
            </Text>
          ) : (
            <RoomIcon
              size={size > 28 ? '200' : '50'}
              joinRule={room.joinRule}
              roomType={room.roomType}
              filled
            />
          )
        }
      />
    </Avatar>
  );
}

export function EmojiPicture({ emoji, size = 24 }: { emoji: Emoji; size?: number }) {
  const media = useMediaClient();
  return (
    <span aria-hidden className={css.Sign} style={{ ...square(size), fontSize: toRem(size - 4) }}>
      {emoji.reactionMxcUrl ? (
        <img
          className={css.SignImage}
          src={media.mxcUrlToHttp(emoji.reactionMxcUrl) ?? undefined}
          alt=""
        />
      ) : (
        emoji.reactionUnicode ?? emoji.shortcode
      )}
    </span>
  );
}
