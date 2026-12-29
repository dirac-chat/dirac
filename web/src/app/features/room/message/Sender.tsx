import React, { MouseEventHandler } from 'react';
import classNames from 'classnames';
import { Avatar, Icon, Icons, Text } from 'folds';
import type { EventItem, Member } from '../../../../backend/protocol.gen';
import { AvatarBase, Time, Username, UsernameBold } from '../../../components/message';
import { PowerIcon } from '../../../components/power';
import { UserAvatar } from '../../../components/user-avatar';
import { IdBeside } from '../../../components/user-id';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { senderNameOf, senderNameShared, useMember } from '../../../hooks/useMembers';
import { useNameColor } from '../../../hooks/useNameColor';
import type { SenderLook } from '../../../hooks/usePowerTags';
import { useLastKnownPortrait } from '../../../utils/currentPortraits';
import { nameInWords } from '../../../utils/nameInWords';
import { namePictureUrl } from '../../../utils/nameHue';
import * as css from './styles.css';

export type Sender = {
  userId: string;
  name: string;
  /** The name does not tell who it is: the ID stands beside it. */
  shared: boolean;
  color?: string;
  picture?: string;
  member?: Member;
};

/** Who sent an item, by what the room knows of them now. `drawn`: the row says so. */
export const useSender = (
  roomId: string,
  { sender: userId, senderProfile, senderNameAmbiguous, ts }: EventItem,
  look: SenderLook | undefined,
  drawn: boolean
): Sender => {
  const member = useMember(roomId, userId);
  const lastKnown = useLastKnownPortrait(roomId, userId, member, ts);
  const picture = namePictureUrl(member, senderProfile, lastKnown);
  return {
    userId,
    name: senderNameOf(member, senderProfile, userId),
    shared: senderNameShared(member, senderNameAmbiguous),
    color: useNameColor(look, picture, drawn),
    picture,
  };
};

type Press = MouseEventHandler<HTMLButtonElement>;

export function SenderPicture({ sender, onClick }: { sender: Sender; onClick: Press }) {
  const mediaUrl = useMediaUrl();
  const { userId, name, picture } = sender;
  return (
    <AvatarBase data-copy="skip">
      <Avatar
        as="button"
        size="300"
        className={css.Picture}
        aria-label={`Profile of ${nameInWords(name)}`}
        data-user-id={userId}
        onClick={onClick}
      >
        <UserAvatar
          userId={userId}
          src={mediaUrl(picture, 48)}
          alt={name}
          renderFallback={() => <Icon size="200" src={Icons.User} filled />}
        />
      </Avatar>
    </AvatarBase>
  );
}

export type HeadProps = {
  sender: Sender;
  look?: SenderLook;
  compact: boolean;
  time: { ts: number; hour24Clock: boolean; dateFormatString: string };
  onUserClick: Press;
  onUsernameClick: Press;
};

/** Who sent a message and when. The name comes first in the page, wherever it stands. */
export function SenderHead({
  sender,
  look,
  compact,
  time,
  onUserClick,
  onUsernameClick,
}: HeadProps) {
  const { userId, name, shared, color } = sender;
  const role = look?.tagIcon && (
    <span className={css.Role}>
      <PowerIcon size="100" iconSrc={look.tagIcon} name={look.tagName} />
    </span>
  );
  const pressed = (
    <Username
      as="button"
      className={shared && !compact ? css.NameBesideId : undefined}
      style={{ color }}
      data-copy="name"
      data-user-id={userId}
      onClick={onUsernameClick}
      onContextMenu={onUserClick}
    >
      <Text as="span" size="T400" truncate>
        <UsernameBold>{name}</UsernameBold>
      </Text>
    </Username>
  );
  if (compact) {
    return (
      <div
        className={classNames(css.CompactHead, shared && css.CompactHeadWithId)}
        data-copy="skip"
      >
        <div className={css.CompactWho}>
          <div className={css.CompactName}>
            {pressed}
            {role}
          </div>
          {shared && <IdBeside userId={userId} />}
        </div>
        <Time compact {...time} />
      </div>
    );
  }
  return (
    <div className={css.Head} data-copy="skip">
      <div className={css.Who}>
        {pressed}
        {role}
        {shared && <IdBeside userId={userId} />}
      </div>
      {!shared && (
        <span className={css.PointedId}>
          <Text as="span" size="T200" priority="300" dir="ltr" truncate>
            {userId}
          </Text>
          <Text as="span" size="T200" priority="300">
            |
          </Text>
        </span>
      )}
      <Time {...time} />
    </div>
  );
}
