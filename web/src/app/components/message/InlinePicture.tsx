import React from 'react';
import { useCachedMediaSrc } from '../../hooks/useCachedMediaSrc';
import * as css from '../../styles/CustomHtml.css';

type InlinePictureProps = {
  mxc: string;
  roomId?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
};

/**
 * A picture within the text of a message. Where media does not load by
 * itself, its description shows, and loads it when pressed.
 */
export function InlinePicture({ mxc, roomId, alt, title, width, height }: InlinePictureProps) {
  const { src, ref, load, error, onError } = useCachedMediaSrc(mxc, {
    roomId,
    size: css.IMG_MAX_WIDTH,
    persist: false,
  });
  const label = alt || title;
  return (
    <span ref={ref} className={css.InlinePicture}>
      {src ? (
        <img
          className={css.InlinePictureImg}
          src={src}
          alt={alt}
          title={title}
          width={width}
          height={height}
          decoding="async"
          onError={() => onError(src)}
        />
      ) : (
        <button
          type="button"
          className={css.InlinePictureButton}
          title={error ? 'Picture unavailable. Try again' : 'Load picture'}
          aria-label={label ? `Load ${label}` : 'Load picture'}
          onClick={(event) => {
            // It may stand within a link.
            event.preventDefault();
            load();
          }}
        >
          {label || 'View picture'}
        </button>
      )}
    </span>
  );
}
