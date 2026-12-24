import React, { ReactNode, useState } from 'react';
import { AvatarFallback, AvatarImage, color } from 'folds';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';
import colorMXID from '../../../util/colorMXID';

type AvatarPictureProps = {
  /** Whose picture it is, empty while that is not known: the color behind what stands in for it. */
  id: string;
  className?: string;
  src?: string;
  alt?: string;
  renderFallback: () => ReactNode;
};
/** The picture of a person or a room inside an `Avatar`, or what stands in for it. */
export function AvatarPicture({ id, className, src, alt, renderFallback }: AvatarPictureProps) {
  const media = useAvatarMedia(src, { owner: id || undefined });
  const [drawn, setDrawn] = useState<string>();

  if (!media.src) {
    return (
      <AvatarFallback
        ref={media.ref}
        // An initial or an icon says nothing that the name does not.
        aria-hidden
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

  // This very picture, not an earlier one.
  const isDrawn = drawn === media.src;
  return (
    <AvatarImage
      ref={media.ref}
      className={className}
      // Told to the tests.
      data-image-loaded={isDrawn || undefined}
      style={{ backgroundColor: isDrawn ? 'transparent' : color.Secondary.Container }}
      src={media.src}
      alt={alt}
      decoding="async"
      draggable={false}
      onLoad={() => setDrawn(media.src)}
      onError={media.onError}
    />
  );
}
