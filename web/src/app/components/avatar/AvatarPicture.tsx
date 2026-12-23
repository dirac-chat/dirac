import React, { ReactNode, useState } from 'react';
import { AvatarFallback, AvatarImage, color } from 'folds';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';
import colorMXID from '../../../util/colorMXID';

type AvatarPictureProps = {
  /** Whose picture it is: the color behind what stands in for it. */
  id: string;
  className?: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};
/** The picture of a person or a room inside an `Avatar`, or what stands in for it. */
export function AvatarPicture({ id, className, src, alt, renderFallback }: AvatarPictureProps) {
  const media = useAvatarMedia(src);
  const [drawn, setDrawn] = useState<string>();

  if (!media.src) {
    return (
      <AvatarFallback
        ref={media.ref}
        className={className}
        style={{
          backgroundColor: colorMXID(id),
          color: color.Surface.Container,
          textTransform: 'capitalize',
        }}
      >
        {renderFallback()}
      </AvatarFallback>
    );
  }

  return (
    <AvatarImage
      ref={media.ref}
      className={className}
      // A plain color until this very picture is drawn, not an earlier one.
      style={{
        backgroundColor: drawn === media.src ? 'transparent' : color.Secondary.Container,
      }}
      src={media.src}
      alt={alt}
      decoding="async"
      draggable={false}
      onLoad={() => setDrawn(media.src)}
      onError={media.onError}
    />
  );
}
