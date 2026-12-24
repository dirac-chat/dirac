import React, { MouseEvent } from 'react';
import { Avatar, Icon, Icons } from 'folds';
import type { Member } from '../../../backend/protocol.gen';
import { UserAvatar } from '../../components/user-avatar';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberName } from '../../hooks/useMembers';
import { useOpenPersonCard } from '../../state/personCard';
import { getMouseEventCords } from '../../utils/dom';

type PersonProps = { userId: string; member: Member | undefined };

const nobody = () => <Icon filled src={Icons.User} size="50" />;

/** The picture of somebody in a call, or what stands in for one. */
export function PersonPicture({ userId, member }: PersonProps) {
  const mediaUrl = useMediaUrl();
  const picture = mediaUrl(member?.avatarUrl, 96);
  const name = memberName(member, userId);
  return <UserAvatar src={picture} alt={name} userId={userId} renderFallback={nobody} />;
}

/** The same with a frame of its own, for a list. */
export function PersonAvatar(props: PersonProps) {
  return (
    <Avatar radii="400" size="200">
      <PersonPicture {...props} />
    </Avatar>
  );
}

/** What a press on somebody in a call does: their profile opens on that `side` of it. */
export const useOpenProfile = (roomId: string, side: 'Top' | 'Right') => {
  const open = useOpenPersonCard();
  return (userId: string) => (evt: MouseEvent) =>
    open(roomId, userId, getMouseEventCords(evt.nativeEvent), side);
};
