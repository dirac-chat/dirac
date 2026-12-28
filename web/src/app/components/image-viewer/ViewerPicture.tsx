/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { CSSProperties, MouseEventHandler } from 'react';
import classNames from 'classnames';
import type { Pan } from '../../hooks/usePan';
import { ImageViewerImgSpoiler } from './ImageViewer.css';
import * as frame from './viewerFrame.css';

export type ViewerPictureProps = {
  src: string;
  alt: string;
  zoom: number;
  pan: Pan;
  cursor: CSSProperties['cursor'];
  /** It waits to be revealed: blurred, and not to be moved. */
  covered: boolean;
  /** Follows the hand without a transition. */
  atOnce: boolean;
  onBroken: () => void;
  onMouseDown: MouseEventHandler<HTMLElement>;
  onDoubleClick: () => void;
};

/** The picture that is looked at, as large and where the hand has put it. */
export function ViewerPicture({
  src,
  alt,
  zoom,
  pan,
  cursor,
  covered,
  atOnce,
  onBroken,
  onMouseDown,
  onDoubleClick,
}: ViewerPictureProps) {
  return (
    <img
      className={classNames(frame.ImageViewerImg, covered && ImageViewerImgSpoiler)}
      style={{
        cursor,
        transform: `scale(${zoom}) translate(${pan.translateX}px, ${pan.translateY}px)`,
        transition: atOnce ? 'none' : undefined,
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
