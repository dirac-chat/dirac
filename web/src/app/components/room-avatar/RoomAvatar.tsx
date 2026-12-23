import { AvatarFallback, AvatarImage, Icon, Icons, color } from 'folds';
import React, { ComponentProps, ReactNode, forwardRef } from 'react';
import * as css from './RoomAvatar.css';
import { getRoomIconSrc } from '../../utils/room';
import { RoomType } from '../../../types/matrix/room';
import colorMXID from '../../../util/colorMXID';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';

type RoomAvatarProps = {
  roomId: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};

export function RoomAvatar({ roomId, src, alt, renderFallback }: RoomAvatarProps) {
  const { src: avatarSrc, ref, onError } = useAvatarMedia(src, { owner: roomId });

  if (!avatarSrc) {
    return (
      <AvatarFallback
        ref={ref}
        // An initial or an icon says nothing that the name does not.
        aria-hidden
        style={{ backgroundColor: colorMXID(roomId ?? ''), color: color.Surface.Container }}
        className={css.RoomAvatar}
      >
        {renderFallback()}
      </AvatarFallback>
    );
  }

  return (
    <AvatarImage
      className={css.RoomAvatar}
      src={avatarSrc}
      alt={alt}
      ref={ref}
      decoding="async"
      onError={onError}
      onLoad={(event) => event.currentTarget.setAttribute('data-image-loaded', 'true')}
      draggable={false}
    />
  );
}

export const RoomIcon = forwardRef<
  SVGSVGElement,
  Omit<ComponentProps<typeof Icon>, 'src'> & {
    joinRule?: string;
    space?: boolean;
    roomType?: string;
  }
>(({ joinRule, space, ...props }, ref) => {
  const iconProps = { ...props };
  const { roomType } = iconProps as { roomType?: string };
  delete (iconProps as { roomType?: string }).roomType;
  return (
    <Icon
      src={getRoomIconSrc(Icons, roomType ?? (space ? RoomType.Space : undefined), joinRule)}
      {...iconProps}
      ref={ref}
    />
  );
});
