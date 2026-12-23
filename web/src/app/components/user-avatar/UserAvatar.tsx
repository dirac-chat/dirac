import React, { ReactNode } from 'react';
import { AvatarPicture } from '../avatar/AvatarPicture';

type UserAvatarProps = {
  className?: string;
  userId: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};
export function UserAvatar({ userId, ...props }: UserAvatarProps) {
  return <AvatarPicture id={userId} {...props} />;
}
