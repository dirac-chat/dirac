import React, { CSSProperties, MouseEventHandler } from 'react';
import classNames from 'classnames';
import type { Pan } from '../../hooks/usePan';
import { ImageViewerImgSpoiler } from './ImageViewer.css';
import * as css from './viewerFrame.css';

type ViewerPictureProps = {
  src: string;
  alt: string;
  zoom: number;
  pan: Pan;
  cursor: CSSProperties['cursor'];
  /** Covered until it is asked for: it can be neither moved nor looked at closer. */
  covered: boolean;
  /** It follows a hand, and does not glide there. */
  atOnce: boolean;
  onBroken: () => void;
  onMouseDown: MouseEventHandler<HTMLElement>;
  onDoubleClick: () => void;
};

/** The picture itself. What moves it reckons in its own pixels, from its middle. */
export function ViewerPicture({
  src,
  alt,
  zoom,
  pan: { translateX, translateY },
  cursor,
  covered,
  atOnce,
  onBroken,
  onMouseDown,
  onDoubleClick,
}: ViewerPictureProps) {
  return (
    <img
      className={classNames(css.Picture, atOnce && css.AtOnce, covered && ImageViewerImgSpoiler)}
      style={{
        cursor,
        transform: `scale(${zoom}) translate(${translateX}px, ${translateY}px)`,
      }}
      src={src}
      alt={alt}
      draggable={false}
      onError={onBroken}
      onMouseDown={covered ? undefined : onMouseDown}
      onDoubleClick={covered ? undefined : onDoubleClick}
    />
  );
}
