import { JoinRule } from 'matrix-js-sdk';
import { AvatarFallback, AvatarImage, Icon, Icons, color } from 'folds';
import React, {
  ComponentProps,
  ReactEventHandler,
  ReactNode,
  forwardRef,
  useEffect,
  useState,
} from 'react';
import * as css from './RoomAvatar.css';
import { getRoomIconSrc } from '../../utils/room';
import { RoomType } from '../../../types/matrix/room';
import colorMXID from '../../../util/colorMXID';

type RoomAvatarProps = {
  roomId: string;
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

export function RoomAvatar({ roomId, src, alt, renderFallback }: RoomAvatarProps) {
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

export const RoomIcon = forwardRef<
  SVGSVGElement,
  Omit<ComponentProps<typeof Icon>, 'src'> & {
    joinRule: JoinRule;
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
