import React, { ComponentProps } from 'react';
import { Avatar, Icon, Icons } from 'folds';
import type { Member } from '../../backend/protocol.gen';
import { useMediaUrl } from '../hooks/useMediaClient';
import { memberName } from '../hooks/useMembers';
import { UserAvatar } from './user-avatar';

type PersonFaceProps = Omit<ComponentProps<typeof Avatar>, 'size' | 'children'> & {
  userId: string;
  member: Member | undefined;
  /** How large a picture is asked for, in pixels. */
  asked: number;
};

const nobody = () => <Icon size="50" src={Icons.User} filled />;

/** The small picture of a member of a room in a line or a list of people. */
export function PersonFace({ userId, member, asked, ...props }: PersonFaceProps) {
  const mediaUrl = useMediaUrl();
  return (
    <Avatar size="200" {...props}>
      <UserAvatar
        userId={userId}
        src={mediaUrl(member?.avatarUrl, asked)}
        alt={memberName(member, userId)}
        renderFallback={nobody}
      />
    </Avatar>
  );
}
