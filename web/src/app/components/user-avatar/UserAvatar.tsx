import { AvatarFallback, AvatarImage, color } from 'folds';
import React, { ReactNode } from 'react';
import classNames from 'classnames';
import * as css from './UserAvatar.css';
import colorMXID from '../../../util/colorMXID';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';

type UserAvatarProps = {
  className?: string;
  userId: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};

export function UserAvatar({ className, userId, src, alt, renderFallback }: UserAvatarProps) {
  const { src: avatarSrc, ref, onError } = useAvatarMedia(src, { owner: userId });

  if (!avatarSrc) {
    return (
      <AvatarFallback
        ref={ref}
        // An initial or an icon says nothing that the name does not.
        aria-hidden
        style={{ backgroundColor: colorMXID(userId), color: color.Surface.Container }}
        className={classNames(css.UserAvatar, className)}
      >
        {renderFallback()}
      </AvatarFallback>
    );
  }

  return (
    <AvatarImage
      className={classNames(css.UserAvatar, className)}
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
