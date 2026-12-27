import React, { ComponentProps, ReactNode } from 'react';
import { Icon, Icons } from 'folds';
import { getRoomIconSrc } from '../../utils/room';
import { AvatarPicture } from '../avatar/AvatarPicture';

type RoomAvatarProps = {
  roomId: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
  /** For a direct chat, who it is with (`chatPerson`). */
  person?: ComponentProps<typeof AvatarPicture>['person'];
};
export function RoomAvatar({ roomId, ...props }: RoomAvatarProps) {
  // Some rooms are shown before their ID is known.
  return <AvatarPicture id={roomId ?? ''} {...props} />;
}

type RoomIconProps = Omit<ComponentProps<typeof Icon>, 'src'> & {
  joinRule?: string;
  roomType?: string;
};
export function RoomIcon({ joinRule, roomType, ...props }: RoomIconProps) {
  return <Icon src={getRoomIconSrc(Icons, roomType, joinRule)} {...props} />;
}
