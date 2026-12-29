import React, { CSSProperties, useMemo } from 'react';
import { useCachedMediaSrc } from '../../hooks/useCachedMediaSrc';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import * as css from '../../styles/CustomHtml.css';

type InlinePictureProps = {
  mxc: string;
  roomId?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
};

/** A size in whole pixels or parts of one; a picture may also come with none, or with another kind. */
const pixels = (size: string | number | undefined): number | undefined =>
  /^\d+(?:\.\d+)?$/.test(String(size)) ? Number(size) : undefined;

/** The size its sender gave a picture, no larger than one may be and in its proportions. */
export const pictureSize = (width?: string | number, height?: string | number): CSSProperties => {
  const [wide, high] = [pixels(width), pixels(height)];
  if (wide && high) {
    const scale = Math.min(1, css.IMG_MAX_WIDTH / wide, css.IMG_MAX_HEIGHT / high);
    return { width: wide * scale, height: 'auto', aspectRatio: `${wide} / ${high}` };
  }
  // More than there is room for says nothing about the picture.
  return {
    width: wide && wide <= css.IMG_MAX_WIDTH ? wide : undefined,
    height: high && high <= css.IMG_MAX_HEIGHT ? high : undefined,
  };
};

/**
 * A picture within the text of a message. Where media does not load by
 * itself, its description shows, and loads it when pressed.
 */
export function InlinePicture({ mxc, roomId, alt, title, width, height }: InlinePictureProps) {
  const { src, ref, load, error, onError } = useCachedMediaSrc(mxc, {
    autoLoad: useRoomMediaAutoLoad(roomId ?? ''),
    size: css.IMG_MAX_WIDTH,
    persist: false,
  });
  const label = alt || title;
  const style = useMemo(() => pictureSize(width, height), [width, height]);
  return (
    <span ref={ref} className={css.InlinePicture}>
      {src ? (
        <img
          className={css.InlinePictureImg}
          src={src}
          alt={alt}
          title={title}
          style={style}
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
