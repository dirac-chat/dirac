import { AvatarFallback, AvatarImage, color } from 'folds';
import React, { ReactEventHandler, ReactNode, useEffect, useState } from 'react';
import classNames from 'classnames';
import * as css from './UserAvatar.css';
import colorMXID from '../../../util/colorMXID';

type UserAvatarProps = {
  className?: string;
  userId: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};

const getAvatarSrc = (src: string | undefined, retryAttempt: number): string | undefined => {
  if (!src) return undefined;
  if (retryAttempt === 0) return src;

  try {
    const parsed = new URL(src);
    parsed.searchParams.set('_cinny_avatar_retry', String(retryAttempt));
    return parsed.toString();
  } catch {
    const separator = src.includes('?') ? '&' : '?';
    return `${src}${separator}_cinny_avatar_retry=${retryAttempt}`;
  }
};

export function UserAvatar({ className, userId, src, alt, renderFallback }: UserAvatarProps) {
  const [error, setError] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);

  useEffect(() => {
    setError(false);
    setRetryAttempt(0);
  }, [src]);

  const avatarSrc = getAvatarSrc(src, retryAttempt);

  const handleLoad: ReactEventHandler<HTMLImageElement> = (evt) => {
    evt.currentTarget.setAttribute('data-image-loaded', 'true');
  };

  if (!avatarSrc || error) {
    return (
      <AvatarFallback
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
      onError={() => {
        if (retryAttempt === 0) {
          setRetryAttempt(1);
          return;
        }
        setError(true);
      }}
      onLoad={handleLoad}
      draggable={false}
    />
  );
}
